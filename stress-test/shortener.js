// shortener.js: cenário de carga do Praxi · Encurtador de URLs (k6).
//
// Modelo ABERTO: o executor `ramping-arrival-rate` dispara requisições no horário
// planejado, seja qual for a latência da API. Uma API lenta não reduz a carga
// oferecida (sem "coordinated omission"); se faltar VU livre para disparar no
// horário, a requisição conta como KO ("não enviada").
//
// setup():    espera a API (GET /admin/contagem-codes 2xx) e faz o seed serial.
// default():  1 requisição por iteração: 60% GET /r/:code, 30% POST /shorten, 10% GET /stats/:code.
// teardown(): auditoria (GET /admin/contagem-codes).
// handleSummary(): calcula as notas e grava o praxi-result.json.
//
// Todos os parâmetros vêm de variáveis de ambiente (ver INSTRUCOES.md § Parâmetros).

import http from 'k6/http';
import exec from 'k6/execution';
import { sleep } from 'k6';
import { Counter, Gauge, Trend } from 'k6/metrics';

const env = (k, d) => (__ENV[k] !== undefined && __ENV[k] !== '' ? __ENV[k] : d);
const num = (k, d) => Number(env(k, d));

const BASE = env('TARGET_BASE_URL', 'http://localhost:9999').replace(/\/$/, '');
const P = {
  rampS: num('PRAXI_RAMP_S', 30),
  steadyS: num('PRAXI_STEADY_S', 90),
  burstS: num('PRAXI_BURST_S', 30),
  cooldownS: num('PRAXI_COOLDOWN_S', 30),
  steadyRps: num('PRAXI_STEADY_RPS', 1000),
  burstRps: num('PRAXI_BURST_RPS', 2000),
  seedCount: num('PRAXI_SEED_COUNT', 200),
  seed: env('PRAXI_SEED', 'praxi-publico'),
  healthS: num('PRAXI_HEALTH_TIMEOUT_S', 60),
  preVus: num('PRAXI_PRE_VUS', 200),
  maxVus: num('PRAXI_MAX_VUS', 1000),
  timeout: env('PRAXI_REQUEST_TIMEOUT', '60s'),
};
const RESULT_PATH = env('PRAXI_RESULT_PATH', '/tmp/praxi-result.json');
const OFFICIAL = env('PRAXI_MODE', 'local') === 'official';
const CPU_ISOLATED = env('PRAXI_CPU_ISOLATED', '0') === '1';

const URL_POOL = open('./url-pool.csv').split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
const REFERERS = [
  'https://twitter.com/feed',
  'https://news.ycombinator.com/',
  'https://www.reddit.com/r/programming',
  'https://github.com/explore',
  'https://duckduckgo.com/?q=praxi',
  '', // direto (sem Referer)
];

export const options = {
  discardResponseBodies: true,
  maxRedirects: 0, // valida o 301, não segue
  userAgent: 'praxi-shortener-stress/2.0',
  setupTimeout: `${P.healthS + 240}s`,
  teardownTimeout: '30s',
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'],
  scenarios: {
    mix: {
      executor: 'ramping-arrival-rate',
      startRate: 1,
      timeUnit: '1s',
      preAllocatedVUs: P.preVus,
      maxVUs: P.maxVus,
      gracefulStop: P.timeout, // requisição em voo termina ou estoura o timeout (KO)
      stages: [
        { target: P.steadyRps, duration: `${P.rampS}s` }, // ramp-up
        { target: P.steadyRps, duration: `${P.steadyS}s` }, // steady
        { target: P.burstRps, duration: '0s' },
        { target: P.burstRps, duration: `${P.burstS}s` }, // burst
        { target: P.steadyRps, duration: '0s' },
        { target: 1, duration: `${P.cooldownS}s` }, // cooldown
      ],
    },
  },
};

