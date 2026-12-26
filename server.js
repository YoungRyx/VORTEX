'use strict';
/* VORTEX live market-data server — zero dependencies, Node 18+.
   Serves the app and proxies real market data so API keys never reach the browser.
   Crypto  : Binance public API (no key)            -> BTCUSD, ETHUSD (USDT pairs)
   FX/Gold : Twelve Data (MARKET_DATA_API_KEY)      -> XAUUSD, EURUSD, ... (indices/oil depend on your plan) */
try { // minimal .env loader (does not override variables already set in the shell)
  for (const line of require('fs').readFileSync(require('path').join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"#]*?)"?\s*(#.*)?$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
} catch (e) { /* no .env file */ }
const http = require('http'), fs = require('fs'), path = require('path');
const Engine = require('./engine.js');
const PORT = +process.env.PORT || 3000;
/* without SATURN_PASS the server only listens on this machine; with it, every route except /healthz needs the password */
const PASS = process.env.SATURN_PASS || '';
const accounts = require('./accounts');
const HOST = PASS ? '0.0.0.0' : '127.0.0.1';
const sha = x => require('crypto').createHash('sha256').update(x).digest();
function authed(req) {
  if (!PASS) return /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || ''); // blocks DNS rebinding
  const m = /^Basic\s+(\S+)$/i.exec(req.headers.authorization || ''); if (!m) return false;
  const s = Buffer.from(m[1], 'base64').toString(), i = s.indexOf(':');
  return i >= 0 && require('crypto').timingSafeEqual(sha(s.slice(i + 1)), sha(PASS));
}
const TD_KEY = process.env.MARKET_DATA_API_KEY || '';
const BINANCE = (process.env.BINANCE_BASE || 'https://api.binance.com').replace(/\/$/, '');
const TWELVE = (process.env.TWELVEDATA_BASE || 'https://api.twelvedata.com').replace(/\/$/, '');
const RPM = Math.max(1, +process.env.TWELVEDATA_RPM || 8);           // free plan = 8 requests/minute
const USE_BINANCE = process.env.DISABLE_BINANCE !== '1';
/* OANDA (free practice account) gives live gold + Nasdaq streaming-grade prices; set OANDA_TOKEN to use it instead of Twelve Data */
const OANDA_TOKEN = process.env.OANDA_TOKEN || '';
const OANDA = (process.env.OANDA_BASE || (process.env.OANDA_ENV === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com')).replace(/\/$/, '');
let OANDA_ACC = process.env.OANDA_ACCOUNT || '';
const DEFAULT_MAP = OANDA_TOKEN ? {
  XAUUSD: ['oanda', 'XAU_USD'], NAS100: ['oanda', 'NAS100_USD'], BTCUSD: ['binance', 'BTCUSDT']
} : {
  /* gold: real XAU/USD candles from Twelve Data when a key is set (see goldTd below). GOLD_FEED=binance uses the PAXG token instead */
  XAUUSD: TD_KEY && !['binance', 'pyth'].includes(process.env.GOLD_FEED || '') ? ['twelve', 'XAU/USD'] : ['binance', 'PAXGUSDT'], NAS100: ['twelve', 'NDX'], BTCUSD: ['binance', 'BTCUSDT']
};
const TD_FALLBACK = { XAUUSD: 'XAU/USD' };
let MAP = DEFAULT_MAP;
try { if (process.env.SYMBOL_MAP) MAP = JSON.parse(process.env.SYMBOL_MAP); } catch (e) { console.error('SYMBOL_MAP is not valid JSON, using defaults'); }
const enabled = ([, [p]]) => (p === 'binance' && USE_BINANCE) || (p === 'twelve' && !!TD_KEY) || (p === 'oanda' && !!OANDA_TOKEN);
const ACTIVE_MAP = Object.fromEntries(Object.entries(MAP).filter(enabled).filter(([k]) => k === 'XAUUSD')); // gold only
const IV = { '1m': ['1m', '1min'], '5m': ['5m', '5min'], '15m': ['15m', '15min'], '30m': ['30m', '30min'], '1H': ['1h', '1h'], '4H': ['4h', '4h'], '1D': ['1d', '1day'] };
const TD_TTL = { '1m': 30e3, '5m': 75e3, '15m': 120e3, '30m': 180e3, '1H': 300e3, '4H': 900e3, '1D': 3600e3 };
/* the scanner only trades these pairs; their Twelve Data requests jump the queue */
const FOCUS = ['XAUUSD'];
const scrub = s => String(s).split(TD_KEY || '\u0000').join('***').split(OANDA_TOKEN || '\u0000').join('***');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJSON(url, ms = 12000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'vortex/1.0', Accept: 'application/json' } });
    const txt = await r.text(); let j;
    try { j = JSON.parse(txt); } catch { throw new Error('upstream returned non-JSON (HTTP ' + r.status + ')'); }
    if (!r.ok) throw new Error((j && (j.msg || j.message)) || 'upstream HTTP ' + r.status);
    return j;
  } catch (e) { throw new Error(scrub(e.name === 'AbortError' ? 'upstream timeout' : e.message)); }
  finally { clearTimeout(t); }
}
/* cache with in-flight de-duplication; serves stale data if the provider errors */
const cache = new Map();
function cached(key, ttl, fn) {
  let e = cache.get(key); const now = Date.now();
  if (e && e.data && now - e.t < ttl) return Promise.resolve(e.data);
  if (e && e.p) return e.p;
  if (!e) { e = {}; cache.set(key, e); }
  e.p = fn().then(d => { e.data = d; e.t = Date.now(); return d; })
    .catch(err => { if (e.data) return e.data; throw err; })
    .finally(() => { e.p = null; });
  return e.p;
}
/* Twelve Data rate-limit queue */
const tdQ = []; let tdBusy = false, tdLast = 0;
async function tdPump() { tdBusy = true; while (tdQ.length) { const j = tdQ.shift(); const wait = Math.max(0, tdLast + 60000 / RPM - Date.now()); if (wait) await sleep(wait); tdLast = Date.now(); getJSON(j.url).then(j.res, j.rej); } tdBusy = false; }
function tdGet(url, hi) { return new Promise((res, rej) => { tdQ[hi ? 'unshift' : 'push']({ url, res, rej }); if (!tdBusy) tdPump(); }); }
const clean = a => a.filter(c => c.t > 0 && c.o > 0 && c.h > 0 && c.l > 0 && c.c > 0).sort((x, y) => x.t - y.t);
/* gold spot: Pyth Network benchmarks (free, no key, real XAU/USD spot with a tick every second, so 1m candles are full like TradingView).
   GOLD_FEED=pyth is the default; GOLD_FEED=binance|twelve opts out. If Pyth fails, we fall back to PAXG + spot calibration. */
