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
// Quantis disponíveis para o p99 corrigido (ver handleSummary).
const Q_GRID = [99, 99.1, 99.2, 99.3, 99.4, 99.5, 99.6, 99.7, 99.8, 99.9, 99.95, 99.99];
const TIMEOUT_MS = parseFloat(P.timeout) * (String(P.timeout).endsWith('ms') ? 1 : 1000);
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
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', ...Q_GRID.map((q) => `p(${q})`)],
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
// 'conteudo' = status certo, conteúdo errado (Location, corpo do /stats, code que não redireciona).
const CLASSES = ['rede', '404', '4xx', '5xx', 'outro', 'conteudo'];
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
const seedOk = new Gauge('seed_ok'); // codes únicos e válidos do seed
const auditBase = new Gauge('audit_base');
const auditCount = new Gauge('audit_count'); // -1 = auditoria falhou
const clicksSum = new Gauge('clicks_sum'); // soma de `clicks` dos codes do seed após a carga (-1 = falhou)
const statsBad = new Gauge('stats_final_bad'); // codes do seed com /stats final inválido

// Amostragem de verificações de conteúdo durante a carga.
const SAMPLE = 0.01;
const REFERER_HOSTS = ['twitter.com', 'news.ycombinator.com', 'www.reddit.com', 'github.com', 'duckduckgo.com', '(direct)'];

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

const CODE_RE = /^[A-Za-z0-9_-]{6,12}$/;
function parseJson(res) {
  try {
    return JSON.parse(res.body);
  } catch (_) {
    return null;
  }
}
// Corpo do POST /shorten: {code, short_url} e Location /r/:code.
function shortenCode(res) {
  const b = parseJson(res);
  if (!b || typeof b.code !== 'string' || !CODE_RE.test(b.code)) return null;
  if (b.short_url !== `/r/${b.code}`) return null;
  const loc = res.headers.Location || '';
  if (!loc.endsWith(`/r/${b.code}`)) return null;
  return b.code;
}
// Corpo do GET /stats/:code (estrutura; `clicks` exato só é exigido no fim).
function statsValid(res, code, url) {
  const b = parseJson(res);
  if (!b || b.code !== code || b.url !== url) return null;
  if (typeof b.clicks !== 'number' || b.clicks < 0 || !Number.isInteger(b.clicks)) return null;
  if (!('last_click_at' in b)) return null;
  const top = b.top_referers;
  if (!Array.isArray(top) || top.length > 5) return null;
  for (let i = 0; i < top.length; i++) {
    const e = top[i];
    if (!e || typeof e.host !== 'string' || typeof e.count !== 'number') return null;
    if (!REFERER_HOSTS.includes(e.host)) return null;
    if (i > 0 && top[i - 1].count < e.count) return null;
  }
  return b;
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
  const urls = [];
  for (let i = 0; i < P.seedCount; i++) {
    const url = randomUrl();
    const r = http.post(`${BASE}/shorten`, JSON.stringify({ url }), {
      headers: { 'Content-Type': 'application/json' },
      responseType: 'text',
      timeout: '10s',
    });
    status = r.status;
    if (r.status !== 201) {
      ko[`shorten_${classify(r.status)}`].add(1);
      continue;
    }
    const code = shortenCode(r);
    // Cada POST tem de gerar um code novo e utilizável (sem idempotência por URL).
    if (code && !codes.includes(code)) {
      ok.shorten.add(1);
      codes.push(code);
      urls.push(url);
    } else {
      ko.shorten_conteudo.add(1);
    }
  }
  seedOk.add(codes.length);
  if (codes.length === 0) {
    setupFail.add(2);
    setupStatus.add(status);
    exec.test.abort(`seed: nenhum dos ${P.seedCount} POST /shorten retornou 201 com code válido`);
  }

  // Fase funcional: TODO code do seed tem de redirecionar (301) para a URL original.
  let good = 0;
  for (let i = 0; i < codes.length; i++) {
    const r = http.get(`${BASE}/r/${codes[i]}`, { timeout: '10s' });
    if (r.status === 301 && r.headers.Location === urls[i]) {
      ok.redirect.add(1);
      good++;
    } else {
      ko[`redirect_${r.status === 301 ? 'conteudo' : classify(r.status)}`].add(1);
    }
  }
  if (good === 0) {
    setupFail.add(3);
    exec.test.abort('nenhum code do seed redireciona para a URL original');
  }
  return { codes, urls };
}

