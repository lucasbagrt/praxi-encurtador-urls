// shortener.js: fase de carga do Praxi · Encurtador de URLs (k6).
//
// Modelo ABERTO: o executor `ramping-arrival-rate` dispara requisições no horário
// planejado, seja qual for a latência da API (sem "coordinated omission"). Se faltar
// VU livre para disparar no horário, a requisição conta como "não enviada".
//
// setup():   espera a API, faz o seed e verifica que TODO code do seed redireciona.
// default(): 1 requisição por iteração: 60% GET /r/:code, 30% POST /shorten, 10% GET /stats/:code.
//            30% dos /r e /stats miram codes que o próprio VU criou há >= 10 s.
// handleSummary(): grava contadores + dados do seed em PRAXI_LOAD_PATH. A nota sai do
//            audit.js, que roda DEPOIS de o scorer reiniciar a solução.
//
// Amostras dos codes criados na carga vão para o log (console.log JSON) e são
// reconferidas pela auditoria depois do reinício.

import http from 'k6/http';
import exec from 'k6/execution';
import { sleep } from 'k6';
import { Counter, Gauge, Trend } from 'k6/metrics';
import { BASE, P, OPS, CLASSES, REFERERS, env, headers, prng, classify, shortenCode, statsValid, waitHealthy } from './lib.js';

const URL_POOL = open('./url-pool.csv').split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
const LOAD_PATH = env('PRAXI_LOAD_PATH', '/tmp/load.json');
const OWN_SHARE = 0.3; // fração dos /r e /stats que miram codes criados pelo próprio VU
const OWN_MIN_AGE_MS = 10000;
const LOG_SHARE = 0.02; // fração dos codes criados que a auditoria reconfere após o reinício