const PYTH = (process.env.PYTH_BASE || 'https://benchmarks.pyth.network').replace(/\/$/, '');
const PYTH_RES = { '1m': ['1', 60], '5m': ['5', 300], '15m': ['15', 900], '30m': ['30', 1800], '1H': ['60', 3600], '4H': ['240', 14400], '1D': ['D', 86400] };
const PYTH_ON = process.env.GOLD_FEED === 'pyth'; // the free Pyth chart endpoint was shut down on 26 Aug 2026
async function pythHist(r, from, to) {
  let err; for (const sym of ['Metal.XAU/USD', encodeURIComponent('Metal.XAU/USD')]) { try { return await getJSON(`${PYTH}/v1/shims/tradingview/history?symbol=${sym}&resolution=${r}&from=${from}&to=${to}`); } catch (e) { err = e; } } throw err;
}
async function pythCandles(tf) {
  const [r, sec] = PYTH_RES[tf], to = Math.floor(Date.now() / 1000), from = to - sec * 520;
  const j = await pythHist(r, from, to);
  if (!j || j.s !== 'ok' || !Array.isArray(j.t) || !j.t.length) throw new Error('Pyth: no data');
  return clean(j.t.map((t, i) => ({ t: t * 1000, o: +j.o[i], h: +j.h[i], l: +j.l[i], c: +j.c[i], v: +(j.v && j.v[i] || 0) })));
}
async function binanceCandles(sym, tf) {
  const j = await getJSON(`${BINANCE}/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=${IV[tf][0]}&limit=1000`);
  if (!Array.isArray(j)) throw new Error('unexpected Binance response');
  return clean(j.map(k => ({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] })));
}
const OG = { '1m': 'M1', '5m': 'M5', '15m': 'M15', '30m': 'M30', '1H': 'H1', '4H': 'H4', '1D': 'D' };
async function oandaGet(p) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 12000);
  try { const r = await fetch(OANDA + p, { headers: { Authorization: 'Bearer ' + OANDA_TOKEN }, signal: ac.signal }); if (!r.ok) throw new Error('OANDA HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
async function oandaAccount() {
  if (OANDA_ACC) return OANDA_ACC;
  const j = await oandaGet('/v3/accounts'); if (!j.accounts || !j.accounts.length) throw new Error('OANDA: no account found for this token');
  return (OANDA_ACC = j.accounts[0].id);
}
async function oandaCandles(sym, tf) {
  const j = await oandaGet(`/v3/instruments/${sym}/candles?granularity=${OG[tf]}&count=500&price=M`);
  if (!Array.isArray(j.candles)) throw new Error('unexpected OANDA response');
  return clean(j.candles.map(k => ({ t: Date.parse(k.time), o: +k.mid.o, h: +k.mid.h, l: +k.mid.l, c: +k.mid.c, v: +(k.volume || 0) })));
}
async function oandaQuotes(list) {
  const acc = await oandaAccount(), j = await oandaGet(`/v3/accounts/${acc}/pricing?instruments=${encodeURIComponent(list.join(','))}`), out = {};
  (j.prices || []).forEach(x => { const b = +(x.bids && x.bids[0] && x.bids[0].price), a = +(x.asks && x.asks[0] && x.asks[0].price); if (b > 0 && a > 0) out[x.instrument] = (a + b) / 2; });
  return out;
}
const tdAlt = { NDX: 'QQQ', DJI: 'DIA', SPX: 'SPY' }, tdBad = {}, tdProxy = sym => !!(tdAlt[sym] && tdBad[sym] && Date.now() - tdBad[sym] < 6 * 3600e3);
async function tdFetch(sym, tf, hi, scale, size = 500) {
  const j = await tdGet(`${TWELVE}/time_series?symbol=${encodeURIComponent(sym)}&interval=${IV[tf][1]}&outputsize=${size}&order=ASC&timezone=UTC&apikey=${encodeURIComponent(TD_KEY)}`, hi);
  if (j.status === 'error' || !Array.isArray(j.values)) throw new Error(scrub(j.message || 'Twelve Data error'));
  return clean(j.values.map(v => ({ t: Date.parse(String(v.datetime).replace(' ', 'T') + 'Z'), o: +v.open * scale, h: +v.high * scale, l: +v.low * scale, c: +v.close * scale, v: +(v.volume || 0) })));
}
/* index symbols are paid-plan on Twelve Data: fall back to the ETF proxy (QQQ for the Nasdaq-100). NAS_PROXY_SCALE (e.g. 41) converts ETF price to index points */
async function tdCandles(sym, tf, hi) {
  const sc = +process.env.NAS_PROXY_SCALE > 0 ? +process.env.NAS_PROXY_SCALE : 1;
  if (tdProxy(sym)) return tdFetch(tdAlt[sym], tf, hi, sym === 'NDX' ? sc : 1);
  try { return await tdFetch(sym, tf, hi, 1); }
  catch (e) { if (tdAlt[sym] && !/timeout|credit|limit|minute/i.test(e.message)) { tdBad[sym] = Date.now(); return tdFetch(tdAlt[sym], tf, hi, sym === 'NDX' ? sc : 1); } throw e; }
}
/* Real gold on the free Twelve Data plan (800 requests a day, 8 a minute). Only three series are ever requested and every other timeframe is built from them:
   1m every 150 s (~576/day), 1h every 15 min (~96/day), 1day every 6 h. One request costs one credit whatever its size. Barely anything is requested while gold is shut. */
const GOLD_RAW = { '1m': ['1m', 5000, 150e3], '5m': ['1m'], '15m': ['1m'], '30m': ['1m'], '1H': ['1H', 2500, 900e3], '4H': ['1H'], '1D': ['1D', 500, 6 * 3600e3] };
const GOLD_SEC = { '5m': 300, '15m': 900, '30m': 1800, '4H': 14400 };
const goldTD = () => !!(ACTIVE_MAP.XAUUSD && ACTIVE_MAP.XAUUSD[0] === 'twelve');
function resample(a, sec) {
  const out = [];
  for (const c of a) { const k = Math.floor(c.t / (sec * 1000)) * sec * 1000, x = out[out.length - 1]; if (x && x.t === k) { x.h = Math.max(x.h, c.h); x.l = Math.min(x.l, c.l); x.c = c.c; x.v += c.v; } else out.push({ t: k, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }); }
  return out.slice(1); // the first bucket is usually cut off
}
/* drop candles from when gold was shut: weekends, plus any 30 minutes or more where price did not move (holidays, dead feed) */
function trading(a) {
  const b = a.filter(c => fxOpenNow(c.t)); if (b.length < 3) return b;
  let step = Infinity; for (let i = 1; i < Math.min(b.length, 50); i++) step = Math.min(step, b[i].t - b[i - 1].t);
  if (step >= 864e5) return b;
  const need = Math.max(2, Math.ceil(30 * 60000 / step)), out = [];
  for (let i = 0; i < b.length;) {
    let j = i, hi = -Infinity, lo = Infinity;
    while (j < b.length) { const h = Math.max(hi, b[j].h), l = Math.min(lo, b[j].l); if (h - l > 0.00015 * b[j].c) break; hi = h; lo = l; j++; }
    if (j - i >= need) i = j; else out.push(b[i++]);
  }
  return out;
}
const goldRaw = base => { const [, size, ttl] = GOLD_RAW[base]; return cached('raw|' + base, fxOpenNow() ? ttl : 3600e3, () => tdFetch('XAU/USD', base, true, 1, size).then(trading).then(a => { if (!a.length) throw new Error('no candles returned'); GOLD.err = ''; if (base === '1m') goldOffset(a).catch(() => {}); return a; }).catch(e => { GOLD.err = scrub(e.message || String(e)); throw e; })); };
const goldOlder = () => cached('raw|5m', 3600e3, () => tdFetch('XAU/USD', '5m', true, 1, 5000).then(trading));
/* the chart's last price ticks with PAXG, shifted to match the last real gold candle (no extra credits) */
async function goldOffset(a) {
  if (!USE_BINANCE || a.length < 3) return;
  const k = await binanceCandles('PAXGUSDT', '1m'), ref = a[a.length - 2], p = k.find(c => c.t === ref.t);
  if (p && Math.abs(ref.c - p.c) < 0.03 * ref.c) { GOLD.off = ref.c - p.c; GOLD.t = Date.now(); }
}
async function goldTd(tf) {
  const base = GOLD_RAW[tf][0];
  try {
    let a = await goldRaw(base); if (!GOLD_SEC[tf]) return a;
    if (base === '1m') {
      const recent = resample(a, 300), older = await goldOlder().catch(() => []);
      a = recent.length ? older.filter(c => c.t < recent[0].t).concat(recent) : older;
    }
    return GOLD_SEC[tf] === 300 ? a : resample(a, GOLD_SEC[tf]);
  }
  catch (e) { if (!USE_BINANCE) throw e; return (await binanceCandles('PAXGUSDT', tf)).filter(c => fxOpenNow(c.t)).map(c => Object.assign(c, { o: c.o + GOLD.off, h: c.h + GOLD.off, l: c.l + GOLD.off, c: c.c + GOLD.off, paxg: true })); } // chart stays up; the scanner will not signal on these
}
const series = (sym, tf) => {
  if (sym === 'XAUUSD' && goldTD()) return cached(sym + '|' + tf, 5000, () => goldTd(tf)); const [p, s] = ACTIVE_MAP[sym]; return cached(sym + '|' + tf, p === 'binance' || p === 'oanda' ? 3000 : TD_TTL[tf], () => (p === 'binance' ? (sym === 'XAUUSD' && PYTH_ON ? pythCandles(tf).then(a => { GOLD.pyth = Date.now(); GOLD.t = GOLD.t || Date.now(); return a; }).catch(e => { GOLD.pyth = 0; GOLD.err = scrub(e.message || String(e)); return binanceCandles(s, tf).then(goldAdj); }) : binanceCandles(s, tf).then(a => (sym === 'XAUUSD' ? goldAdj(a) : a))).catch(e => { if (TD_FALLBACK[sym] && TD_KEY) return tdCandles(TD_FALLBACK[sym], tf, true); throw e; }) : p === 'oanda' ? oandaCandles(s, tf) : tdCandles(s, tf, FOCUS.includes(sym))).then(a => { if (!a.length) throw new Error('no candles returned'); return a; })); };

/* gold calibration: PAXG (a gold token) trades a few dollars off spot XAU/USD and the gap drifts. We keep the free real-time PAXG candles but shift them by the live gap to spot,
   re-measured against Twelve Data XAU/USD every 5 minutes (about 290 credits a day). Skipped while the gold market is closed. GOLD_OFFSET=<number> forces a fixed gap, GOLD_CALIBRATE=0 turns it off. */
const GOLD = { off: Number.isFinite(+process.env.GOLD_OFFSET) && process.env.GOLD_OFFSET !== undefined && process.env.GOLD_OFFSET !== '' ? +process.env.GOLD_OFFSET : 0, t: 0, spot: 0, err: '' };
const goldAdj = a => (GOLD.off ? a.map(c => ({ t: c.t, o: c.o + GOLD.off, h: c.h + GOLD.off, l: c.l + GOLD.off, c: c.c + GOLD.off, v: c.v })) : a);
async function calibrateGold() {
  if (GOLD.pyth && Date.now() - GOLD.pyth < 120000) return;
  if (process.env.GOLD_CALIBRATE === '0' || process.env.GOLD_OFFSET || !TD_KEY || !ACTIVE_MAP.XAUUSD || ACTIVE_MAP.XAUUSD[0] !== 'binance' || !fxOpenNow()) return;
  try {
    const j = await tdGet(`${TWELVE}/price?symbol=${encodeURIComponent('XAU/USD')}&apikey=${encodeURIComponent(TD_KEY)}`, true);
    const spot = +j.price; if (!(spot > 0)) throw new Error(scrub(j.message || 'no spot price'));
    const k = await getJSON(`${BINANCE}/api/v3/ticker/price?symbol=${encodeURIComponent(ACTIVE_MAP.XAUUSD[1])}`), pax = +k.price;
    if (!(pax > 0)) throw new Error('no PAXG price');
    const gap = spot - pax; if (Math.abs(gap) > 0.03 * spot) throw new Error('gap too large, ignored');
    GOLD.off = GOLD.t ? GOLD.off * 0.5 + gap * 0.5 : gap; GOLD.t = Date.now(); GOLD.spot = spot; GOLD.err = '';
    console.log('gold gap to spot', gap.toFixed(2), '→ offset', GOLD.off.toFixed(2));
  } catch (e) { GOLD.err = scrub(e.message || String(e)); console.error('gold calibrate:', GOLD.err); }
}
setInterval(() => calibrateGold().catch(() => {}), 5 * 60000); setTimeout(() => calibrateGold().catch(() => {}), 2500);
async function quotes() {
  const out = {}, bs = Object.entries(ACTIVE_MAP).filter(([, [p]]) => p === 'binance');
  if (bs.length) {
    try {
      const list = JSON.stringify(bs.map(([, [, s]]) => s));
      const arr = await cached('bq', 1500, () => getJSON(`${BINANCE}/api/v3/ticker/price?symbols=${encodeURIComponent(list)}`));
      const m = Object.fromEntries(arr.map(x => [x.symbol, +x.price]));
      bs.forEach(([k, [, s]]) => { if (m[s] > 0) out[k] = { price: m[s] + (k === 'XAUUSD' ? GOLD.off : 0), t: Date.now(), src: 'binance' }; });
      if (PYTH_ON && out.XAUUSD) { try { const g = await series('XAUUSD', '1m'); if (GOLD.pyth && Date.now() - GOLD.pyth < 120000 && g.length) out.XAUUSD = { price: g[g.length - 1].c, t: Date.now(), src: 'pyth' }; } catch (e) { /* keep binance */ } }
    } catch (e) { /* fall through to cached candles */ }
  }
  if (goldTD() && USE_BINANCE && GOLD.t && Date.now() - GOLD.t < 15 * 60000 && fxOpenNow()) {
    try { const x = await cached('paxq', 1500, () => getJSON(`${BINANCE}/api/v3/ticker/price?symbol=PAXGUSDT`)); if (+x.price > 0) out.XAUUSD = { price: +x.price + GOLD.off, t: Date.now(), src: 'twelvedata' }; } catch (e) { /* fall through to cached candles */ }
  }
  const os = Object.entries(ACTIVE_MAP).filter(([, [p]]) => p === 'oanda');
  if (os.length) {
    try {
      const m = await cached('oq', 1500, () => oandaQuotes(os.map(([, [, s]]) => s)));
      os.forEach(([k, [, s]]) => { if (m[s] > 0) out[k] = { price: m[s], t: Date.now(), src: 'oanda' }; });
    } catch (e) { /* fall through to cached candles */ }
  }
  for (const k of Object.keys(ACTIVE_MAP)) {           // freshest cached candle for everything not covered above
    if (out[k]) continue; let best = null;
    for (const tf of Object.keys(IV)) { const e = cache.get(k + '|' + tf); if (e && e.data && e.data.length && (!best || e.t > best.t)) best = { t: e.t, price: e.data[e.data.length - 1].c }; }
    if (best) out[k] = { price: best.price, t: best.t, src: ACTIVE_MAP[k][0] === 'twelve' ? 'twelvedata' : ACTIVE_MAP[k][0] };
  }
  return out;
}

/* price alerts: saved to alerts.json, checked every 15s, fired via Telegram — no browser needed.
   POST /api/alerts {sym, price, dir:'above'|'below'} · GET /api/alerts · DELETE /api/alerts?id=<id> */
const ALERTS_FILE = path.join(__dirname, 'alerts.json');
let alerts = [];
try {
  const j = JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8'));
  if (Array.isArray(j)) alerts = j.filter(a => a && a.id && a.sym && isFinite(+a.price) && (a.dir === 'above' || a.dir === 'below'));
} catch (e) { /* no alerts file yet */ }
function saveAlerts() {
  try { const tmp = ALERTS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(alerts)); fs.renameSync(tmp, ALERTS_FILE); }
  catch (e) { console.error('alerts save failed:', e.message); }
}
const tgSend = async (tok, cid, text) => (await fetch('https://api.' + 'telegram.org/bot' + tok + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: cid, text }) })).json();
/* live prices for the watcher: Binance batch ticker + freshest 1m close for Twelve Data symbols
   (1m candles cache for 30s, so each alerted TD symbol costs at most 1 request of the RPM budget even with no browser polling) */