// ---------------------------------------------------------------- iteração
function record(op, res, good, startedAt) {
  latAll.add(res.timings.duration);
  if (good === true) {
    ok[op].add(1);
    if (op === 'redirect') latRedirect.add(res.timings.duration);
    const t = startedAt - exec.scenario.startTime;
    if (t >= P.rampS * 1000 && t < (P.rampS + P.steadyS) * 1000) okSteady.add(1);
  } else {
    ko[`${op}_${good === 'conteudo' ? 'conteudo' : classify(res.status)}`].add(1);
  }
}
// true = OK; 'conteudo' = status certo e conteúdo errado; false = status errado.
const verdict = (statusOk, contentOk) => (!statusOk ? false : contentOk ? true : 'conteudo');

export default function (data) {
  if (rnd === null) rnd = prng(`${P.seed}:vu:${exec.vu.idInTest}`);
  const params = { timeout: P.timeout, headers: { Accept: 'application/json' } };
  const roll = rnd();
  const startedAt = Date.now();
  if (roll < 0.6) {
    const i = Math.floor(rnd() * data.codes.length);
    const ref = pick(REFERERS);
    if (ref) params.headers.Referer = ref;
    const res = http.get(`${BASE}/r/${data.codes[i]}`, params);
    record('redirect', res, verdict(res.status === 301, res.headers.Location === data.urls[i]), startedAt);
  } else if (roll < 0.9) {
    const url = randomUrl();
    params.headers['Content-Type'] = 'application/json';
    const sampled = rnd() < SAMPLE;
    if (sampled) params.responseType = 'text';
    const res = http.post(`${BASE}/shorten`, JSON.stringify({ url }), params);
    let contentOk = true;
    if (sampled && res.status === 201) {
      // O code criado sob carga tem de existir de verdade: redireciona para a URL enviada.
      const code = shortenCode(res);
      const r2 = code ? http.get(`${BASE}/r/${code}`, { timeout: P.timeout }) : null;
      contentOk = !!r2 && r2.status === 301 && r2.headers.Location === url;
    }
    record('shorten', res, verdict(res.status === 201, contentOk), startedAt);
  } else {
    const i = Math.floor(rnd() * data.codes.length);
    const sampled = rnd() < SAMPLE;
    if (sampled) params.responseType = 'text';
    const res = http.get(`${BASE}/stats/${data.codes[i]}`, params);
    const contentOk = !sampled || res.status !== 200 || statsValid(res, data.codes[i], data.urls[i]) !== null;
    record('stats', res, verdict(res.status === 200, contentOk), startedAt);
  }
}

