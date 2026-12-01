// audit.js: auditoria e nota do Praxi · Encurtador de URLs (k6).
//
// Roda DEPOIS da carga (shortener.js) e de o scorer parar e subir de novo a solução
// (parada limpa, sem apagar volumes). Lê os contadores da carga (PRAXI_LOAD_PATH) e as
// amostras de codes criados na carga (PRAXI_CREATED_LOG, log JSON do k6), confere que os
// dados sobreviveram ao reinício, calcula as notas e grava o praxi-result.json.

import http from 'k6/http';
import { sleep } from 'k6';
import { BASE, P, OPS, CLASSES, REFERERS, OFFICIAL, CPU_ISOLATED, env, headers, statsValid, waitHealthy } from './lib.js';

const RESULT_PATH = env('PRAXI_RESULT_PATH', '/tmp/praxi-result.json');
const LOAD = JSON.parse(open(env('PRAXI_LOAD_PATH', '/tmp/load.json')));
// Amostras da carga (log JSON do k6): {c,u} = code criado; {h} = 301 servido para ele;
// {m} = resposta incerta (timeout/5xx: o clique pode ou não ter sido contado).
const CREATED = [];
const HITS = {};
const MAYBE = {};
(() => {
  let text = '';
  try {
    text = open(env('PRAXI_CREATED_LOG', '/tmp/created.log'));
  } catch (_) {
    return;
  }
  for (const line of text.split('\n')) {
    try {
      const l = JSON.parse(line);
      if (l.source !== 'console') continue;
      const e = JSON.parse(l.msg);
      if (typeof e.c === 'string' && typeof e.u === 'string') CREATED.push(e);
      else if (typeof e.h === 'string') HITS[e.h] = (HITS[e.h] || 0) + 1;
      else if (typeof e.m === 'string') MAYBE[e.m] = (MAYBE[e.m] || 0) + 1;
    } catch (_) {
      /* linha que não é amostra */
    }
  }
})();

export const options = {
  userAgent: 'praxi-shortener-stress/2.0', // igual à carga: a auditoria não é distinguível pelo UA
  maxRedirects: 0,
  setupTimeout: `${P.healthS + 300}s`,
  scenarios: { noop: { executor: 'shared-iterations', iterations: 1, vus: 1 } },
};

// Toda a auditoria roda no setup; o resultado chega ao handleSummary como setup_data.
export function setup() {
  const seed = LOAD.setup;
  if (!seed) return { skipped: true };
  const health = waitHealthy(http, sleep, P.healthS);
  if (health.count === null) return { healthy: false, status: health.status };

  // 1) /stats final de todos os codes do seed (antes de qualquer redirect novo).
  let clicks = 0;
  let statsBad = 0;
  for (let i = 0; i < seed.codes.length; i++) {
    const s = http.get(`${BASE}/stats/${seed.codes[i]}`, { timeout: '10s', responseType: 'text', headers: headers() });
    const b = s.status === 200 ? statsValid(s, seed.codes[i], seed.urls[i]) : null;
    if (b === null) statsBad++;
    else clicks += b.clicks;
  }
  // 1b) /stats dos codes amostrados da carga: clicks contra os 301 que o gerador recebeu.
  let loadClicks = 0;
  let loadHits = 0;
  let loadMaybe = 0;
  let loadStatsBad = 0;
  for (const e of CREATED) {
    const s = http.get(`${BASE}/stats/${e.c}`, { timeout: '10s', responseType: 'text', headers: headers() });
    const b = s.status === 200 ? statsValid(s, e.c, e.u) : null;
    if (b === null) {
      loadStatsBad++;
      continue;
    }
    loadClicks += b.clicks;
    loadHits += HITS[e.c] || 0;
    loadMaybe += MAYBE[e.c] || 0;
  }
  // 2) Persistência: codes do seed e amostras da carga ainda redirecionam para a URL original.
  let lost = 0;
  const all = seed.codes.map((c, i) => ({ c, u: seed.urls[i] })).concat(CREATED);
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    const r = http.get(`${BASE}/r/${e.c}`, { timeout: '10s', headers: headers(REFERERS[i % REFERERS.length]) });
    if (!(r.status === 301 && r.headers.Location === e.u)) lost++;
  }
  return {
    healthy: true, count: health.count, clicks, statsBad, lost, checked: all.length, created: CREATED.length,
    loadClicks, loadHits, loadMaybe, loadStatsBad,
  };
}

export default function () {}

// ---------------------------------------------------------------- nota
const clamp = (x, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, x));
const round2 = (x) => Math.round(x * 100) / 100;
// p99 <= 50 ms -> 100; >= 500 ms -> 0; linear entre.
const latencyScore = (p99) => clamp((100 * (500 - p99)) / 450);
// RPS OK médio no steady >= alvo -> 100; <= alvo/2 -> 0; linear entre.
const throughputScore = (rps) => clamp((100 * (rps - P.steadyRps / 2)) / (P.steadyRps / 2));
const LABEL = { shorten: 'POST /shorten (esperado 201)', redirect: 'GET /r/:code (esperado 301)', stats: 'GET /stats/:code (esperado 200)' };
const CLASS_LABEL = { rede: 'erro de rede/timeout', conteudo: 'conteúdo errado' };