async function alertPrices(syms) {
  const out = {};
  try { const q = await quotes(); for (const s of syms) if (q[s] && q[s].price > 0) out[s] = q[s].price; } catch (e) { /* fall through to candles */ }
  for (const s of syms) {
    if (!ACTIVE_MAP[s] || ACTIVE_MAP[s][0] !== 'twelve') continue;
    try { const a = await series(s, '1m'); if (a.length) out[s] = a[a.length - 1].c; } catch (e) { /* keep any stale price from quotes() */ }
  }
  return out;
}
let alertBusy = false;
setInterval(async () => {
  if (alertBusy) return;
  const tok = process.env.TELEGRAM_BOT_TOKEN, cid = process.env.TELEGRAM_CHAT_ID;
  if (!tok || !cid) return;
  const pending = alerts.filter(a => !a.triggered && !(a.expires && Date.now() > a.expires));
  if (!pending.length) return;
  alertBusy = true;
  try {
    const prices = await alertPrices([...new Set(pending.map(a => a.sym))]);
    let changed = false;
    for (const a of pending) {
      const p = prices[a.sym];
      if (!(p > 0)) continue;
      if (a.dir === 'below' ? p <= +a.price : p >= +a.price) {
        const text = 'VORTEX ALERT: ' + a.sym + (a.dir === 'below' ? ' dropped to ' : ' rose to ') + p + ' (target ' + a.price + ')';
        let ok = false, err = '';
        try { const tj = await tgSend(tok, cid, text); ok = !!tj.ok; if (!ok) err = tj.description || 'telegram error'; }
        catch (e) { err = scrub(e.message || 'send failed'); }
        if (ok) { a.triggered = Date.now(); changed = true; }
        else if (++a.fails >= 10) { a.triggered = Date.now(); a.error = String(err).slice(0, 120); changed = true; console.error('alert gave up after 10 send failures:', a.sym, err); }
        else console.error('alert send failed, will retry:', scrub(err));
      }
    }
    if (changed) saveAlerts();
  } catch (e) { console.error('alert loop error:', scrub(e.message || String(e))); }
  finally { alertBusy = false; }
}, 15000);

/* ---------- signals: 24/7 scanner, one Telegram alert per signal, full history (signals.json) ----------
   The scanner runs on the server, so alerts fire with no browser open and never repeat when you click a pair.
   Every signal is stored (open -> tp / sl / expired) whether or not you traded it. */
const SIG_ON = process.env.DISABLE_SIGNALS !== '1';
const SCAN_MS = Math.max(20, +process.env.SIGNAL_SCAN_SEC || 60) * 1000;
const STYLE_KEYS = Object.keys(Engine.STYLES);
const SCAN_STYLES = (process.env.SIGNAL_STYLES || 'day').split(',').map(x => x.trim()).filter(x => Engine.STYLES[x]);
/* an open signal only closes when TP or SL is hit; the safety expiry is long (SIGNAL_TTL_HOURS=0 turns it off completely) */
const TTL_DEF = { scalp: 24, day: 72, swing: 336 }, CD_DEF = { scalp: 30, day: 120, swing: 480 };
const styleOf = s => (Engine.STYLES[s.style] ? s.style : 'day');
const ttlMs = s => { const e = process.env.SIGNAL_TTL_HOURS; if (e !== undefined && e !== '') { const h = +e; return h > 0 ? h * 3600000 : Infinity; } return (TTL_DEF[styleOf(s)] || 72) * 3600000; };
const cdMs = st => { const e = process.env.SIGNAL_COOLDOWN_MIN; if (e !== undefined && e !== '') return Math.max(0, +e || 0) * 60000; return (CD_DEF[st] || 120) * 60000; };
const MODE = Engine.MODES[process.env.SIGNAL_MODE] ? process.env.SIGNAL_MODE : 'balanced';
const MIN_SCORE = +process.env.SIGNAL_MIN_SCORE || Engine.MODES[MODE];
const SIGNALS_FILE = process.env.SIGNALS_FILE || path.join(__dirname, 'signals.json');
let signals = [];
try {
  const j = JSON.parse(fs.readFileSync(SIGNALS_FILE, 'utf8'));
  if (Array.isArray(j)) signals = j.filter(s => s && s.id && s.sym && (s.dir === 'Long' || s.dir === 'Short') && isFinite(+s.entry) && isFinite(+s.sl) && isFinite(+s.tp));
} catch (e) { /* no signals file yet */ }
function saveSignals() {
  try { const tmp = SIGNALS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(signals)); fs.renameSync(tmp, SIGNALS_FILE); }
  catch (e) { console.error('signals save failed:', e.message); }
}
const tgOn = () => !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
let tgState = { ok: null, err: '', last: 0 };
async function tgSendLogged(text) {
  if (!tgOn()) { tgState = { ok: false, err: 'Telegram not configured in .env', last: Date.now() }; return false; }
  try {
    const tj = await tgSend(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID, text);
    tgState = { ok: !!tj.ok, err: tj.ok ? '' : (tj.description || 'telegram error'), last: Date.now() };
    return !!tj.ok;
  } catch (e) { tgState = { ok: false, err: scrub(e.message || 'send failed'), last: Date.now() }; return false; }
}
const fp = n => (n >= 100 ? n.toFixed(2) : n >= 10 ? n.toFixed(3) : n >= 1 ? n.toFixed(4) : n.toFixed(5));
const styleTag = s => { const c = Engine.STYLES[styleOf(s)]; return c.label + ' · ' + c.tfs.trigger + '/' + c.tfs.structure + '/' + c.tfs.bias; };
const sigText = s => 'VORTEX SIGNAL ' + s.grade + '\n' + (s.dir === 'Long' ? '🟢 LONG ' : '🔴 SHORT ') + s.sym + '\n' + styleTag(s) + '\nEntry: ' + fp(s.entry) + '\nSL: ' + fp(s.sl) + '\nTP: ' + fp(s.tp) + '  (RR 1:' + s.rr + ')\nScore: ' + s.score + '/100\n' + (s.reasons || []).slice(0, 4).map(r => '• ' + r).join('\n') + '\nNot advice. Verify the price with your broker.';
const resText = s => (s.status === 'tp' ? '✅ TP HIT ' : s.status === 'sl' ? '❌ SL HIT ' : '⏱ EXPIRED ') + s.sym + ' ' + s.dir + '\nResult: ' + (s.r > 0 ? '+' : '') + s.r + 'R';
const fxOpenNow = (at = Date.now()) => { const d = new Date(at), dy = d.getUTCDay(), h = d.getUTCHours(); return dy === 6 ? false : dy === 0 ? h >= 22 : dy === 5 ? h < 22 : true; };