// ---------------------------------------------------------------- métricas
const OPS = ['shorten', 'redirect', 'stats'];
const CLASSES = ['rede', '404', '4xx', '5xx', 'outro'];
const ok = {};
const ko = {};
for (const op of OPS) {
  ok[op] = new Counter(`ok_${op}`);
  for (const c of CLASSES) ko[`${op}_${c}`] = new Counter(`ko_${op}_${c}`);
}
const okSteady = new Counter('ok_steady');
const latRedirect = new Trend('lat_redirect', true); // só OKs de /r/:code (base da nota)
const latAll = new Trend('lat_all', true);
const setupFail = new Gauge('setup_fail'); // 1 = API não ficou saudável, 2 = seed sem nenhum código
const setupStatus = new Gauge('setup_last_status');
const seedOk = new Gauge('seed_ok');
const auditBase = new Gauge('audit_base');
const auditCount = new Gauge('audit_count'); // -1 = auditoria falhou

// ---------------------------------------------------------------- PRNG com semente
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}
function prng(seedStr) {
  let a = hash(seedStr);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let rnd = null;
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
// ~80% URLs únicas, ~20% repetidas do pool.
function randomUrl() {
  const u = pick(URL_POOL);
  if (rnd() >= 0.8) return u;
  return `${u}${u.includes('?') ? '&' : '?'}p=${Math.floor(rnd() * 1e12).toString(36)}`;
}

function classify(status) {
  if (status === 0) return 'rede';
  if (status === 404) return '404';
  if (status >= 400 && status < 500) return '4xx';
  if (status >= 500) return '5xx';
  return 'outro';
}

// ---------------------------------------------------------------- setup
export function setup() {
  rnd = prng(`${P.seed}:setup`);
  const deadline = Date.now() + P.healthS * 1000;
  let status = 0;
  let base = null;
  while (Date.now() < deadline) {
    const r = http.get(`${BASE}/admin/contagem-codes`, { timeout: '2s', responseType: 'text' });
    status = r.status;
    if (status >= 200 && status < 300) {
      base = parseInt(String(r.body).trim(), 10);
      break;
    }
    sleep(1);
  }
  if (base === null) {
    setupFail.add(1);
    setupStatus.add(status);
    exec.test.abort(`API não respondeu 2xx em GET /admin/contagem-codes em ${P.healthS}s`);
  }
  auditBase.add(Number.isFinite(base) ? base : 0);

  const codes = [];
  for (let i = 0; i < P.seedCount; i++) {
    const r = http.post(`${BASE}/shorten`, JSON.stringify({ url: randomUrl() }), {
      headers: { 'Content-Type': 'application/json' },
      responseType: 'text',
      timeout: '10s',
    });
    status = r.status;
    if (r.status !== 201) continue;
    let code = null;
    try {
      code = JSON.parse(r.body).code;
    } catch (_) {
      /* corpo inválido: não conta */
    }
    if (typeof code === 'string' && code.length > 0) codes.push(code);
  }
  seedOk.add(codes.length);
  if (codes.length === 0) {
    setupFail.add(2);
    setupStatus.add(status);
    exec.test.abort(`seed: nenhum dos ${P.seedCount} POST /shorten retornou 201 com "code"`);
  }
  return { codes };
}

// ---------------------------------------------------------------- iteração
function record(op, res, expected, startedAt) {
  latAll.add(res.timings.duration);
  if (res.status === expected) {
    ok[op].add(1);
    if (op === 'redirect') latRedirect.add(res.timings.duration);
    const t = startedAt - exec.scenario.startTime;
    if (t >= P.rampS * 1000 && t < (P.rampS + P.steadyS) * 1000) okSteady.add(1);
  } else {
    ko[`${op}_${classify(res.status)}`].add(1);
  }
}

export default function (data) {
  if (rnd === null) rnd = prng(`${P.seed}:vu:${exec.vu.idInTest}`);
  const params = { timeout: P.timeout, headers: { Accept: 'application/json' } };
  const roll = rnd();
  const startedAt = Date.now();
  if (roll < 0.6) {
    const ref = pick(REFERERS);
    if (ref) params.headers.Referer = ref;
    record('redirect', http.get(`${BASE}/r/${pick(data.codes)}`, params), 301, startedAt);
  } else if (roll < 0.9) {
    params.headers['Content-Type'] = 'application/json';
    record('shorten', http.post(`${BASE}/shorten`, JSON.stringify({ url: randomUrl() }), params), 201, startedAt);
  } else {
    record('stats', http.get(`${BASE}/stats/${pick(data.codes)}`, params), 200, startedAt);
  }
}

export function teardown() {
  const r = http.get(`${BASE}/admin/contagem-codes`, { timeout: '10s', responseType: 'text' });
  const n = parseInt(String(r.body).trim(), 10);
  auditCount.add(r.status >= 200 && r.status < 300 && Number.isFinite(n) ? n : -1);
}

// ---------------------------------------------------------------- nota
const clamp = (x) => Math.max(0, Math.min(100, x));
const round2 = (x) => Math.round(x * 100) / 100;

// p99 <= 50 ms -> 100; >= 500 ms -> 0; linear entre.
const latencyScore = (p99) => clamp((100 * (500 - p99)) / 450);
// RPS OK médio no steady >= alvo -> 100; <= alvo/2 -> 0; linear entre.
const throughputScore = (rps) => clamp((100 * (rps - P.steadyRps / 2)) / (P.steadyRps / 2));

const LABEL = { shorten: 'POST /shorten (esperado 201)', redirect: 'GET /r/:code (esperado 301)', stats: 'GET /stats/:code (esperado 200)' };

export function handleSummary(d) {
  const m = (name, stat = 'count') => (d.metrics[name] ? d.metrics[name].values[stat] : undefined) ?? 0;
  const mode = OFFICIAL ? 'oficial' : 'treino local (NÃO vale para o ranking)';
  const execution = CPU_ISOLATED ? 'isolada' : 'compartilhada';
  let result;

  const fail = m('setup_fail', 'value');
  if (fail) {
    const st = m('setup_last_status', 'value');
    const reason =
      fail === 1
        ? `a API não respondeu 2xx em GET /admin/contagem-codes em ${P.healthS}s (último status: ${st || 'sem resposta'})`
        : `seed: nenhum dos ${P.seedCount} POST /shorten retornou 201 com campo "code" (último status: ${st || 'sem resposta'}); carga não executada`;
    result = { success: false, functionality_score: 0, performance_score: 0, failure_reason: reason };
  } else {
    let oks = 0;
    let kos = 0;
    const problems = [];
    for (const op of OPS) {
      const o = m(`ok_${op}`);
      const parts = [];
      let k = 0;
      for (const c of CLASSES) {
        const n = m(`ko_${op}_${c}`);
        if (n > 0) parts.push(`${c === 'rede' ? 'erro de rede/timeout' : c}: ${n}`);
        k += n;
      }
      oks += o;
      kos += k;
      if (k > 0) problems.push(`${LABEL[op]}: ${k}/${o + k} KO (${parts.join(', ')})`);
    }
    const dropped = m('dropped_iterations');
    if (dropped > 0) problems.push(`${dropped} requisições não enviadas no horário (API saturada, >${P.maxVus} em voo)`);
    kos += dropped;
    const total = oks + kos;
    let func = total ? (100 * oks) / total : 0;

    const p99 = m('lat_redirect', 'p(99)');
    const rpsSteady = P.steadyS > 0 ? m('ok_steady') / P.steadyS : 0;
    const ls = m('ok_redirect') > 0 ? latencyScore(p99) : 0;
    const ts = throughputScore(rpsSteady);
    let perf = 0.7 * ls + 0.3 * ts;

    // Auditoria: códigos no banco = base + seed + POSTs 201 da carga, com tolerância de 0,5%.
    const expected = m('audit_base', 'value') + m('seed_ok', 'value') + m('ok_shorten');
    const audit = m('audit_count', 'value');
    let success = true;
    let drift = 0;
    if (audit < 0) {
      success = false;
      problems.unshift('auditoria: GET /admin/contagem-codes falhou após a carga');
      func /= 2;
      perf /= 2;
    } else if (expected > 0) {
      drift = Math.abs(audit - expected) / expected;
      if (drift > 0.005) {
        success = false;
        problems.unshift(`auditoria: contagem-codes=${audit}, esperado ${expected} (desvio ${(drift * 100).toFixed(2)}% > 0,5%); notas divididas por 2`);
        func /= 2;
        perf /= 2;
      }
    }

    result = {
      success,
      functionality_score: Math.round(func),
      performance_score: Math.round(perf),
      failure_reason: problems.length ? problems.join('; ').slice(0, 500) : null,
      metrics: {
        p50_ms: round2(m('lat_redirect', 'p(50)')),
        p95_ms: round2(m('lat_redirect', 'p(95)')),
        p99_ms: round2(p99),
        requests_per_second: round2(rpsSteady),
        error_rate: total ? Math.round((kos / total) * 1e6) / 1e6 : 0,
        total_requests: total,
        extra: {
          latency_score: round2(ls),
          throughput_score: round2(ts),
          all_p99_ms: round2(m('lat_all', 'p(99)')),
          all_max_ms: round2(m('lat_all', 'max')),
          ko_shorten: CLASSES.reduce((s, c) => s + m(`ko_shorten_${c}`), 0),
          ko_redirect: CLASSES.reduce((s, c) => s + m(`ko_redirect_${c}`), 0),
          ko_stats: CLASSES.reduce((s, c) => s + m(`ko_stats_${c}`), 0),
          dropped_requests: dropped,
          seed_codes: m('seed_ok', 'value'),
          audit_expected: expected,
          audit_count: audit,
          audit_drift_pct: round2(drift * 100),
          max_vus: m('vus_max', 'max'),
          steady_target_rps: P.steadyRps,
          burst_target_rps: P.burstRps,
          cpu_isolated: CPU_ISOLATED ? 1 : 0,
        },
      },
    };
  }
  result.mode = OFFICIAL ? 'official' : 'local';
  result.execution = execution;

  const r = result;
  const x = (r.metrics && r.metrics.extra) || {};
  const lines = [
    '',
    '================ Praxi · Encurtador de URLs ================',
    `Modo:            ${mode}`,
    `Execução:        ${execution} (gerador de carga ${CPU_ISOLATED ? 'em núcleos separados' : 'disputando CPU com a solução'})`,
    `Funcionalidade:  ${r.functionality_score}/100`,
    `Performance:     ${r.performance_score}/100` +
      (r.metrics ? `  (latência ${x.latency_score}, throughput ${x.throughput_score})` : ''),
  ];
  if (r.metrics) {
    lines.push(
      `GET /r/:code:    p50 ${r.metrics.p50_ms} ms · p95 ${r.metrics.p95_ms} ms · p99 ${r.metrics.p99_ms} ms`,
      `Steady:          ${r.metrics.requests_per_second} req/s OK (alvo ${P.steadyRps})`,
      `Requisições:     ${r.metrics.total_requests} · taxa de erro ${(r.metrics.error_rate * 100).toFixed(3)}%`,
      `Auditoria:       contagem-codes ${x.audit_count} / esperado ${x.audit_expected}`,
    );
  }
  lines.push(`Falhas:          ${r.failure_reason || 'nenhuma'}`);
  if (!OFFICIAL) {
    lines.push(
      '',
      'Esta nota é de TREINO e não vale para o ranking: a avaliação oficial roda numa',
      'máquina dedicada e padronizada (4 vCPU, gerador de carga em núcleos separados',
      'da solução) e pode usar semente e perfil de carga diferentes dos públicos.',
    );
  }
  lines.push('=============================================================', '');

  return { [RESULT_PATH]: JSON.stringify(result, null, 2) + '\n', stdout: lines.join('\n') };
}