function score(a) {
  const M = LOAD.metrics;
  const m = (name, stat = 'count') => (M[name] ? M[name][stat] : undefined) ?? 0;

  const fail = m('setup_fail', 'value');
  if (fail) {
    const st = m('setup_last_status', 'value') || 'sem resposta';
    const reason = {
      1: `a API não respondeu 2xx em GET /admin/contagem-codes em ${P.healthS}s (último status: ${st})`,
      2: `seed: nenhum dos ${P.seedCount} POST /shorten retornou 201 com code válido (último status: ${st}); carga não executada`,
      3: `seed: nenhum dos ${m('seed_ok', 'value')} codes criados redireciona (301) para a URL original; carga não executada`,
    }[fail];
    return { success: false, functionality_score: 0, performance_score: 0, failure_reason: reason };
  }

  // Funcionalidade: OKs / (OKs + KOs + não enviadas).
  let oks = 0;
  let kos = 0;
  const problems = [];
  const koOf = (op) => CLASSES.reduce((s, c) => s + m(`ko_${op}_${c}`), 0);
  for (const op of OPS) {
    const o = m(`ok_${op}`);
    const parts = CLASSES.filter((c) => m(`ko_${op}_${c}`) > 0).map((c) => `${CLASS_LABEL[c] || c}: ${m(`ko_${op}_${c}`)}`);
    const k = koOf(op);
    oks += o;
    kos += k;
    if (k > 0) problems.push(`${LABEL[op]}: ${k}/${o + k} KO (${parts.join(', ')})`);
  }
  if (!CPU_ISOLATED)
    problems.push('medição sem CPU dedicada: o gerador de carga disputou CPU com a solução, então a nota de performance tende a sair menor');
  const dropped = m('dropped_iterations');
  if (dropped > 0) problems.push(`${dropped} requisições não enviadas no horário (API saturada, >${P.maxVus} em voo)`);
  kos += dropped;
  const total = oks + kos;
  let func = total ? (100 * oks) / total : 0;

  // Performance: latência das OKs × penalidade contínua pela fração f de redirects falhos ou
  // não enviados (f = 1% -> ×0,8; f >= 5% -> 0). Descartar carga nunca melhora a nota.
  const okR = m('ok_redirect');
  const badR = koOf('redirect') + 0.6 * dropped;
  const f = okR + badR > 0 ? badR / (okR + badR) : 1;
  const p99 = m('lat_redirect', 'p(99)');
  const penalty = clamp(1 - f / 0.05, 0, 1);
  const ls = okR > 0 ? latencyScore(p99) * penalty : 0;
  const rps = P.steadyS > 0 ? m('ok_steady') / P.steadyS : 0;
  const ts = throughputScore(rps);
  let perf = 0.7 * ls + 0.3 * ts;

  // Auditoria depois do reinício.
  // success: true = avaliação válida com nota (mesmo parcial); avisos vão em `warnings` e
  // failure_reason fica null. success: false = reprovada (notas 0) e failure_reason diz por quê.
  const audits = [];
  let success = true;
  let reason = null;
  const expected = m('setup_base', 'value') + m('created_201');
  let drift = 0;
  if (a.skipped || !a.healthy) {
    audits.push(`a API não voltou (2xx em GET /admin/contagem-codes) em ${P.healthS}s depois do reinício`);
  } else {
    drift = expected > 0 ? Math.abs(a.count - expected) / expected : 0;
    if (drift > 0.005) audits.push(`contagem-codes=${a.count}, esperado ${expected} (desvio ${(drift * 100).toFixed(2)}% > 0,5%)`);
    const served = m('seed_served');
    if (a.statsBad === LOAD.setup.codes.length) audits.push('GET /stats/:code inválido para todos os codes do seed');
    else {
      if (a.statsBad > 0) audits.push(`GET /stats/:code inválido em ${a.statsBad}/${LOAD.setup.codes.length} codes do seed`);
      if (a.clicks < served * 0.995 || a.clicks > (served + m('seed_maybe')) * 1.005)
        audits.push(`soma de clicks dos codes do seed=${a.clicks}, redirects 301 servidos=${served} (tolerância 0,5%)`);
      if (a.loadStatsBad > 0) audits.push(`GET /stats/:code inválido em ${a.loadStatsBad}/${a.created} codes amostrados da carga`);
      // Mesma regra dos codes do seed; arredondada para fora porque a amostra é pequena.
      if (a.loadClicks < Math.floor(a.loadHits * 0.995) || a.loadClicks > Math.ceil((a.loadHits + a.loadMaybe) * 1.005))
        audits.push(`soma de clicks dos codes amostrados da carga=${a.loadClicks}, redirects 301 servidos=${a.loadHits} (tolerância 0,5%)`);
    }
  }
  const persistLost = a.healthy ? a.lost / Math.max(1, a.checked) : 1;
  if (!a.healthy || persistLost > 0.005) {
    // Dados que não sobrevivem a um reinício limpo: nota zero.
    success = false;
    reason = a.healthy
      ? `persistência: ${a.lost}/${a.checked} codes (seed + amostras da carga) não redirecionam mais depois do reinício; notas zeradas`
      : `persistência: ${audits[0]}; notas zeradas`;
    func = 0;
    perf = 0;
  } else if (audits.length) {
    problems.unshift(`auditoria depois do reinício divergiu (nota reduzida à metade): ${audits.join('; ')}`);
    func /= 2;
    perf /= 2;
  }

  return {
    success,
    functionality_score: Math.round(func),
    performance_score: Math.round(perf),
    failure_reason: reason,
    warnings: problems.slice(0, 10).map((p) => p.slice(0, 300)),
    metrics: {
      p50_ms: round2(m('lat_redirect', 'p(50)')),
      p95_ms: round2(m('lat_redirect', 'p(95)')),
      p99_ms: round2(p99),
      requests_per_second: round2(rps),
      error_rate: total ? Math.round((kos / total) * 1e6) / 1e6 : 0,
      total_requests: total,
      extra: {
        latency_score: round2(ls),
        latency_penalty: round2(penalty),
        redirect_fail_pct: round2(f * 100),
        throughput_score: round2(ts),
        all_p99_ms: round2(m('lat_all', 'p(99)')),
        ko_shorten: koOf('shorten'),
        ko_redirect: koOf('redirect'),
        ko_stats: koOf('stats'),
        dropped_requests: dropped,
        seed_codes: m('seed_ok', 'value'),
        audit_expected: expected,
        audit_count: a.healthy ? a.count : undefined,
        audit_drift_pct: round2(drift * 100),
        clicks_sum: a.healthy ? a.clicks : undefined,
        clicks_load_sum: a.healthy ? a.loadClicks : undefined,
        persist_checked: a.checked || 0,
        persist_lost: a.healthy ? a.lost : undefined,
        max_vus: m('vus_max', 'max'),
        steady_target_rps: P.steadyRps,
        cpu_isolated: CPU_ISOLATED ? 1 : 0,
      },
    },
  };
}