/* advance one open signal using the cached 15m candles (wicks count) plus the live price; both hit in one candle = SL (conservative) */
function stepSignal(s, price, candles) {
  const d = s.dir === 'Long' ? 1 : -1, risk = Math.abs(s.entry - s.sl) || 1, R = p => (p - s.entry) * d / risk;
  let hit = null, hp = null;
  const touch = (hi, lo) => {
    s.mfe = Math.max(s.mfe || 0, R(d > 0 ? hi : lo)); s.mae = Math.min(s.mae || 0, R(d > 0 ? lo : hi));
    const slHit = d > 0 ? lo <= s.sl : hi >= s.sl, tpHit = d > 0 ? hi >= s.tp : lo <= s.tp;
    if (slHit) { hit = 'sl'; hp = s.sl; } else if (tpHit) { hit = 'tp'; hp = s.tp; }
  };
  for (const c of candles || []) { if (c.t < s.created) continue; touch(c.h, c.l); if (hit) break; }
  if (!hit && price > 0) touch(price, price);
  if (!hit && Date.now() - s.created > ttlMs(s)) { hit = 'expired'; hp = price > 0 ? price : s.entry; }
  if (hit) { s.status = hit; s.exit = hp; s.closed = Date.now(); s.r = +R(hp).toFixed(2); }
}
async function flushNotifications() {
  if (!tgOn()) { tgState = { ok: false, err: 'Telegram not configured in .env', last: Date.now() }; return; }
  for (const s of signals.slice().reverse()) {
    if (!s.notified && (s.nfails || 0) < 5 && Date.now() - s.created < 6 * 3600000) {
      if (await tgSendLogged(sigText(s))) s.notified = true; else s.nfails = (s.nfails || 0) + 1;
      saveSignals();
    }
    if (s.status !== 'open' && s.notified && !s.resNotified && (s.rfails || 0) < 5) {
      if (await tgSendLogged(resText(s))) s.resNotified = true; else s.rfails = (s.rfails || 0) + 1;
      saveSignals();
    }
  }
}
let scanBusy = false, scanInfo = { last: 0, err: '', scanned: 0, pairs: {} };
const STALE = { '5m': 25, '15m': 50, '1H': 150, '4H': 480 };   // minutes since the trigger candle opened
async function lockScan() { const t = Date.now(); while (scanBusy) { if (Date.now() - t > 90000) throw new Error('scanner busy, try again in a moment'); await sleep(250); } scanBusy = true; }
const usOpenNow = () => { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date()), g = k => p.find(x => x.type === k).value, m = (+g('hour') % 24) * 60 + +g('minute'); return !['Sat', 'Sun'].includes(g('weekday')) && m >= 570 && m < 960; };
/* evaluate one pair for one trading style (never signals on stale data) */
async function evalSignal(sym, style, q) {
  const cfg = Engine.STYLES[style], crypto = ACTIVE_MAP[sym][0] === 'binance', out = { sym, style, state: '', note: '' };
  if (!crypto && !(tdProxy(ACTIVE_MAP[sym][1]) ? usOpenNow() : fxOpenNow())) return Object.assign(out, { state: 'closed', note: 'market closed' });
  const c = {};
  try { for (const tf of [cfg.tfs.trigger, cfg.tfs.structure, cfg.tfs.bias]) c[tf] = await series(sym, tf); }
  catch (e) { return Object.assign(out, { state: 'error', note: 'no candle data: ' + scrub(String(e.message || e)).slice(0, 80) }); }
  const tr = c[cfg.tfs.trigger], lc = tr[tr.length - 1];
  if (!crypto && Date.now() - lc.t > (STALE[cfg.tfs.trigger] || 25) * 60000) return Object.assign(out, { state: 'error', note: 'candles are stale (last ' + Math.round((Date.now() - lc.t) / 60000) + ' min ago), skipped' });
  const price = crypto && q[sym] && q[sym].price > 0 ? q[sym].price : lc.c;
  if (!(price > 0)) return Object.assign(out, { state: 'error', note: 'no live price' });
  const ev = Engine.evaluate({ sym, price, candles: c, crypto, now: Date.now(), minScore: MIN_SCORE, mode: MODE, style });
  return Object.assign(out, { ev, price, state: ev.direction === 'No Setup' ? 'none' : 'signal' });
}
/* one signal per pair: evaluate every style, keep only the strongest setup */
async function pickForSym(sym, q, styles) {
  const rows = []; for (const st of styles) rows.push(await evalSignal(sym, st, q));
  const best = rows.filter(r => r.state === 'signal').sort((x, y) => y.ev.score - x.ev.score || y.ev.rr - x.ev.rr)[0] || null;
  return { rows, best };
}
function holdOff(sym, dir) {
  const last = signals.filter(s => s.sym === sym && s.closed).sort((x, y) => y.closed - x.closed)[0]; if (!last) return '';
  const env = process.env.SIGNAL_COOLDOWN_MIN, base = env !== undefined && env !== '' ? Math.max(0, +env || 0) * 60000 : 45 * 60000, age = Date.now() - last.closed;
  if (age < base) return 'cooldown after the last signal';
  if (last.status === 'sl' && last.dir === dir && age < 4 * 3600e3) return 'same direction just hit SL, waiting for a new level';
  return '';
}
/* every signal is stored immediately and is never deleted (history is permanent) */
function openSignal(r, source) {
  const ev = r.ev, s = { id: 'S' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), sym: r.sym, style: r.style, tfs: ev.tfs, dir: ev.direction, entry: r.price, sl: ev.sl, tp: ev.tp, rr: +ev.rr.toFixed(2), score: ev.score, grade: ev.grade, reasons: ev.reasons.slice(0, 6), source: source || 'auto', created: Date.now(), status: 'open', taken: null, notified: false, nfails: 0, mfe: 0, mae: 0 };
  signals.unshift(s); saveSignals(); return s;
}
async function stepOpenSignals(q) {
  let changed = false;
  for (const sym of new Set(signals.filter(s => s.status === 'open').map(s => s.sym))) if (ACTIVE_MAP[sym]) await series(sym, '15m').catch(() => {});
  for (const s of signals) {
    if (s.status !== 'open') continue;
    const e = cache.get(s.sym + '|15m'), before = s.status;
    stepSignal(s, q[s.sym] && q[s.sym].price, e && e.data); if (s.status !== before) changed = true;
  }
  if (changed) saveSignals();
}
const pairOrder = () => FOCUS.filter(k => ACTIVE_MAP[k]);
async function scanSignals() {
  if (scanBusy || !SIG_ON) return; scanBusy = true;
  try {
    const q = await quotes(); let scanned = 0;
    await stepOpenSignals(q);
    const pairs = {}; scanInfo.pairs = pairs;
    for (const sym of pairOrder()) {
      const open = signals.find(x => x.sym === sym && x.status === 'open');
      if (open) { pairs[sym] = 'has an open ' + open.dir + ' signal'; continue; }
      const { rows, best } = await pickForSym(sym, q, SCAN_STYLES);
      if (best) {
        const hold = holdOff(sym, best.ev.direction);
        if (hold) pairs[sym] = hold; else { openSignal(best); pairs[sym] = 'SIGNAL ' + best.ev.direction + ' (' + Engine.STYLES[best.style].label + ')'; }
        scanned++;
      } else {
        const ev = rows.filter(r => r.ev).sort((x, y) => y.ev.score - x.ev.score)[0];
        if (ev) { pairs[sym] = 'no setup: score ' + ev.ev.score + '/100 (' + ((ev.ev.blockers || []).slice(0, 2).join('; ') || 'no clear setup') + ')'; scanned++; }
        else pairs[sym] = (rows[0] && rows[0].note) || 'no data';
      }
    }
    scanInfo.scanned = scanned; scanInfo.err = '';
    await flushNotifications();
  } catch (e) { scanInfo.err = scrub(e.message || String(e)); console.error('signal scan error:', scanInfo.err); }
  finally { scanBusy = false; scanInfo.last = Date.now(); }
}
if (SIG_ON) { setInterval(scanSignals, SCAN_MS); setTimeout(scanSignals, 4000); }


/* ---- VORTEX marks: real-time sniper entries on the 1-minute chart ----
   A mark is written ONCE, when a 1m candle has CLOSED as a rejection at a key level (wick through the level, close back on the right side).
   It is stored with the bar time and price and never changes or moves. Nothing is back-filled after downtime. */