export function teardown(data) {
  const r = http.get(`${BASE}/admin/contagem-codes`, { timeout: '10s', responseType: 'text' });
  const n = parseInt(String(r.body).trim(), 10);
  auditCount.add(r.status >= 200 && r.status < 300 && Number.isFinite(n) ? n : -1);

  // `clicks` pode ter até 1 s de atraso: espera e soma os clicks de todos os codes do seed.
  sleep(2);
  let sum = 0;
  let bad = 0;
  for (let i = 0; i < data.codes.length; i++) {
    const s = http.get(`${BASE}/stats/${data.codes[i]}`, { timeout: '10s', responseType: 'text' });
    const b = s.status === 200 ? statsValid(s, data.codes[i], data.urls[i]) : null;
    if (b === null) bad++;
    else sum += b.clicks;
  }
  statsBad.add(bad);
  clicksSum.add(bad === data.codes.length ? -1 : sum);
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
        : fail === 2
          ? `seed: nenhum dos ${P.seedCount} POST /shorten retornou 201 com code válido (último status: ${st || 'sem resposta'}); carga não executada`
          : `seed: nenhum dos ${m('seed_ok', 'value')} codes criados redireciona (301) para a URL original; carga não executada`;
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
        if (n > 0) parts.push(`${c === 'rede' ? 'erro de rede/timeout' : c === 'conteudo' ? 'conteúdo errado' : c}: ${n}`);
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

    // p99 de /r/:code contando as falhas como lentas (no timeout): derrubar requisição rápido
    // (503, conexão recusada, não enviada) não pode melhorar a latência medida.
    const okRedirect = m('ok_redirect');
    const badRedirect = CLASSES.reduce((s, c) => s + m(`ko_redirect_${c}`), 0) + Math.round(0.6 * dropped);
    const nRedirect = okRedirect + badRedirect;
    let p99 = TIMEOUT_MS;
    if (okRedirect > 0 && badRedirect <= 0.01 * nRedirect) {
      const q = (0.99 * nRedirect) / okRedirect; // quantil equivalente entre os OKs
      const grid = Q_GRID.find((g) => g / 100 >= q - 1e-12);
      p99 = grid === undefined ? m('lat_redirect', 'max') : m('lat_redirect', `p(${grid})`);
    }
    const rpsSteady = P.steadyS > 0 ? m('ok_steady') / P.steadyS : 0;
    const ls = latencyScore(p99);
    const ts = throughputScore(rpsSteady);
    let perf = 0.7 * ls + 0.3 * ts;

    // Auditoria (hard fail, notas divididas por 2), tolerância de 0,5%:
    //  - contagem-codes = base + seed + POSTs 201 da carga;
    //  - soma de `clicks` dos codes do seed = redirects 301 servidos;
    //  - /stats final válido para todos os codes do seed.
    const expected = m('audit_base', 'value') + m('ok_shorten') + m('ko_shorten_conteudo');
    const audit = m('audit_count', 'value');
    const served = okRedirect + m('ko_redirect_conteudo');
    const maybeServed = served + m('ko_redirect_rede') + m('ko_redirect_5xx');
    const clicks = m('clicks_sum', 'value');
    const statsBadN = m('stats_final_bad', 'value');
    const audits = [];
    let drift = 0;
    if (audit < 0) audits.push('GET /admin/contagem-codes falhou após a carga');
    else if (expected > 0) {
      drift = Math.abs(audit - expected) / expected;
      if (drift > 0.005) audits.push(`contagem-codes=${audit}, esperado ${expected} (desvio ${(drift * 100).toFixed(2)}% > 0,5%)`);
    }
    if (clicks < 0) audits.push('GET /stats/:code final inválido para todos os codes do seed');
    else if (clicks < served * 0.995 || clicks > maybeServed * 1.005)
      audits.push(`soma de clicks dos codes do seed=${clicks}, redirects 301 servidos=${served} (tolerância 0,5%)`);
    if (statsBadN > 0 && clicks >= 0) audits.push(`GET /stats/:code final inválido em ${statsBadN}/${m('seed_ok', 'value')} codes do seed`);
    const success = audits.length === 0;
    if (!success) {
      problems.unshift(`auditoria: ${audits.join('; ')}; notas divididas por 2`);
      func /= 2;
      perf /= 2;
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
          p99_ok_only_ms: round2(m('lat_redirect', 'p(99)')),
          ko_shorten: CLASSES.reduce((s, c) => s + m(`ko_shorten_${c}`), 0),
          ko_redirect: CLASSES.reduce((s, c) => s + m(`ko_redirect_${c}`), 0),
          ko_stats: CLASSES.reduce((s, c) => s + m(`ko_stats_${c}`), 0),
          dropped_requests: dropped,
          seed_codes: m('seed_ok', 'value'),
          audit_expected: expected,
          audit_count: audit,
          audit_drift_pct: round2(drift * 100),
          clicks_sum: clicks,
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