export const options = {
  discardResponseBodies: true,
  maxRedirects: 0, // valida o 301, não segue
  userAgent: 'praxi-shortener-stress/2.0',
  setupTimeout: `${P.healthS + 300}s`,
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
const ok = {};
const ko = {};
for (const op of OPS) {
  ok[op] = new Counter(`ok_${op}`);
  for (const c of CLASSES) ko[`${op}_${c}`] = new Counter(`ko_${op}_${c}`);
}
const okSteady = new Counter('ok_steady');
const created201 = new Counter('created_201'); // todo 201 de POST /shorten (cada um cria uma linha)
const seedServed = new Counter('seed_served'); // 301 servidos para codes do seed (base da soma de clicks)
const seedMaybe = new Counter('seed_maybe'); // redirects de seed sem resposta/5xx (podem ter contado clique)
const latRedirect = new Trend('lat_redirect', true); // OKs de /r/:code
const latAll = new Trend('lat_all', true);
const setupFail = new Gauge('setup_fail'); // 1 = sem saúde, 2 = seed sem code válido, 3 = nenhum code do seed redireciona
const setupStatus = new Gauge('setup_last_status');
const seedOk = new Gauge('seed_ok');
const setupBase = new Gauge('setup_base'); // contagem-codes antes do seed

function failSetup(code, status) {
  setupFail.add(code);
  setupStatus.add(status);
  exec.test.abort(`setup falhou (${code})`); // handleSummary ainda roda
}

let rnd = null;
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
// ~80% URLs únicas, ~20% repetidas do pool.
function randomUrl() {
  const u = pick(URL_POOL);
  if (rnd() >= 0.8) return u;
  return `${u}${u.includes('?') ? '&' : '?'}p=${Math.floor(rnd() * 1e12).toString(36)}`;
}

// ---------------------------------------------------------------- setup
export function setup() {
  rnd = prng(`${P.seed}:setup`);
  const health = waitHealthy(http, sleep, P.healthS);
  if (health.count === null) {
    failSetup(1, health.status);
  }

  setupBase.add(Number.isFinite(health.count) ? health.count : 0);
  const codes = [];
  const urls = [];
  let status = 0;
  for (let i = 0; i < P.seedCount; i++) {
    const url = randomUrl();
    const r = http.post(`${BASE}/shorten`, JSON.stringify({ url }), {
      headers: headers('', true),
      responseType: 'text',
      timeout: '10s',
    });
    status = r.status;
    if (r.status !== 201) {
      ko[`shorten_${classify(r.status)}`].add(1);
      continue;
    }
    created201.add(1);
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
  if (codes.length === 0) failSetup(2, status);

  // Verificação funcional: TODO code do seed tem de redirecionar (301) para a URL original.
  let good = 0;
  for (let i = 0; i < codes.length; i++) {
    const r = http.get(`${BASE}/r/${codes[i]}`, { timeout: '10s', headers: headers(REFERERS[i % REFERERS.length]) });
    if (r.status === 301) seedServed.add(1);
    if (r.status === 301 && r.headers.Location === urls[i]) {
      ok.redirect.add(1);
      good++;
    } else {
      ko[`redirect_${r.status === 301 ? 'conteudo' : classify(r.status)}`].add(1);
    }
  }
  if (good === 0) failSetup(3, 0);
  return { base: health.count, codes, urls };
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

// Codes criados por este VU, em ordem de criação: {c, u, t}.
const mine = [];
// Escolhe um alvo: 30% das vezes um code do próprio VU com >= 10 s, senão um do seed.
function target(data) {
  if (rnd() < OWN_SHARE && mine.length > 0) {
    const limit = Date.now() - OWN_MIN_AGE_MS;
    let lo = 0;
    let hi = mine.length; // primeiro índice com t > limit
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (mine[mid].t <= limit) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) {
      const e = mine[Math.floor(rnd() * lo)];
      return { code: e.c, url: e.u, seed: false, sampled: e.s };
    }
  }
  const i = Math.floor(rnd() * data.codes.length);
  return { code: data.codes[i], url: data.urls[i], seed: true };
}

export default function (data) {
  if (rnd === null) rnd = prng(`${P.seed}:vu:${exec.vu.idInTest}`);
  const params = { timeout: P.timeout, headers: headers() };
  const roll = rnd();
  const startedAt = Date.now();
  if (roll < 0.6) {
    const t = target(data);
    params.headers = headers(pick(REFERERS));
    const res = http.get(`${BASE}/r/${t.code}`, params);
    if (t.seed) {
      if (res.status === 301) seedServed.add(1);
      else if (res.status === 0 || res.status >= 500) seedMaybe.add(1);
    } else if (t.sampled) {
      // Codes amostrados da carga: cada 301 (h) e cada resposta incerta (m) vai para o log,
      // e a auditoria confere os clicks deles como faz com os do seed.
      if (res.status === 301) console.log(JSON.stringify({ h: t.code }));
      else if (res.status === 0 || res.status >= 500) console.log(JSON.stringify({ m: t.code }));
    }
    record('redirect', res, verdict(res.status === 301, res.headers.Location === t.url), startedAt);
  } else if (roll < 0.9) {
    const url = randomUrl();
    params.headers = headers('', true);
    params.responseType = 'text';
    const res = http.post(`${BASE}/shorten`, JSON.stringify({ url }), params);
    let code = null;
    if (res.status === 201) {
      created201.add(1);
      code = shortenCode(res);
      if (code) {
        const s = rnd() < LOG_SHARE;
        mine.push({ c: code, u: url, t: Date.now(), s });
        if (mine.length > 300) mine.splice(0, 100);
        if (s) console.log(JSON.stringify({ c: code, u: url }));
      }
    }
    record('shorten', res, verdict(res.status === 201, code !== null), startedAt);
  } else {
    const t = target(data);
    params.responseType = 'text';
    const res = http.get(`${BASE}/stats/${t.code}`, params);
    record('stats', res, verdict(res.status === 200, res.status !== 200 || statsValid(res, t.code, t.url) !== null), startedAt);
  }
}

export function handleSummary(d) {
  const metrics = {};
  for (const [name, m] of Object.entries(d.metrics)) metrics[name] = m.values;
  return { [LOAD_PATH]: JSON.stringify({ setup: d.setup_data || null, metrics }) };
}