const MARKS_FILE = process.env.MARKS_FILE || path.join(__dirname, 'data', 'marks.json');
let marks = [];
try { const j = JSON.parse(fs.readFileSync(MARKS_FILE, 'utf8')); if (Array.isArray(j)) marks = j.filter(m => m && m.id && m.sym && (m.side === 'BUY' || m.side === 'SELL') && isFinite(+m.price) && isFinite(+m.t)); } catch (e) { /* none yet */ }
function saveMarks() { try { fs.mkdirSync(path.dirname(MARKS_FILE), { recursive: true }); const tmp = MARKS_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(marks.slice(0, 5000))); fs.renameSync(tmp, MARKS_FILE); } catch (e) { console.error('marks save failed:', e.message); } try { gistPush(); } catch (e) { /* later */ } }
const MARK_SYMS = ['XAUUSD'];
const MARK_GAP = Math.max(5, +process.env.MARK_COOLDOWN_MIN || 60) * 60000;
/* fewer arrows: strong levels only, one an hour at most, the same level not again for 4 hours */
/* signals are read from 5-minute candles (SIGNAL_TF=1m goes back to 1-minute) */
const SIG_TF = process.env.SIGNAL_TF === '1m' ? '1m' : '5m', SIG_MS = SIG_TF === '1m' ? 60000 : 300000;
const MARK_RULE = { gap: Math.round(MARK_GAP / SIG_MS), relevel: Math.round(240 * 60000 / SIG_MS), minScore: 8 };
const barMs = m => (m.tf === '5m' ? 300000 : 60000);
const to5 = a => (SIG_TF === '1m' ? a : resample(a, 300));
/* confirm candle: within 5 closed candles, a close beyond the signal candle's high (BUY) / low (SELL) before its other end breaks. Decided once, never changed. */
function confirmMarks(sym, bars, tf) {
  const closed = bars.slice(0, -1); let changed = false;
  for (const m of marks) {
    if (m.sym !== sym || m.conf !== undefined || (m.tf || '1m') !== tf) continue;
    const i = closed.findIndex(c => c.t === m.t); if (i < 0) continue;
    const s = closed[i], buy = m.side === 'BUY', next = closed.slice(i + 1, i + 6);
    for (const c of next) {
      if (buy ? c.c > s.h : c.c < s.l) { m.conf = c.t; break; }
      if (buy ? c.l < s.l : c.h > s.h) { m.conf = 0; break; }
    }
    if (m.conf === undefined && next.length === 5) m.conf = 0;
    if (m.conf !== undefined) changed = true;
  }
  if (changed) saveMarks();
}
const lastSeen = {}; const markScan = { last: 0, err: '', info: {} }; const BOOT_AT = Date.now();
function markText(m) { return 'VORTEX ' + (m.kind === 'level' ? '⭐ LEVEL ' : '') + (m.side === 'BUY' ? '🟢 BUY ' : '🔴 SELL ') + m.sym + '\nPrice: ' + fp(m.price) + (m.kind === 'level' ? '\nConfirmed at ' + m.ktf + ': ' + fp(m.level) : '\nKey level: ' + fp(m.level) + ' (' + m.ktf + ', turned ' + m.touches + 'x)' + (m.big ? '\nBIG REVERSAL' : '')) + '\nReal time, ' + (m.tf || '1m') + ' close. Analysis only.'; }
/* ---- trades the owner took, entered by hand in the admin panel ---- */
const TRADES_FILE = process.env.TRADES_FILE || path.join(__dirname, 'data', 'trades.json');
let trades = [];
try { const j = JSON.parse(fs.readFileSync(TRADES_FILE, 'utf8')); if (Array.isArray(j)) trades = j; } catch (e) { /* none yet */ }
function saveTrades() { trades.sort((a, b) => b.t - a.t); try { fs.mkdirSync(path.dirname(TRADES_FILE), { recursive: true }); fs.writeFileSync(TRADES_FILE + '.tmp', JSON.stringify(trades)); fs.renameSync(TRADES_FILE + '.tmp', TRADES_FILE); } catch (e) { console.error('trades save failed:', e.message); } gistPush(); }
/* returns the cleaned trade, or a string saying what is wrong */
function cleanTrade(b) {
  const t = +b.t, pips = Math.abs(+b.pips), entry = +b.entry;
  if (!(t > 0) || t > Date.now() + 300000) return 'enter the date and time of the trade (not in the future)';
  if (b.side !== 'BUY' && b.side !== 'SELL') return 'choose BUY or SELL';
  if (!['win', 'loss', 'be'].includes(b.res)) return 'choose win, loss or breakeven';
  if (b.res !== 'be' && !(pips > 0 && pips < 100000)) return 'enter the pips';
  return { t, side: b.side, res: b.res, pips: b.res === 'be' ? 0 : +(b.res === 'loss' ? -pips : pips).toFixed(1), entry: entry > 0 ? entry : 0, note: String(b.note || '').slice(0, 160) };
}
/* ---- levels the owner posts ahead of time. The server stamps the posting time; a posted batch cannot be edited, only removed. ---- */
const LEVELS_FILE = process.env.LEVELS_FILE || path.join(__dirname, 'data', 'levels.json');
let levels = [];
try { const j = JSON.parse(fs.readFileSync(LEVELS_FILE, 'utf8')); if (Array.isArray(j)) levels = j; } catch (e) { /* none yet */ }
function saveLevels() { levels.sort((a, b) => b.at - a.at); levels = levels.slice(0, 200); try { fs.mkdirSync(path.dirname(LEVELS_FILE), { recursive: true }); fs.writeFileSync(LEVELS_FILE + '.tmp', JSON.stringify(levels)); fs.renameSync(LEVELS_FILE + '.tmp', LEVELS_FILE); } catch (e) { console.error('levels save failed:', e.message); } gistPush(); }
/* ---- backup: Render's free disk is wiped on every deploy, so the record is also mirrored to a private GitHub Gist (set GITHUB_TOKEN with the "gist" scope + MARKS_GIST_ID) and restored on start ---- */
const GH_TOKEN = process.env.GITHUB_TOKEN || process.env.MARKS_GIST_TOKEN || '', GIST_ID = process.env.MARKS_GIST_ID || '';
const gist = { on: !!(GH_TOKEN && GIST_ID), last: 0, err: '', restored: 0 }; let gistTimer = null, gistDirty = false;
async function gistFetch(method, body) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 15000);
  try { const r = await fetch('https://api.github.com/gists/' + GIST_ID, { method, headers: { Authorization: 'Bearer ' + GH_TOKEN, Accept: 'application/vnd.github+json', 'User-Agent': 'vortex', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: ac.signal }); if (!r.ok) throw new Error('GitHub HTTP ' + r.status); return await r.json(); } finally { clearTimeout(t); }
}
function gistPush() {
  if (!gist.on) return; gistDirty = true; if (gistTimer || !gist.ready) return;
  gistTimer = setTimeout(async () => { gistTimer = null; if (!gistDirty) return; gistDirty = false; try { await gistFetch('PATCH', { files: { 'marks.json': { content: JSON.stringify(marks.slice(0, 5000)) }, 'trades.json': { content: JSON.stringify(trades) }, 'levels.json': { content: JSON.stringify(levels) }, ...(PAY.saved ? { 'payment.json': { content: JSON.stringify({ methods: PAY.methods, plans: PAY.plans, saved: PAY.saved }) } } : {}) } }); gist.last = Date.now(); gist.err = ''; } catch (e) { gist.err = scrub(e.message || String(e)); gistDirty = true; } }, 45000);
}
async function gistRestore() {
  if (!gist.on) return;
  try {
    const j = await gistFetch('GET'), files = j.files || {}, tf = files['trades.json'], f = files['marks.json'];
    if (tf) { const all = JSON.parse(tf.truncated ? await (await fetch(tf.raw_url)).text() : tf.content); if (Array.isArray(all)) { const ids = new Set(trades.map(x => x.id)); trades.push(...all.filter(x => x && x.id && !ids.has(x.id))); } }
    const lf = files['levels.json'];
    if (lf) { const all = JSON.parse(lf.truncated ? await (await fetch(lf.raw_url)).text() : lf.content); if (Array.isArray(all)) { const ids = new Set(levels.map(x => x.id)); levels.push(...all.filter(x => x && x.id && !ids.has(x.id))); } }
    const pf = files['payment.json']; /* payment settings only, never the claims (they hold customer emails) */
    if (pf) { const p = JSON.parse(pf.truncated ? await (await fetch(pf.raw_url)).text() : pf.content); if (p && p.methods && p.saved > (PAY.saved || 0)) { PAY.methods = Object.assign(PAY.methods, p.methods); PAY.plans = p.plans || PAY.plans; PAY.saved = p.saved; savePay(); } }
    gist.ready = true; saveTrades(); saveLevels();
    if (!f) return;
    const txt = f.truncated ? await (await fetch(f.raw_url)).text() : f.content, arr = JSON.parse(txt); if (!Array.isArray(arr)) return;
    const have = new Map(marks.map(m => [m.id, m])); let add = 0;
    for (const m of arr) { if (!m || !m.id || !m.sym || (m.side !== 'BUY' && m.side !== 'SELL') || !isFinite(+m.price) || !isFinite(+m.t)) continue; const o = have.get(m.id); if (!o) { marks.push(m); add++; } else if (m.res && !o.res) Object.assign(o, m); }
    marks = marks.filter((m, i, a) => a.findIndex(x => x.sym === m.sym && x.side === m.side && Math.abs(x.t - m.t) < 90e3) === i);
    marks.sort((a, b) => b.at - a.at); gist.restored = add; console.log('marks restored from gist:', add); saveMarks();
  } catch (e) { gist.err = scrub(e.message || String(e)); console.error('gist restore:', gist.err); if (!gist.ready) setTimeout(() => gistRestore().catch(() => {}), 60000); }
}
setTimeout(() => gistRestore().catch(() => {}), 1500);

/* ---- scoring every mark: pips ----
   Fixed rule, same for every signal: entry = the signal candle's close. Risk R = distance from entry to just beyond the key level (never less than ~0.06% of price).
   WIN = price travels 1.5R in favour first (+1.5R in pips). LOSS = price travels 1R against first (-1R in pips). Once price has travelled 0.75R in favour the stop moves to the entry: if price then comes back to the entry the result is BE (breakeven, 0 pips). If stop and target are both inside one candle it counts as a loss.
   Still undecided after 12 hours = EXPIRED, scored at the last close. 1 pip: gold 0.1, BTC 1, NAS100 1 point. */
const PIP = { XAUUSD: 0.1, BTCUSD: 1, NAS100: 1 }, RR_WIN = 1.5, BE_AT = 0.75, RULE_VER = 2, MARK_EXPIRE = 12 * 3600e3;
const pipOf = (sym, d) => d / (PIP[sym] || 1);
function markPx(m) { const sh = m.sym === 'XAUUSD' && !m.adj && !goldTD() && GOLD.off ? GOLD.off : 0; return { price: m.price + sh, level: (m.level || m.price) + sh }; }
function scoreMark(m, cs) {
  const { price, level } = markPx(m), buy = m.side === 'BUY';
  const R = m.risk > 0 ? m.risk : Math.max(Math.abs(price - level) + 0.0003 * price, 0.0006 * price);
  m.risk = +R.toFixed(4);
  let stop = buy ? price - R : price + R; const tp = buy ? price + RR_WIN * R : price - RR_WIN * R, be = buy ? price + BE_AT * R : price - BE_AT * R, from = m.t + barMs(m);
  let last = null, moved = false;
  for (const c of cs) {
    if (c.t < from) continue; last = c;
    const sl = buy ? c.l <= stop : c.h >= stop, th = buy ? c.h >= tp : c.l <= tp;
    if (sl) return moved ? { res: 'be', pips: 0, at: c.t + 60000 } : { res: 'loss', pips: +(-pipOf(m.sym, R)).toFixed(1), at: c.t + 60000 };
    if (th) return { res: 'win', pips: +pipOf(m.sym, RR_WIN * R).toFixed(1), at: c.t + 60000 };
    if (!moved && (buy ? c.h >= be : c.l <= be)) { moved = true; stop = price; }
  }
  if (last && last.t + 60000 - m.t >= MARK_EXPIRE) return { res: 'exp', pips: +pipOf(m.sym, (buy ? last.c - price : price - last.c)).toFixed(1), at: last.t + 60000 };
  return null;
}
/* the scoring rule changed (breakeven added): re-score every saved signal once from its price candles; if the candles are no longer available the old result stays */
let rescored = 0; for (const m of marks) if (m.ver !== RULE_VER) { if (m.res && m.res !== 'na') m.old = { res: m.res, pips: m.pips, rat: m.rat }; delete m.res; delete m.pips; delete m.rat; rescored++; }
if (rescored) console.log('re-scoring', rescored, 'saved signals with the breakeven rule');
async function resolveMarks() {
  const open = marks.filter(m => !m.res); if (!open.length) return; let changed = 0;
  for (const sym of MARK_SYMS) {
    const mine = open.filter(m => m.sym === sym); if (!mine.length || !ACTIVE_MAP[sym]) continue;
    let m1 = null, m5 = null; try { m1 = (await series(sym, '1m')).slice(0, -1); if (hist1m[sym]) m1 = mergeCs(hist1m[sym], m1); } catch (e) { continue; }
    for (const m of mine) {
      let cs = m1;
      if (!m1.length || m.t < m1[0].t) { try { m5 = m5 || (await series(sym, '5m')).slice(0, -1); } catch (e) { continue; } if (!m5.length || m.t < m5[0].t - 300e3) { if (Date.now() - m.t > MARK_EXPIRE * 2) { if (m.old) { m.res = m.old.res; m.pips = m.old.pips; m.rat = m.old.rat; } else { m.res = 'na'; m.pips = 0; m.rat = Date.now(); } m.ver = RULE_VER; changed++; } continue; } cs = m5.map(c => ({ t: c.t + 240000, o: c.o, h: c.h, l: c.l, c: c.c })); }
      const r = scoreMark(m, cs); if (!r) { continue; }
      m.res = r.res; m.pips = r.pips; m.rat = r.at; m.ver = RULE_VER; delete m.old; changed++;
      if (!m.backfill && Date.now() - r.at < 20 * 60000) tgSendLogged('VORTEX RESULT ' + (r.res === 'win' ? '✅ ' : r.res === 'loss' ? '❌ ' : r.res === 'be' ? '➖ BREAKEVEN ' : '⏱ ') + m.side + ' ' + m.sym + (r.res === 'be' ? '' : ' ' + (r.pips > 0 ? '+' : '') + r.pips + ' pips')).catch(() => {});
    }
  }
  if (changed) saveMarks();
}
setInterval(() => resolveMarks().catch(e => console.error('resolve', e.message)), 30000); setTimeout(() => resolveMarks().catch(() => {}), 12000);

