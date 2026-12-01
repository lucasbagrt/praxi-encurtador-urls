// lib.js: código comum do cenário (shortener.js) e da auditoria (audit.js).

export const env = (k, d) => (__ENV[k] !== undefined && __ENV[k] !== '' ? __ENV[k] : d);
const num = (k, d) => Number(env(k, d));

export const BASE = env('TARGET_BASE_URL', 'http://localhost:9999').replace(/\/$/, '');
export const P = {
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
  sampleShare: num('PRAXI_SAMPLE_SHARE', 0.02), // fração dos codes da carga reconferidos na auditoria
};
export const OFFICIAL = env('PRAXI_MODE', 'local') === 'official';
export const CPU_ISOLATED = env('PRAXI_CPU_ISOLATED', '0') === '1';

export const OPS = ['shorten', 'redirect', 'stats'];
// 'conteudo' = status certo e conteúdo errado (Location, corpo, code que não persiste).
export const CLASSES = ['rede', '404', '4xx', '5xx', 'outro', 'conteudo'];
export const REFERERS = [
  'https://twitter.com/feed',
  'https://news.ycombinator.com/',
  'https://www.reddit.com/r/programming',
  'https://github.com/explore',
  'https://duckduckgo.com/?q=praxi',
  '', // direto (sem Referer)
];
// Cabeçalhos de TODA requisição (seed, carga, verificação, auditoria): iguais em todas as
// fases, para a solução não conseguir distinguir o tráfego do avaliador do da carga.
// ref: Referer (vazio = acesso direto); json: corpo JSON no POST.
export function headers(ref, json) {
  const h = { Accept: 'application/json' };
  if (ref) h.Referer = ref;
  if (json) h['Content-Type'] = 'application/json';
  return h;
}
const REFERER_HOSTS = ['twitter.com', 'news.ycombinator.com', 'www.reddit.com', 'github.com', 'duckduckgo.com', '(direct)'];

// ---------------------------------------------------------------- PRNG com semente
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}
export function prng(seedStr) {
  let a = hash(seedStr);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function classify(status) {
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
// POST /shorten: {code, short_url: "/r/<code>"} e Location terminando em /r/<code>.
export function shortenCode(res) {
  const b = parseJson(res);
  if (!b || typeof b.code !== 'string' || !CODE_RE.test(b.code)) return null;
  if (b.short_url !== `/r/${b.code}`) return null;
  const loc = res.headers.Location || '';
  if (!loc.endsWith(`/r/${b.code}`)) return null;
  return b.code;
}
// GET /stats/:code: estrutura da especificação (o valor exato de `clicks` só é cobrado na auditoria).
export function statsValid(res, code, url) {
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

// Espera GET /admin/contagem-codes responder 2xx; devolve {count, status}.
export function waitHealthy(http, sleep, seconds) {
  const deadline = Date.now() + seconds * 1000;
  let status = 0;
  while (Date.now() < deadline) {
    const r = http.get(`${BASE}/admin/contagem-codes`, { timeout: '2s', responseType: 'text', headers: headers() });
    status = r.status;
    if (status >= 200 && status < 300) return { count: parseInt(String(r.body).trim(), 10), status };
    sleep(1);
  }
  return { count: null, status };
}