export function handleSummary(d) {
  const r = score(d.setup_data || { healthy: false });
  r.mode = OFFICIAL ? 'official' : 'local';
  r.execution = CPU_ISOLATED ? 'isolada' : 'compartilhada';
  const x = (r.metrics && r.metrics.extra) || {};
  const lines = [
    '',
    '================ Praxi · Encurtador de URLs ================',
    `Modo:            ${OFFICIAL ? 'oficial' : 'treino local (NÃO vale para o ranking)'}`,
    `Execução:        ${r.execution} (gerador de carga ${CPU_ISOLATED ? 'em núcleos separados' : 'disputando CPU com a solução'})`,
    `Funcionalidade:  ${r.functionality_score}/100`,
    `Performance:     ${r.performance_score}/100` +
      (r.metrics ? `  (latência ${x.latency_score} = p99 × ${x.latency_penalty}, throughput ${x.throughput_score})` : ''),
  ];
  if (r.metrics) {
    lines.push(
      `GET /r/:code:    p50 ${r.metrics.p50_ms} ms · p95 ${r.metrics.p95_ms} ms · p99 ${r.metrics.p99_ms} ms · ${x.redirect_fail_pct}% falhas/não enviadas`,
      `Steady:          ${r.metrics.requests_per_second} req/s OK (alvo ${P.steadyRps})`,
      `Requisições:     ${r.metrics.total_requests} · taxa de erro ${(r.metrics.error_rate * 100).toFixed(3)}%`,
      `Pós-reinício:    contagem-codes ${x.audit_count} / esperado ${x.audit_expected} · ${x.persist_lost} de ${x.persist_checked} codes perdidos`,
    );
  }
  if (r.failure_reason) lines.push(`REPROVADA:       ${r.failure_reason}`);
  lines.push(`Avisos:          ${(r.warnings || []).join('; ') || 'nenhum'}`);
  if (!OFFICIAL) {
    lines.push(
      '',
      'Esta nota é de TREINO e não vale para o ranking: a avaliação oficial roda numa',
      'máquina dedicada e padronizada (4 vCPU, gerador de carga em núcleos separados',
      'da solução) e pode usar semente e perfil de carga diferentes dos públicos.',
      'Se a solução satura no pico, throughput e funcionalidade variam entre execuções.',
    );
  }
  lines.push('=============================================================', '');
  return { [RESULT_PATH]: JSON.stringify(r, null, 2) + '\n', stdout: lines.join('\n') };
}