/* ---- longer 1m history (for rebuilding the record after a deploy wiped it). MARK_HISTORY_DAYS default 7. ---- */
const HIST_DAYS = Math.min(14, Math.max(1, +process.env.MARK_HISTORY_DAYS || 7)), hist1m = {};
async function histCandles(sym) {
  const to = Date.now(), from = to - HIST_DAYS * 864e5, out = [];
  try {
    if (sym === 'XAUUSD' && PYTH_ON) {
      try {
        for (let a = from; a < to; a += 2 * 864e5) {
          const j = await pythHist('1', Math.floor(a / 1000), Math.floor(Math.min(to, a + 2 * 864e5) / 1000));
          if (j && j.s === 'ok' && Array.isArray(j.t)) j.t.forEach((t, i) => out.push({ t: t * 1000, o: +j.o[i], h: +j.h[i], l: +j.l[i], c: +j.c[i], v: 0 }));
        }
        if (out.length > 200) return clean(out);
      } catch (e) { console.error('history pyth', scrub(e.message || String(e)), '→ using PAXG'); }
      out.length = 0;
    }
    if (ACTIVE_MAP[sym] && ACTIVE_MAP[sym][0] === 'binance') {
      const bs = sym === 'XAUUSD' ? ACTIVE_MAP.XAUUSD[1] : ACTIVE_MAP[sym][1];
      for (let a = from; a < to; a += 1000 * 60000) {
        const j = await getJSON(`${BINANCE}/api/v3/klines?symbol=${encodeURIComponent(bs)}&interval=1m&limit=1000&startTime=${a}&endTime=${Math.min(to, a + 1000 * 60000)}`);
        if (Array.isArray(j)) j.forEach(k => out.push({ t: +k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));
      }
      return sym === 'XAUUSD' ? goldAdj(clean(out)) : clean(out);
    }
  } catch (e) { console.error('history', sym, scrub(e.message || String(e))); }
  return clean(out);
}
const mergeCs = (a, b) => { const m = new Map(); for (const c of a) m.set(c.t, c); for (const c of b) m.set(c.t, c); return [...m.values()].sort((x, y) => x.t - y.t); };

async function scanMarks() {
  if (!SIG_ON) return;
  markScan.last = Date.now();
  for (const sym of MARK_SYMS) {
    if (!ACTIVE_MAP[sym]) continue;
    try {
      const crypto = ACTIVE_MAP[sym][0] === 'binance';
      if (!crypto && !(tdProxy(ACTIVE_MAP[sym][1]) ? usOpenNow() : fxOpenNow())) { markScan.info[sym] = 'market closed'; continue; }
      const m1 = await series(sym, '1m'); if (!m1 || m1.length < 40) { markScan.info[sym] = 'no candles'; continue; }
      /* gold: wait up to 3 minutes after a start for the spot feed / calibration, then go on regardless so the scan can never stall */
      if (sym === 'XAUUSD' && crypto && !(GOLD.pyth && Date.now() - GOLD.pyth < 120000) && TD_KEY && process.env.GOLD_CALIBRATE !== '0' && !process.env.GOLD_OFFSET && !GOLD.t && fxOpenNow() && Date.now() - BOOT_AT < 180000) { markScan.info[sym] = 'waiting for gold calibration'; continue; }
      if (sym === 'XAUUSD' && goldTD() && m1[m1.length - 1].paxg) { markScan.info[sym] = 'real gold feed unavailable: ' + GOLD.err; continue; }
      const bars = SIG_TF === '1m' ? m1 : await series(sym, SIG_TF);
      confirmMarks(sym, bars, SIG_TF); if (SIG_TF !== '1m') confirmMarks(sym, m1, '1m');
      const lastClosed = bars[bars.length - 2];                   // the newest candle that has finished
      if (!crypto && Date.now() - lastClosed.t > SIG_MS + 5 * 60000) { markScan.info[sym] = 'stale feed'; continue; }   // stale feed: never signal on old data
      if (lastSeen[sym] === undefined) {
        lastSeen[sym] = lastClosed.t;
        /* after a restart/redeploy: rebuild the recent marks from the same rule so nothing disappears. Rule is non-repainting, so this equals what fired live. No Telegram for these. */
        try {
          const bs = []; for (const [tf, ms] of [['1H', 3600e3], ['4H', 14400e3], ['1D', 86400e3]]) bs.push({ tf, ms, cs: (await series(sym, tf)).slice(0, -1) });
          const long = mergeCs(await histCandles(sym), m1.slice(0, -1)); hist1m[sym] = long; markScan.info[sym] = 'rebuilt from ' + long.length + ' 1m candles (' + (long.length ? new Date(long[0].t).toISOString().slice(0, 10) : '-') + ' →), feed ' + (sym === 'XAUUSD' && !goldTD() ? (GOLD.pyth ? 'pyth' : 'paxg') : ACTIVE_MAP[sym][0]);
          const sg0 = Engine.signals(to5(long).filter(c => c.t + SIG_MS <= Date.now()), bs, MARK_RULE);
          let add = 0; const newest = marks.reduce((x, m) => (m.sym === sym && m.kind !== 'level' ? Math.max(x, m.t) : x), 0);
          for (const q of sg0) {
            if (q.t <= newest) continue;   // never insert arrows into history that is already recorded; only fill the gap after the last saved one
            if ((sym === 'XAUUSD' && !fxOpenNow(q.t)) || q.t < Date.now() - HIST_DAYS * 864e5 || marks.some(m => m.sym === sym && Math.abs(m.t - q.t) < SIG_MS * 1.5 && m.side === q.side)) continue;
            marks.push({ id: 'B' + q.t.toString(36) + sym.slice(0, 2), sym, side: q.side, price: q.price, t: q.t, at: q.t + SIG_MS, adj: GOLD.t > 0 || goldTD() || sym !== 'XAUUSD', tf: SIG_TF, level: q.level, ktf: q.ktf, touches: q.touches, score: q.score, big: q.score >= 12, backfill: true }); add++;
          }
          if (add) { marks.sort((a, b) => b.at - a.at); saveMarks(); console.log('marks rebuilt', sym, add, 'from', long.length, '1m candles'); resolveMarks().catch(() => {}); }
        } catch (e) { markScan.info[sym] = 'rebuild error: ' + scrub(e.message || String(e)); console.error('marks rebuild', sym, e.message); }
        continue;
      }
      const fresh = bars.slice(0, -1).filter(c => c.t > lastSeen[sym] && Date.now() - c.t < SIG_MS + 4 * 60000);
      lastSeen[sym] = lastClosed.t;
      if (!fresh.length) continue;
      const sets = []; for (const [tf, ms] of [['1H', 3600e3], ['4H', 14400e3], ['1D', 86400e3]]) sets.push({ tf, ms, cs: await series(sym, tf) });
      const closed = bars.slice(0, -1).slice(-480);
      const sg = Engine.signals(closed, sets.map(x => ({ tf: x.tf, ms: x.ms, cs: x.cs.slice(0, -1) })), MARK_RULE);
      for (const q of sg) {
        if (!fresh.some(c => c.t === q.t)) continue;
        if (sym === 'XAUUSD' && !fxOpenNow(q.t)) continue;   // gold is shut at weekends; the backup PAXG feed keeps trading, so never signal on it then
        const side = q.side;
        if (marks.some(m => m.sym === sym && m.kind !== 'level' && (Date.now() - m.at < MARK_GAP || (m.side === side && Math.abs(m.level - q.level) < 0.0005 * q.level && Date.now() - m.at < 4 * 3600e3)))) continue;
        const m = { id: 'M' + Date.now().toString(36) + Math.random().toString(36).slice(2, 4), sym, side, price: q.price, t: q.t, at: Date.now(), adj: GOLD.t > 0 || goldTD() || sym !== 'XAUUSD', tf: SIG_TF, level: q.level, ktf: q.ktf, touches: q.touches, score: q.score, big: q.score >= 12 };
        marks.unshift(m); saveMarks();
        tgSendLogged(markText(m)).catch(() => {});
        console.log('MARK', side, sym, q.price, 'level', q.level, q.ktf);
      }
      /* LEVEL entries (yesterday's high / low), always read from 5-minute candles */
      const b5 = (SIG_TF === '5m' ? bars : await series(sym, '5m')).slice(0, -1).slice(-320);
      for (const q of Engine.levelSignals(b5, sets[0].cs)) {
        if (Date.now() - q.t > 300000 + 4 * 60000 || !fxOpenNow(q.t)) continue;
        if (marks.some(m => m.sym === sym && m.kind === 'level' && m.ktf === q.ktf && Math.abs(m.t - q.t) < 20 * 3600e3)) continue;
        const m = { id: 'L' + Date.now().toString(36) + q.side, sym, kind: 'level', side: q.side, price: q.price, t: q.t, at: Date.now(), adj: GOLD.t > 0 || goldTD(), tf: '5m', level: q.level, ktf: q.ktf, touches: 1, score: 12, big: true, conf: q.t };
        marks.unshift(m); saveMarks();
        tgSendLogged(markText(m)).catch(() => {});
        console.log('LEVEL', q.side, sym, q.price, q.ktf, q.level);
      }
    } catch (e) { markScan.err = scrub(e.message || String(e)); markScan.info[sym] = 'error: ' + markScan.err; console.error('mark scan', sym, markScan.err); }
  }
}
const MARK_MS = Math.max(15, +process.env.MARK_SCAN_SEC || 20) * 1000;
if (SIG_ON) { setInterval(() => scanMarks().catch(() => {}), MARK_MS); setTimeout(() => scanMarks().catch(() => {}), 6000); }

/* http */
const hits = new Map(), admTry = new Map();
const limited = ip => { const n = Date.now(), h = hits.get(ip); if (!h || n > h.r) { hits.set(ip, { n: 1, r: n + 60000 }); return false; } return ++h.n > 400; };
setInterval(() => { const n = Date.now(); for (const [k, v] of hits) if (n > v.r) hits.delete(k); }, 60000).unref();
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-src https://s.tradingview.com https://www.tradingview.com https://www.tradingview-widget.com; frame-ancestors 'none'; base-uri 'none'";
const INDEX = path.join(__dirname, 'public', 'index.html');
/* ---- payments: admin-editable methods + "I've paid" claims. File store (set PAYMENT_FILE to a persistent disk on Render). ---- */
const PAY_FILE = process.env.PAYMENT_FILE || path.join(__dirname, 'data', 'payment.json');
let PAY = { methods: { aba: { on: false, title: 'ABA PayWay', name: '', account: '', note: '', qr: '' }, crypto: { on: false, title: 'Crypto', coin: 'USDT', network: 'TRC20', address: '', note: '', qr: '' }, qr: { on: false, title: 'Scan to pay', note: '', qr: '' } }, plans: { pro: 29 }, claims: [] };
try { const j = JSON.parse(fs.readFileSync(PAY_FILE, 'utf8')); PAY = Object.assign(PAY, j, { methods: Object.assign(PAY.methods, j.methods || {}) }); } catch (e) { /* first run */ }
const savePay = () => { try { fs.mkdirSync(path.dirname(PAY_FILE), { recursive: true }); fs.writeFileSync(PAY_FILE, JSON.stringify(PAY)); } catch (e) { console.warn('could not save payment settings:', e.message); } };
const ADM = new Map(); /* admin session tokens (memory only) */
const admOk = req => { const t = req.headers['x-admin-token']; const e = t && ADM.get(t); if (e && e > Date.now()) return true; return false; };
const readBody = async (req, max) => { let raw = ''; for await (const c of req) { raw += c; if (raw.length > max) throw Object.assign(new Error('payload too large'), { code: 413 }); } return raw; };
const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
const cleanQr = v => { v = String(v || ''); return /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v) && v.length < 1200000 ? v : ''; };
http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'), ip = req.socket.remoteAddress || '?';
    if (u.pathname !== '/healthz') {
      const site = req.headers['sec-fetch-site'];
      if (req.method !== 'GET' && site && site !== 'same-origin' && site !== 'none') return send(res, 403, { error: 'cross-site request blocked' });
      /* public read-only site: pages + market data + signal history are open (SATURN_PUBLIC=0 locks everything); scan, alerts, Telegram and admin stay behind the password */
      const open = PASS && process.env.SATURN_PUBLIC !== '0' && req.method === 'GET' && (!u.pathname.startsWith('/api/') || ['/api/health', '/api/quotes', '/api/candles', '/api/signals', '/api/marks', '/api/payment', '/api/trades', '/api/levels'].includes(u.pathname));
      const payOpen = PASS && process.env.SATURN_PUBLIC !== '0' && (u.pathname === '/api/payment/claim' || u.pathname === '/api/payment' || u.pathname === '/api/payment/claims' || u.pathname === '/api/payment/claims/mark' || u.pathname === '/api/admin/login' || u.pathname === '/api/trades' || u.pathname === '/api/trades/delete' || u.pathname === '/api/levels' || u.pathname === '/api/levels/delete');
      /* member accounts check their own signed token (accounts.js) */
      const accOpen = PASS && process.env.SATURN_PUBLIC !== '0' && (u.pathname === '/api/community' || u.pathname.startsWith('/api/auth/') || u.pathname === '/api/members');
      if (!open && !payOpen && !accOpen && !authed(req)) { if (!PASS) return send(res, 403, { error: 'open this on http://localhost, or set SATURN_PASS' }); res.setHeader('WWW-Authenticate', 'Basic realm="VORTEX"'); return send(res, 401, { error: 'password required' }); }
    }
    if (await accounts.handle(req, res, u, { send, readBody, admOk })) return;
    if (req.method === 'POST' && u.pathname === '/api/admin/login') {
      const AU = process.env.ADMIN_USER, AP = process.env.ADMIN_PASS;
      if (!AU || !AP) return send(res, 503, { error: 'Admin login is not configured on the server (set ADMIN_USER and ADMIN_PASS).' });
      const st = admTry.get(ip) || { n: 0, until: 0 };
      if (Date.now() < st.until) return send(res, 429, { error: 'Too many attempts. Try again in ' + Math.ceil((st.until - Date.now()) / 1000) + 's.' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1024) return send(res, 413, { error: 'payload too large' }); }
      let b = {}; try { b = JSON.parse(raw || '{}'); } catch (e) { /* bad json */ }
      const eq = (x, y) => { const m = Buffer.from(String(x)), n = Buffer.from(String(y)); return m.length === n.length && require('crypto').timingSafeEqual(m, n); };
      const good = eq(String(b.user || '').trim().toLowerCase(), AU.trim().toLowerCase()) & eq(b.pass || '', AP);
      if (!good) { st.n++; if (st.n >= 5) { st.until = Date.now() + 60000; st.n = 0; } admTry.set(ip, st); return send(res, 401, { ok: false, error: 'Invalid username or password.' }); }
      admTry.delete(ip); const tok = require('crypto').randomBytes(24).toString('hex'); ADM.set(tok, Date.now() + 8 * 36e5); return send(res, 200, { ok: true, token: tok });
    }
    if (u.pathname === '/api/trades' && req.method === 'GET') return send(res, 200, { trades, backup: { on: gist.on && !!gist.ready, err: gist.err } });
    if ((u.pathname === '/api/trades' || u.pathname === '/api/trades/delete') && req.method === 'POST') {
      if (!admOk(req)) return send(res, 401, { error: 'admin sign-in required' });
      let b; try { b = JSON.parse(await readBody(req, 2048) || '{}'); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
      const old = b.id && trades.find(x => x.id === b.id);
      if (b.id && !old) return send(res, 404, { error: 'trade not found' });
      if (u.pathname.endsWith('/delete')) { if (!old) return send(res, 400, { error: 'id required' }); trades = trades.filter(x => x !== old); saveTrades(); return send(res, 200, { ok: true }); }
      const c = cleanTrade(b); if (typeof c === 'string') return send(res, 400, { error: c });
      if (old) Object.assign(old, c, { edited: Date.now() }); else trades.push(Object.assign({ id: require('crypto').randomBytes(6).toString('hex'), added: Date.now() }, c));
      saveTrades(); return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/levels' && req.method === 'GET') return send(res, 200, { levels: levels.slice(0, 30), now: Date.now(), backup: { on: gist.on && !!gist.ready, err: gist.err } });
    if ((u.pathname === '/api/levels' || u.pathname === '/api/levels/delete') && req.method === 'POST') {
      if (!admOk(req)) return send(res, 401, { error: 'admin sign-in required' });
      let b; try { b = JSON.parse(await readBody(req, 2048) || '{}'); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
      if (u.pathname.endsWith('/delete')) { const n = levels.length; levels = levels.filter(x => x.id !== b.id); if (levels.length === n) return send(res, 404, { error: 'not found' }); saveLevels(); return send(res, 200, { ok: true }); }
      const prices = [...new Set(String(b.prices || '').split(/[\s,;]+/).filter(Boolean).map(Number))];
      if (!prices.length || prices.length > 12 || prices.some(p => !(p > 100 && p < 100000))) return send(res, 400, { error: 'enter 1 to 12 gold prices, separated by commas or spaces' });
      levels.unshift({ id: require('crypto').randomBytes(6).toString('hex'), at: Date.now(), prices: prices.sort((x, y) => y - x), note: String(b.note || '').slice(0, 160) });
      saveLevels(); return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/payment' && req.method === 'GET') return send(res, 200, { methods: PAY.methods, plans: PAY.plans });
    if (u.pathname === '/api/payment' && req.method === 'POST') {
      if (!admOk(req)) return send(res, 401, { error: 'admin sign-in required' });
      let b; try { b = JSON.parse(await readBody(req, 3.5e6) || '{}'); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
      const m = b.methods || {}, o = PAY.methods;
      o.aba = { on: !!(m.aba && m.aba.on), title: clip(m.aba && m.aba.title || 'ABA PayWay', 40), name: clip(m.aba && m.aba.name, 80), account: clip(m.aba && m.aba.account, 60), note: clip(m.aba && m.aba.note, 300), qr: cleanQr(m.aba && m.aba.qr) };
      o.crypto = { on: !!(m.crypto && m.crypto.on), title: clip(m.crypto && m.crypto.title || 'Crypto', 40), coin: clip(m.crypto && m.crypto.coin, 20), network: clip(m.crypto && m.crypto.network, 30), address: clip(m.crypto && m.crypto.address, 140), note: clip(m.crypto && m.crypto.note, 300), qr: cleanQr(m.crypto && m.crypto.qr) };
      o.qr = { on: !!(m.qr && m.qr.on), title: clip(m.qr && m.qr.title || 'Scan to pay', 40), note: clip(m.qr && m.qr.note, 300), qr: cleanQr(m.qr && m.qr.qr) };
      if (b.plans) PAY.plans = { pro: Math.max(0, Math.min(9999, +b.plans.pro || 0)) };
      PAY.saved = Date.now(); savePay(); gistPush(); return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/payment/claim' && req.method === 'POST') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      let b; try { b = JSON.parse(await readBody(req, 4096) || '{}'); } catch (e) { return send(res, e.code || 400, { error: e.message }); }
      if (!b.email || !/.+@.+/.test(String(b.email))) return send(res, 400, { error: 'email required' });
      PAY.claims.unshift({ id: require('crypto').randomBytes(5).toString('hex'), t: Date.now(), name: clip(b.name, 80), email: clip(b.email, 120), plan: clip(b.plan, 20), method: clip(b.method, 20), ref: clip(b.ref, 120), status: 'pending' });
      PAY.claims = PAY.claims.slice(0, 500); savePay(); return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/payment/claims' && req.method === 'GET') { if (!admOk(req)) return send(res, 401, { error: 'admin sign-in required' }); return send(res, 200, { claims: PAY.claims }); }
    if (u.pathname === '/api/payment/claims/mark' && req.method === 'POST') {
      if (!admOk(req)) return send(res, 401, { error: 'admin sign-in required' });
      let b; try { b = JSON.parse(await readBody(req, 1024) || '{}'); } catch (e) { return send(res, 400, { error: 'bad json' }); }
      const c = PAY.claims.find(x => x.id === b.id); if (!c) return send(res, 404, { error: 'not found' });
      c.status = ['approved', 'rejected', 'pending'].includes(b.status) ? b.status : c.status; savePay(); return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/signals/mark') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1024) return send(res, 413, { error: 'payload too large' }); }
      const b = JSON.parse(raw || '{}'), sg = signals.find(x => x.id === String(b.id));
      if (!sg) return send(res, 404, { error: 'signal not found' });
      sg.taken = b.taken === true ? true : b.taken === false ? false : null;
      saveSignals();
      return send(res, 200, { ok: true, signal: sg });
    }
    if (req.method === 'POST' && u.pathname === '/api/scan') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1024) return send(res, 413, { error: 'payload too large' }); }
      const b = JSON.parse(raw || '{}');
      if (Date.now() - (global.__scanAt || 0) < 3000) return send(res, 429, { error: 'wait a moment before scanning again' });
      global.__scanAt = Date.now();
      const styles = !b.style || b.style === 'all' ? STYLE_KEYS : [String(b.style)];
      if (!styles.every(x => Engine.STYLES[x])) return send(res, 400, { error: 'unknown style' });
      const syms = b.all ? pairOrder() : [String(b.sym || '')];
      if (!syms.every(x => ACTIVE_MAP[x])) return send(res, 400, { error: 'symbol not available' });
      try { await lockScan(); } catch (e) { return send(res, 503, { error: e.message }); }
      const t0 = Date.now(), results = []; let partial = false;
      try {
        const q = await quotes(); await stepOpenSignals(q);
        outer: for (const sym of syms) {
          if (Date.now() - t0 > 45000) { partial = true; break outer; }
          const { rows, best } = await pickForSym(sym, q, styles), open = signals.find(x => x.sym === sym && x.status === 'open');
          for (const r of rows) {
            const row = { sym, style: r.style, label: Engine.STYLES[r.style].label, state: r.state, note: r.note || '' };
            if (r.ev) Object.assign(row, { direction: r.ev.direction, score: r.ev.score, grade: r.ev.grade, entry: r.price, sl: r.ev.sl, tp: r.ev.tp, rr: r.ev.rr, reasons: r.ev.reasons, blockers: r.ev.blockers, lean: r.ev.lean, levels: r.ev.levels, scores: r.ev.scores });
            if (open) { row.state = 'open'; row.id = open.id; row.open = { dir: open.dir, entry: open.entry, sl: open.sl, tp: open.tp }; row.note = 'this pair already has an open signal (one signal per pair)'; }
            else if (r.state === 'signal' && r === best) { const sg = openSignal(r, 'scan'); row.id = sg.id; row.created = true; }
            else if (r.state === 'signal') { row.state = 'none'; row.blockers = ['not opened: the ' + Engine.STYLES[best.style].label + ' setup on this pair is stronger (one signal per pair)']; }
            results.push(row);
          }
        }
        if (results.some(x => x.created)) await flushNotifications();
      } catch (e) { return send(res, 502, { error: scrub(e.message || 'scan failed') }); }
      finally { scanBusy = false; scanInfo.last = Date.now(); }
      return send(res, 200, { results, partial, now: Date.now() });
    }
    if (req.method === 'POST' && u.pathname === '/api/telegram/test') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      if (Date.now() - (global.__tgTest || 0) < 10000) return send(res, 429, { error: 'wait a few seconds' });
      global.__tgTest = Date.now();
      const ok = await tgSendLogged('VORTEX test message: Telegram alerts are working.');
      return send(res, 200, { ok, error: ok ? '' : tgState.err });
    }
    if (req.method === 'POST' && u.pathname === '/api/alerts') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 2048) return send(res, 413, { error: 'payload too large' }); }
      const b = JSON.parse(raw || '{}');
      const sym = String(b.sym || '').toUpperCase(), price = +b.price, dir = b.dir === 'below' ? 'below' : 'above';
      if (!ACTIVE_MAP[sym]) return send(res, 400, { error: 'symbol not available: ' + sym.slice(0, 12) });
      if (!(price > 0)) return send(res, 400, { error: 'bad price' });
      const expires = +b.expires > Date.now() ? +b.expires : 0;
      const a = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), sym, price, dir, created: Date.now(), fails: 0, expires };
      alerts.push(a); saveAlerts();
      return send(res, 200, { ok: true, alert: a });
    }
    if (req.method === 'GET' && u.pathname === '/api/alerts') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      return send(res, 200, { alerts });
    }
    if (req.method === 'DELETE' && u.pathname === '/api/alerts') {
      if (limited(ip)) return send(res, 429, { error: 'rate limit' });
      const id = u.searchParams.get('id');
      const n = alerts.length;
      alerts = alerts.filter(a => a.id !== id);
      if (alerts.length === n) return send(res, 404, { error: 'alert not found' });
      saveAlerts();
      return send(res, 200, { ok: true });
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
    if (u.pathname === '/' || u.pathname === '/index.html') { const h = fs.readFileSync(INDEX); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' }); return res.end(h); }
    if (u.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end('ok'); }
    if (u.pathname === '/engine.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }); return res.end(fs.readFileSync(path.join(__dirname, 'engine.js'))); }
    if (!u.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    if (limited(ip)) return send(res, 429, { error: 'rate limit' });
    if (u.pathname === '/api/health') return send(res, 200, { live: true, providers: { binance: USE_BINANCE, twelvedata: !!TD_KEY && Object.values(ACTIVE_MAP).some(v => v[0] === 'twelve'), oanda: !!OANDA_TOKEN }, symbols: Object.keys(ACTIVE_MAP), rpm: RPM, signalMode: MODE, minScore: MIN_SCORE, styles: STYLE_KEYS });
    if (u.pathname === '/api/quotes') return send(res, 200, { quotes: await quotes(), t: Date.now() });
    if (u.pathname === '/api/marks') {
      const sy = u.searchParams.get('symbol'), lim = Math.min(2000, Math.max(1, parseInt(u.searchParams.get('limit')) || 500));
      return send(res, 200, { marks: marks.filter(m => !sy || m.sym === sy).slice(0, lim).map(m => (m.sym === 'XAUUSD' && !m.adj && !goldTD() && GOLD.off ? Object.assign({}, m, { price: m.price + GOLD.off, level: m.level + GOLD.off }) : m)), gold: { feed: GOLD.pyth && Date.now() - GOLD.pyth < 120000 ? 'pyth' : ACTIVE_MAP.XAUUSD ? ACTIVE_MAP.XAUUSD[0] : null, offset: +GOLD.off.toFixed(2), calibrated: GOLD.t || 0, err: GOLD.err || '' }, on: SIG_ON, t: Date.now(), backup: { on: gist.on, last: gist.last, err: gist.err, restored: gist.restored }, pip: PIP, scan: { on: SIG_ON, everySec: MARK_MS / 1000, syms: MARK_SYMS, last: markScan.last, err: markScan.err, info: markScan.info } });
    }
    if (u.pathname === '/api/signals') {
      const lim = Math.min(20000, Math.max(1, parseInt(u.searchParams.get('limit')) || 5000));
      return send(res, 200, { signals: signals.filter(s => ACTIVE_MAP[s.sym]).slice(0, lim), scan: { on: SIG_ON, last: scanInfo.last, everySec: SCAN_MS / 1000, err: scanInfo.err, telegram: tgOn(), tgOk: tgState.ok, tgErr: tgState.err, minScore: MIN_SCORE, mode: MODE, styles: SCAN_STYLES, pairs: scanInfo.pairs }, now: Date.now() });
    }
    if (u.pathname === '/api/candles') {
      const sym = u.searchParams.get('symbol'), tf = u.searchParams.get('tf') || '1H', limit = Math.min(3000, Math.max(1, parseInt(u.searchParams.get('limit')) || 320));
      if (!ACTIVE_MAP[sym]) return send(res, 404, { error: 'symbol not available: ' + String(sym).slice(0, 12) });
      if (!IV[tf]) return send(res, 400, { error: 'bad timeframe' });
      const all = await series(sym, tf), e = cache.get(sym + '|' + tf);
      return send(res, 200, { symbol: sym, tf, provider: ACTIVE_MAP[sym][0], fetchedAt: e ? e.t : Date.now(), candles: all.slice(-limit) });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 502, { error: scrub(e.message || 'upstream error') }); }
}).listen(PORT, HOST, () => {
  console.log('  Access   :', PASS ? 'password protected' : 'this computer only (set SATURN_PASS to allow other devices / hosting)');
  console.log(`VORTEX live server on http://localhost:${PORT}`);
  console.log('  Binance  :', USE_BINANCE ? 'on (' + BINANCE + ')' : 'off');
  console.log('  OANDA    :', OANDA_TOKEN ? 'on (' + OANDA + ')' : 'off (set OANDA_TOKEN for live gold + Nasdaq)');
  console.log('  TwelveData:', TD_KEY ? `on (${RPM} req/min)` : 'off (set MARKET_DATA_API_KEY for gold/forex/indices)');
  console.log('  Symbols  :', Object.keys(ACTIVE_MAP).join(', ') || 'none');
  console.log('  Signals  :', SIG_ON ? 'scanner on (' + MODE + ' mode, styles ' + SCAN_STYLES.join('/') + ', every ' + SCAN_MS / 1000 + 's, min score ' + MIN_SCORE + ', Telegram ' + (tgOn() ? 'on' : 'off') + ')' : 'off', '|', signals.length, 'stored');
  console.log('  Alerts   :', alerts.filter(a => !a.triggered).length, 'pending,', alerts.length, 'total (15s Telegram watcher)');
});
