'use strict';
/* VORTEX signal engine — Malaysian SNR (MSNR). Pure functions, no dependencies, no moving averages or oscillators.
   Loaded by server.js (24/7 scanner) AND by the browser (window.Engine), so the chart and Telegram always agree.
   Day style: 4H storyline, 1H fresh level, 15m tap + structure shift. ATR is used only to size stops and tolerances. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Engine = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {
  const MIN_SCORE = 70;
  /* modes: strict = highest quality / fewest signals; balanced (default); active = more signals, lower quality */
  const MODES = { strict: 70, balanced: 64, active: 58 };
  /* trading styles: each uses a different timeframe triple (bias / structure / trigger), target multiple and rules */
  const STYLES = {
    scalp: { label: 'Scalping', tfs: { bias: '1H', structure: '15m', trigger: '5m' }, tpR: 1.5, session: true, needTrigger: true, off: 4 },
    day: { label: 'Day trading', tfs: { bias: '4H', structure: '1H', trigger: '15m' }, tpR: 2, session: true, needTrigger: false, off: 0 },
    swing: { label: 'Swing', tfs: { bias: '1D', structure: '4H', trigger: '1H' }, tpR: 2.5, session: false, needTrigger: false, off: -2 }
  };
  const sgn = x => (x > 0 ? 1 : x < 0 ? -1 : 0);

  function atr(cs, n = 14) {
    const tr = cs.map((c, i) => i ? Math.max(c.h - c.l, Math.abs(c.h - cs[i - 1].c), Math.abs(c.l - cs[i - 1].c)) : c.h - c.l), o = [];
    let a = tr.slice(0, n).reduce((x, y) => x + y, 0) / n;
    tr.forEach((v, i) => { if (i < n - 1) o.push(null); else if (i === n - 1) o.push(a); else { a = (a * (n - 1) + v) / n; o.push(a); } });
    return o;
  }
  /* Chart layer only (never used for signals). Levels sit on candle closes (line chart):
     A / V = a peak / valley with 3 closes lower / higher on both sides and a move away of at least 1.5 ATR.
     Gap (OCL) = first close of two large same-colour candles. A close through flips it once (SBR / RBS).
     QM = high, low, higher high, lower low (mirrored for buys): the level is the left shoulder.
     Fresh until a wick touches it. cs must be closed candles. */
  function msnrMap(cs) {
    const K = 3, n = cs.length, L = [], sw = []; let tr = 0;
    const add = (p, i, res, kind) => L.push({ p, i, res, kind, fresh: true, flips: 0 });
    for (let t = 1; t < n; t++) {
      const b = cs[t], a = cs[t - 1], r = Math.max(b.h - b.l, Math.abs(b.h - a.c), Math.abs(b.l - a.c));
      tr += (r - tr) / Math.min(t, 14);
      for (let j = L.length - 1; j >= 0; j--) {
        const l = L[j];
        if (l.res ? b.c > l.p : b.c < l.p) { if (l.flips) { L.splice(j, 1); continue; } l.res = !l.res; l.flips = 1; l.fresh = true; l.kind = l.res ? 'SBR' : 'RBS'; }
        else if (l.fresh && (l.res ? b.h >= l.p : b.l <= l.p)) l.fresh = false;
      }
      if (Math.abs(a.c - a.o) > tr && Math.abs(b.c - b.o) > tr && (a.c > a.o) === (b.c > b.o)) add(a.c, t - 1, a.c < a.o, 'GAP');
      const i = t - K; if (i < K) continue;
      for (const res of [true, false]) {
        const d = res ? 1 : -1, p = cs[i].c; let ok = true, away = 0;
        for (let j = i - K; j <= t && ok; j++) { if (j === i) continue; const x = (p - cs[j].c) * d; if (x < 0 || (x === 0 && j < i)) ok = false; else if (j > i) away = Math.max(away, x); }
        if (!ok || away < 1.5 * tr) continue;
        add(p, i, res, res ? 'A' : 'V');
        const last = sw[sw.length - 1], s = { p, i, res };
        if (last && last.res === res) { if ((p - last.p) * d > 0) sw[sw.length - 1] = s; else continue; } else sw.push(s);
      }
      if (sw.length >= 4) {
        const [h1, l1, h2, l2] = sw.slice(-4), d = h1.res ? 1 : -1;
        if (!l2.done && (h2.p - h1.p) * d > 0 && (l1.p - l2.p) * d > 0) {
          l2.done = true;
          if (!cs.slice(l2.i, t + 1).some(c => (h1.res ? c.h >= h1.p : c.l <= h1.p))) {
            const j = L.findIndex(l => l.i === h1.i); if (j >= 0) L.splice(j, 1);
            L.push({ p: h1.p, i: h1.i, res: h1.res, kind: 'QM', fresh: true, flips: 1 });
          }
        }
      }
    }
    return L.map(l => ({ p: l.p, i: l.i, res: l.res, fresh: l.fresh, kind: l.kind }));
  }

  /* ===== MSNR (Malaysian SNR) — pure price action, no moving averages or oscillators =====
     1. Levels come from the line chart: a close that joins the next candle's open at a turning point.
        A shape (bullish close -> bearish open, at a peak) = resistance. V shape (bearish close -> bullish open, at a valley) = support.
     2. A level is FRESH until a wick touches it. A body close through it flips it (RBS / SBR) and makes it fresh again.
     3. Storyline = direction of the last body break of a higher-timeframe A or V level.
     4. Entry = first touch of a fresh level in the storyline's direction, in a kill zone, then a closed trigger candle
        that shifts structure (closes beyond the previous candle). Stop goes beyond the wick, target is 1.5R. */
  const TFMS = { '1m': 6e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1H': 36e5, '4H': 144e5, '1D': 864e5 };
  const P = Object.assign({ k: 3, rr: 1.5, conf: 'mss', kz: 1, story: 1, htf: 0, depart: 1.5, look: 2, buf: 0.5, minRisk: 1.2, maxRisk: 2.5, room: 2 }, (typeof process !== 'undefined' && process.env && process.env.MSNR_P) ? JSON.parse(process.env.MSNR_P) : {});
  function avgRange(cs, n = 14) { const w = cs.slice(-n); return w.length ? w.reduce((s, c) => s + c.h - c.l, 0) / w.length : 0; }
  function closeSwings(cs, k = P.k) {
    const out = [];
    for (let i = k; i < cs.length - k; i++) {
      let hi = true, lo = true; const c = cs[i].c;
      for (let j = 1; j <= k && (hi || lo); j++) {
        if (cs[i - j].c >= c || cs[i + j].c > c) hi = false;
        if (cs[i - j].c <= c || cs[i + j].c < c) lo = false;
      }
      if (hi) out.push({ p: c, i, type: 'A', kind: 'A-level' }); else if (lo) out.push({ p: c, i, type: 'V', kind: 'V-level' });
    }
    return out;
  }
  function msLevels(cs, a) {
    const n = cs.length, out = [];
    for (const L of closeSwings(cs)) {
      let type = L.type, touched = false, flipped = false, far = false, since = L.i;
      for (let j = L.i + 1; j < n; j++) {
        const c = cs[j];
        if (type === 'A') {
          if (c.c > L.p + 0.1 * a) { type = 'V'; touched = false; flipped = true; far = false; since = j; }
          else if (!far) { if (L.p - c.l >= P.depart * a) far = true; }   // price must leave the level before a revisit counts
          else if (c.h >= L.p) touched = true;
        } else {
          if (c.c < L.p - 0.1 * a) { type = 'A'; touched = false; flipped = true; far = false; since = j; }
          else if (!far) { if (c.h - L.p >= P.depart * a) far = true; }
          else if (c.l <= L.p) touched = true;
        }
      }
      out.push({ p: L.p, i: L.i, since, type, fresh: !touched, ready: far, kind: flipped ? (type === 'V' ? 'RBS flip' : 'SBR flip') : L.kind });
    }
    out.sort((x, y) => x.p - y.p);
    const m = [];
    for (const x of out) {
      const l = m[m.length - 1];
      if (l && l.type === x.type && x.p - l.p < 0.25 * a) { if ((x.fresh && !l.fresh) || (x.fresh === l.fresh && x.i > l.i)) m[m.length - 1] = x; } else m.push(x);
    }
    return m;
  }
  function storyline(cs) {
    const sw = closeSwings(cs, 2); let dir = 0, at = -1;
    for (const L of sw) for (let j = L.i + 3; j < cs.length; j++) {
      if (L.type === 'A' ? cs[j].c > L.p : cs[j].c < L.p) { if (j > at) { at = j; dir = L.type === 'A' ? 1 : -1; } break; }
    }
    return { dir, strong: dir !== 0 };
  }
  function sessionOk(sym, h) {
    if (/BTC/.test(sym)) return true;
    if (/NAS|NDX|QQQ/.test(sym)) return h >= 13 && h < 20;
    return (h >= 7 && h < 11) || (h >= 12 && h < 17);
  }
  const nf = v => (Math.abs(v) >= 100 ? v.toFixed(2) : v.toFixed(4));
  function msDir(d, x) {
    const { a, ta, price: p, tr, cfg } = x, n = tr.length, name = d > 0 ? 'support' : 'resistance';
    const sOk = !P.story || x.story.dir === d;
    const sTxt = cfg.tfs.bias + ' storyline ' + (x.story.dir > 0 ? 'bullish' : x.story.dir < 0 ? 'bearish' : 'unclear');
    const base = sOk ? 30 : 0;
    const want = d > 0 ? 'V' : 'A';
    const cand = x.levels.filter(L => L.type === want && L.ready && Math.abs(p - L.p) <= 2 * a);
    let best = null;
    for (const L of cand) {
      const why = [], block = []; let sc = base;
      if (sOk) why.push(sTxt); else block.push(sTxt + ', this would be against it');
      const from = Math.max(0, n - P.look), recent = tr.slice(from);
      const hit = k => (d > 0 ? k.l <= L.p : k.h >= L.p);
      const earlier = tr.slice(Math.max(0, x.sinceIdx), from).some(hit);
      if (!L.fresh || earlier) block.push(name + ' ' + nf(L.p) + ' was already tapped (unfresh)');
      else { sc += 25; why.push('fresh ' + cfg.tfs.structure + ' ' + L.kind + ' at ' + nf(L.p)); }
      if (L.htf) { sc += 10; why.push(cfg.tfs.bias + ' level lines up with it'); } else if (P.htf) block.push('no ' + cfg.tfs.bias + ' level behind ' + nf(L.p));
      const touched = recent.some(hit);
      if (!touched) block.push('waiting for price to tap ' + nf(L.p));
      const k = tr[n - 1], q = tr[n - 2];
      const kr = k.h - k.l, kw = d > 0 ? Math.min(k.o, k.c) - k.l : k.h - Math.max(k.o, k.c);
      const pinOk = kr > 0 && kw >= 0.45 * kr && (d > 0 ? k.l <= L.p && k.c >= k.l + 0.55 * kr : k.h >= L.p && k.c <= k.h - 0.55 * kr);
      let ok = d > 0 ? k.c > L.p : k.c < L.p;
      if (P.conf === 'reject') ok = ok && (d > 0 ? k.c > k.o || pinOk : k.c < k.o || pinOk);
      if (P.conf === 'engulf') ok = ok && (d > 0 ? k.c > k.o && k.c > Math.max(q.o, q.c) : k.c < k.o && k.c < Math.min(q.o, q.c));
      if (P.conf === 'mss') ok = ok && ((d > 0 ? k.c > q.h : k.c < q.l) || pinOk);
      if (touched && ok) { sc += 25; why.push(cfg.tfs.trigger + ' tap + ' + (pinOk && !(d > 0 ? k.c > q.h : k.c < q.l) ? 'sweep rejection wick at level' : 'structure shift: closed ' + (d > 0 ? 'above the previous high' : 'below the previous low'))); }
      else if (touched) block.push('tapped ' + nf(L.p) + ', waiting for a ' + cfg.tfs.trigger + ' structure shift');
      if (!P.kz || !cfg.session || x.session) { sc += 10; if (cfg.session) why.push('inside kill zone'); } else block.push('outside kill zone');
      const ext = d > 0 ? Math.min(L.p, ...recent.map(c => c.l)) : Math.max(L.p, ...recent.map(c => c.h));
      let sl = ext - d * P.buf * a, risk = (p - sl) * d;
      if (risk < P.minRisk * a) { risk = P.minRisk * a; sl = p - d * risk; }
      if (risk > P.maxRisk * a) block.push('price already ran from the level, stop would be too wide');
      let rr = cfg.tpR * P.rr / 2;
      const opp = x.levels.filter(M => M.type !== want && M.fresh && M.htf && (M.p - p) * d > 0).sort((u, v) => (u.p - v.p) * d)[0];
      if (opp) { const room = (opp.p - p) * d / risk; if (room < P.room) block.push('fresh ' + cfg.tfs.bias + ' ' + (d > 0 ? 'resistance' : 'support') + ' at ' + nf(opp.p) + ' is in the way'); }
      const cur = { score: Math.min(100, sc), why, block, lv: { sl, tp: p + d * rr * risk, rr }, level: L.p };
      if (!best || cur.block.length < best.block.length || (cur.block.length === best.block.length && cur.score > best.score)) best = cur;
    }
    if (best) return best;
    return { score: Math.round(base / 2), why: sOk ? [sTxt] : [], block: (sOk ? [] : [sTxt]).concat('no ' + name + ' level near price'), lv: { sl: p - d * a, tp: p + d * cfg.tpR * a, rr: cfg.tpR } };
  }
  /* ===== Liquidity Compass DOL (draw on liquidity): port of the LiquidityCompass Pine indicator =====
     Levels: PDH/PDL, NDOG/NWOG gaps, Asia/London session highs and lows, higher-TF fair value gaps, equal highs/lows.
     Levels are removed once price trades through them. Each remaining level is scored (depth, timeframe bias, flow,
     proximity, clear path, confluence) and given a probability of touch (Brownian motion with drift); the best one is the target. */
  const DOL_TF = { scalp: ['15m', '1H', '4H'], day: ['1H', '4H', '1D'], swing: ['4H', '1D', '1D'] };
  const DOL_H = { scalp: 48, day: 96, swing: 192 };
  function ncdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }
  function potOf(p, c, mu, sig, T) {
    if (!(sig > 0)) return 0;
    const d = Math.abs(Math.log(p / c)), m = p > c ? mu : -mu, sd = sig * Math.sqrt(T), a = (m * T - d) / sd, b = (-m * T - d) / sd, ex = Math.min(2 * m * d / (sig * sig), 30);
    return Math.max(0, Math.min(1, ncdf(a) + Math.exp(ex) * ncdf(b)));
  }
  let nyFmt = null;
  const nyHour = t => { try { nyFmt = nyFmt || new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }); return +nyFmt.format(t) % 24; } catch (e) { return (new Date(t).getUTCHours() + 19) % 24; } };
  function dol(o) {
    const style = DOL_TF[o.style] ? o.style : 'day', tfs = DOL_TF[style], C = o.candles || {}, base = C[tfs[0]];
    if (!base || base.length < 120) return null;
    const cs = base.slice(0, -1), n = cs.length, a = atr(cs).pop(); if (!(a > 0)) return null;
    const price = +o.price > 0 ? +o.price : cs[n - 1].c, lv = [];
    const idxAt = t => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (cs[m].t >= t) hi = m; else lo = m + 1; } return lo; };
    const push = (p, lo, hi, type, w, t) => { if (p > 0) lv.push({ p, lo, hi, type, w, t, b: idxAt(t) }); };
    const D = C['1D'] && C['1D'].length > 5 ? C['1D'].slice(0, -1).concat(C['1D'].slice(-1)) : null;
    if (D) for (let k = 1; k < D.length; k++) {
      push(D[k - 1].h, D[k - 1].h, D[k - 1].h, 'PDH', 22, D[k].t); push(D[k - 1].l, D[k - 1].l, D[k - 1].l, 'PDL', 22, D[k].t);
      const g = Math.abs(D[k].o - D[k - 1].c);
      if (g > 0.1 * a) { const lo = Math.min(D[k].o, D[k - 1].c), hi = Math.max(D[k].o, D[k - 1].c), wk = D[k].t - D[k - 1].t > 1.5 * 864e5; push((lo + hi) / 2, lo, hi, wk ? 'NWOG' : 'NDOG', wk ? 14 : 10, D[k].t); }
    }
    if ((TFMS[tfs[0]] || 36e5) <= 144e5) {   // sessions (New York time): Asia 20-24, London 02-05
      let aH = null, aL = null, lH = null, lL = null, inA = false, inL = false;
      for (let i = 0; i < n; i++) {
        const h = nyHour(cs[i].t), A = h >= 20, L = h >= 2 && h < 5, x = cs[i];
        if (A) { aH = inA ? Math.max(aH, x.h) : x.h; aL = inA ? Math.min(aL, x.l) : x.l; } else if (inA && aH !== null) { push(aH, aH, aH, 'ASIA H', 16, x.t); push(aL, aL, aL, 'ASIA L', 16, x.t); aH = aL = null; }
        if (L) { lH = inL ? Math.max(lH, x.h) : x.h; lL = inL ? Math.min(lL, x.l) : x.l; } else if (inL && lH !== null) { push(lH, lH, lH, 'LON H', 16, x.t); push(lL, lL, lL, 'LON L', 16, x.t); lH = lL = null; }
        inA = A; inL = L;
      }
    }
    const W = [8, 11, 14], lab = tfs.map(t => t);
    tfs.forEach((tf, q) => {
      const H = C[tf]; if (!H || H.length < 20 || (q === 2 && tfs[2] === tfs[1])) return; const hs = H.slice(0, -1), ha = atr(hs), ms = TFMS[tf] || 36e5;
      for (let j = 2; j < hs.length; j++) {
        const at = ha[j]; if (!(at > 0)) continue;
        if (hs[j].l > hs[j - 2].h && hs[j].l - hs[j - 2].h > 0.3 * at) push((hs[j - 2].h + hs[j].l) / 2, hs[j - 2].h, hs[j].l, 'FVG ' + lab[q], W[q], hs[j].t + ms);
        if (hs[j].h < hs[j - 2].l && hs[j - 2].l - hs[j].h > 0.3 * at) push((hs[j].h + hs[j - 2].l) / 2, hs[j].h, hs[j - 2].l, 'FVG ' + lab[q], W[q], hs[j].t + ms);
      }
    });
    const L5 = 5, hiP = [], loP = [];
    for (let i = L5; i < n - L5; i++) {
      let ph = true, pl = true;
      for (let k = i - L5; k <= i + L5; k++) { if (k === i) continue; if (cs[k].h >= cs[i].h) ph = false; if (cs[k].l <= cs[i].l) pl = false; }
      const conf = i + L5;
      for (const arr of [hiP, loP]) for (let u = arr.length - 1; u >= 0; u--) { const v = arr[u]; const brk = arr === hiP ? cs[conf].h > v.p && conf > v.i + L5 : cs[conf].l < v.p && conf > v.i + L5; if (brk) arr.splice(u, 1); }
      if (ph) { for (const v of hiP) if (Math.abs(cs[i].h - v.p) <= 0.1 * a) { const p = Math.max(cs[i].h, v.p); push(p, p, p, 'EQH', 18, cs[i].t); } hiP.push({ p: cs[i].h, i }); if (hiP.length > 8) hiP.shift(); }
      if (pl) { for (const v of loP) if (Math.abs(cs[i].l - v.p) <= 0.1 * a) { const p = Math.min(cs[i].l, v.p); push(p, p, p, 'EQL', 18, cs[i].t); } loP.push({ p: cs[i].l, i }); if (loP.length > 8) loP.shift(); }
    }
    lv.sort((x, y) => x.t - y.t);
    let keep = [];
    for (const L of lv) {
      if (keep.some(K => K.type === L.type && Math.abs(K.p - L.p) <= 0.05 * a)) continue;
      let hit = false; for (let i = L.b + 1; i < n && !hit; i++) if (cs[i].l <= L.p && cs[i].h >= L.p) hit = true;
      if (!hit) keep.push(L);
    }
    keep = keep.slice(-80);
    const bias = tfs.reduce((s, tf) => { const H = C[tf]; if (!H || H.length < 60) return s; const hs = H.slice(0, -1), sd = storyline(hs.slice(-200)).dir; return s + sd; }, 0);
    const lr = []; for (let i = 1; i < n; i++) lr.push(Math.log(cs[i].c / cs[i - 1].c));
    const mean = x => x.reduce((s, v) => s + v, 0) / x.length, l100 = lr.slice(-100), m100 = mean(l100), sig = Math.sqrt(mean(l100.map(v => (v - m100) ** 2))), mu = mean(lr.slice(-30)) * 0.5;
    const flow = Math.max(-1, Math.min(1, ((price - cs[Math.max(0, n - 11)].c) / a) / 3)), T = DOL_H[style], maxD = 30, minPot = 30, minConv = 35, prev = o.prev;
    const sc = keep.map((L, i) => {
      const dist = Math.abs(L.p - price) / a, up = L.p > price, isCur = prev && prev.type === L.type && Math.abs(prev.p - L.p) <= 0.05 * a;
      if (dist > maxD || dist < (isCur ? 0 : 0.3)) return null;
      let nb = 0, cf = 0;
      keep.forEach((Q, j) => { if (j === i) return; if ((up && Q.p > price && Q.p < L.p - 0.4 * a) || (!up && Q.p < price && Q.p > L.p + 0.4 * a)) nb++; if (Math.abs(Q.p - L.p) <= 0.4 * a) cf++; });
      const raw = L.w + 20 * (up ? bias : -bias) / 3 + 15 * (up ? flow : -flow) + 20 * Math.exp(-dist / 10) + (20 - Math.min(20, 4 * nb)) + Math.min(15, 5 * cf);
      const conv = Math.max(0, Math.min(100, raw / 115 * 100)), pt = potOf(L.p, price, mu, sig, T) * 100;
      return { p: L.p, lo: L.lo, hi: L.hi, type: L.type, up, dist, conv, pot: pt, isCur, ok: pt >= minPot && conv >= minConv, okL: pt >= minPot * 0.7 && conv >= minConv * 0.7, rank: conv * 0.6 + pt * 0.4 };
    }).filter(Boolean);
    let best = sc.filter(x => x.ok).sort((x, y) => y.rank - x.rank)[0] || null;
    const cur = sc.find(x => x.isCur && x.okL);
    if (cur && (!best || best.rank < cur.rank * 1.15 + 3)) best = cur;
    const ladder = sc.filter(x => x.ok && x !== best && Math.abs(x.p - (best ? best.p : 0)) > 0.4 * a).sort((x, y) => y.rank - x.rank).slice(0, 3);
    const nm = x => /^(FVG|NDOG|NWOG)/.test(x.type) ? x.type : x.up ? 'BSL' : 'SSL';
    const pack = x => x && { p: x.p, lo: x.lo, hi: x.hi, type: x.type, up: x.up, name: nm(x), pot: +x.pot.toFixed(1), conv: Math.round(x.conv), dist: +x.dist.toFixed(2) };
    return { style, horizon: T, bias, atr: a, target: pack(best), ladder: ladder.map(pack), levels: keep.map(k => ({ p: k.p, lo: k.lo, hi: k.hi, type: k.type })) };
  }
  function evaluate(o) {
    const none = (blockers, extra) => Object.assign({ direction: 'No Setup', score: 0, grade: '', reasons: [], blockers, lean: 'neutral', scores: { long: 0, short: 0 }, pending: true }, extra || {});
    const c = o.candles || {}, cut = cs => (cs && cs.length > 1 ? cs.slice(0, -1) : cs);
    const style = STYLES[o.style] ? o.style : 'day', cfg = STYLES[style];
    const tr = cut(c[cfg.tfs.trigger]), st = cut(c[cfg.tfs.structure]), bi = cut(c[cfg.tfs.bias]);
    if (!tr || !st || !bi || tr.length < 30 || st.length < 50 || bi.length < 50) return none(['Loading candles…']);
    const price = +o.price; if (!(price > 0)) return none(['No live price']);
    const aS = atr(st).pop(), aB = atr(bi).pop(); if (!(aS > 0) || !(aB > 0)) return none(['Not enough history for ATR']);
    const mode = MODES[o.mode] ? o.mode : 'balanced';
    const lS = msLevels(st.slice(-200), aS), lB = msLevels(bi.slice(-200), aB);
    const levels = lS.map(L => Object.assign({}, L, { htf: lB.some(B => B.fresh && B.type === L.type && Math.abs(B.p - L.p) < 0.3 * aS) }));
    for (const B of lB) if (!levels.some(L => Math.abs(L.p - B.p) < 0.25 * aS)) levels.push(Object.assign({}, B, { htf: true }));
    const stEnd = st[st.length - 1].t + (TFMS[cfg.tfs.structure] || 36e5), sinceIdx = tr.findIndex(k => k.t >= stEnd);
    const hour = new Date(o.now || Date.now()).getUTCHours();
    const x = { cfg, price, a: aS, ta: atr(tr).pop(), tr, levels, story: storyline(bi), sinceIdx: sinceIdx < 0 ? tr.length : sinceIdx, style, session: sessionOk(String(o.sym || ''), hour) };
    const L = msDir(1, x), S = msDir(-1, x);
    const min = o.minScore ? o.minScore + cfg.off : MODES[mode] + cfg.off;
    const okL = L.block.length === 0 && L.score >= min, okS = S.block.length === 0 && S.score >= min;
    const pick = okL && okS ? (L.score >= S.score ? 1 : -1) : okL ? 1 : okS ? -1 : (L.score >= S.score ? 1 : -1), r = pick > 0 ? L : S, ok = pick > 0 ? okL : okS;
    const blockers = r.block.slice(); if (!ok && r.score < min && !blockers.length) blockers.push('score ' + r.score + '/100, needs ' + min);
    const out = {
      direction: ok ? (pick > 0 ? 'Long' : 'Short') : 'No Setup', score: r.score, grade: ok ? (r.score >= 82 ? 'A' : r.score >= 72 ? 'B' : 'C') : '',
      entry: price, atr: aS, tf: cfg.tfs.structure, reasons: r.why, blockers: ok ? [] : blockers,
      lean: x.story.dir > 0 ? 'bullish' : x.story.dir < 0 ? 'bearish' : 'neutral', counter: false, mode, style, tfs: cfg.tfs, minNeeded: min,
      scores: { long: L.score, short: S.score }, levels: { Long: L.lv, Short: S.lv }, bar: tr[tr.length - 1].t,
      model: 'MSNR', zones: levels.filter(q => q.fresh).map(q => ({ p: q.p, type: q.type, kind: q.kind, htf: !!q.htf }))
    };
    if (ok) { out.sl = r.lv.sl; out.tp = r.lv.tp; out.rr = r.lv.rr; }
    return out;
  }


  /* ===== Daily plan: bias, entry zone, stop, target, liquidity pools (stop clusters) and big reversal zones =====
     Everything here is a level where price is likely to REACT, not a prediction. */
  const POOLS = /^(PDH|PDL|PWH|PWL|EQH|EQL|ASIA [HL]|LON [HL])$/;
  /* key levels: prices where price has turned hard before, more than once. Flipped levels (SBR / RBS) stay active once. */
  function keyLevels(cs, a, tf) {
    const n = cs.length, k = 2, pv = [];
    if (n < 30 || !(a > 0)) return [];
    for (let i = k; i < n - k; i++) {
      let hi = true, lo = true;
      for (let j = 1; j <= k; j++) { if (cs[i].h <= cs[i - j].h || cs[i].h <= cs[i + j].h) hi = false; if (cs[i].l >= cs[i - j].l || cs[i].l >= cs[i + j].l) lo = false; }
      if (hi) { let m = cs[i].h; for (let j = i + 1; j <= Math.min(n - 1, i + 10); j++) m = Math.min(m, cs[j].l); const r = (cs[i].h - m) / a; if (r >= 1.35) pv.push({ type: 'A', p: cs[i].h, r, i }); }
      if (lo) { let m = cs[i].l; for (let j = i + 1; j <= Math.min(n - 1, i + 10); j++) m = Math.max(m, cs[j].h); const r = (m - cs[i].l) / a; if (r >= 1.35) pv.push({ type: 'V', p: cs[i].l, r, i }); }
    }
    const out = [], tw = tf === '1D' ? 3 : tf === '4H' ? 2 : 0;
    for (const baseType of ['A', 'V']) {
      const L = pv.filter(x => x.type === baseType).sort((x, y) => x.p - y.p); let g = [];
      const flush = () => {
        if (!g.length) return;
        const p = g.reduce((t, x) => t + x.p, 0) / g.length, last = Math.max(...g.map(x => x.i));
        let type = baseType, flips = 0, broken = false;
        for (let j = last + 1; j < n; j++) {
          const brk = type === 'A' ? cs[j].c > p + 0.2 * a : cs[j].c < p - 0.2 * a;
          if (brk) {
            if (flips === 0) { type = type === 'A' ? 'V' : 'A'; flips = 1; }
            else { broken = true; break; }
          }
        }
        if (!broken) {
          const react = g.reduce((t, x) => t + Math.min(x.r, 5), 0), age = (n - 1 - last) / n;
          const kind = flips ? (type === 'V' ? 'RBS flip' : 'SBR flip') : 'key level';
          out.push({ p, type, tf, touches: g.length, react: +(react / g.length).toFixed(1), score: +(react + 1.5 * (g.length - 1) + tw + (flips ? 0.8 : 0) - 1.0 * age).toFixed(1), fresh: true, ready: true, kind });
        }
        g = [];
      };
      for (const x of L) { if (g.length && x.p - g[g.length - 1].p > 0.35 * a) flush(); g.push(x); }
      flush();
    }
    return out;
  }
  /* signals(): the long/short arrows. Evaluated bar by bar with ONLY what was known when that bar closed, so a signal never changes, moves or appears later.
     cs = chart candles (oldest first); sets = [{tf, ms, cs}] higher-timeframe candles used for key levels. Fires right on rejection wicks & sweep reversals at local extremes. */
  function signals(cs, sets, o) {
    o = o || {}; const n = cs.length, out = [];
    if (n < 30 || !sets || !sets.length) return out;
    let step = 0; { const d = []; for (let i = Math.max(1, n - 30); i < n; i++) d.push(cs[i].t - cs[i - 1].t); d.sort((a, b) => a - b); step = d[d.length >> 1] || 3600000; }
    const A = atr(cs, 14), S = sets.map(x => ({ tf: x.tf, cs: x.cs, ms: x.ms, at: atr(x.cs, 14), e: 0 }));
    const minScore = o.minScore || 4, gap = o.gap || 6, from = Math.max(20, o.from || 20);
    const strictTrend = o.trend === true || o.trend === 'strict';
    let key = '', lv = [], aRef = 0, last = -99; const lastLv = [], TD = [];
    const isLocalExt = (idx, buy, look) => {
      const a0 = A[idx] || 0, c0 = cs[idx];
      for (let j = Math.max(0, idx - look); j < idx; j++) {
        if (buy ? cs[j].l < c0.l - 0.15 * a0 : cs[j].h > c0.h + 0.15 * a0) return false;
      }
      return true;
    };
    for (let i = 0; i < n; i++) {
      const close = cs[i].t + step; let k = '';
      for (const x of S) { while (x.e < x.cs.length && x.cs[x.e].t + x.ms <= close) x.e++; k += x.e + '|'; }
      if (i < from) continue;
      if (k !== key) {
        key = k; aRef = 0;
        lv = S.flatMap(x => { if (x.e < 40) return []; const a = x.at[x.e - 1]; if (!(a > 0)) return []; if (!aRef) aRef = a; return keyLevels(x.cs.slice(Math.max(0, x.e - 300), x.e), a, x.tf); }).filter(L => L.score >= minScore);
      }
      /* shorter 1H trend context (~48h) for scoring & optional strict filter; default allows high-precision turning points on both sides */
      let tdir = 0; { const x = S[0]; if (x && x.e > 50) tdir = Math.sign(x.cs[x.e - 1].c - x.cs[x.e - 49].c); } TD[i] = tdir;
      const a = A[i]; if (!(a > 0) || !lv.length) continue;
      const c = cs[i], pv = cs[i - 1], r = c.h - c.l; if (!(r >= 0.45 * a)) continue;
      if (i - last < gap) continue;
      const tol = Math.max(0.12 * a, 0.025 * (aRef || a));
      const deep = Math.min(Math.max(1.8 * a, 0.14 * (aRef || a)), 3.2 * a);
      let best = null;
      for (const L of lv) {
        const buy = L.type === 'V';
        if (strictTrend && tdir && (buy ? tdir < 0 : tdir > 0)) continue;
        const side = buy ? 'BUY' : 'SELL';
        if (lastLv.some(q => q.side === side && Math.abs(q.p - L.p) < 0.25 * (aRef || a) && i - q.i < (o.relevel || 40))) continue;
        const touched = buy ? c.l <= L.p + tol && c.l >= L.p - deep : c.h >= L.p - tol && c.h <= L.p + deep;
        const wick = buy ? Math.min(c.o, c.c) - c.l : c.h - Math.max(c.o, c.c);
        const closePos = buy ? (c.c - c.l) / r : (c.h - c.c) / r;
        const backLevel = buy ? c.c > L.p : c.c < L.p;
        /* Trigger A1: exact rejection pin-bar / wick right at the level on a local extreme */
        const pinHit = touched && backLevel && wick >= 0.42 * r && closePos >= 0.55 && isLocalExt(i, buy, 3);
        /* Trigger A2: 2-bar sweep-and-reclaim (previous bar swept the level, this bar snaps cleanly back past it) */
        const prevTouched = pv && (buy ? pv.l <= L.p + tol && pv.l >= L.p - deep : pv.h >= L.p - tol && pv.h <= L.p + deep);
        const reclaimBody = buy ? c.c > c.o && c.c > L.p && c.c > pv.c && (c.c - c.o) >= 0.42 * r : c.c < c.o && c.c < L.p && c.c < pv.c && (c.o - c.c) >= 0.42 * r;
        const twoBar = !pinHit && prevTouched && reclaimBody && isLocalExt(i - 1, buy, 3) && (buy ? pv.l <= c.l : pv.h >= c.h);
        if (!pinHit && !twoBar) continue;
        const aligned = !tdir || (buy ? tdir > 0 : tdir < 0);
        const rank = L.score + (aligned ? 1.5 : 0) + (pinHit ? 1 : 0) + (L.tf !== '1H' ? 1.5 : 0);
        if (!best || rank > best.rank) {
          best = { rank, sig: { i, t: c.t, side, price: c.c, level: L.p, ktf: L.tf, touches: L.touches, score: L.score, big: L.score >= 8 || L.tf !== '1H' || (aligned && pinHit && L.score >= 6) } };
        }
      }
      if (best) { out.push(best.sig); lastLv.push({ side: best.sig.side, p: best.sig.level, i }); last = i; }
    }
    /* second trigger: a candle that sweeps a recent swing high/low with a sharp rejection wick and closes back inside */
    try {
      for (const w of sweeps(cs, { k: 2, look: 90 })) {
        const i = w.i; if (i < from) continue; const c = cs[i], r = c.h - c.l, a = A[i];
        if (!(a > 0) || r < 0.75 * a || i - w.from < 6) continue;
        const bsl = w.side === 'BSL', buy = !bsl, wk = bsl ? c.h - Math.max(c.o, c.c) : Math.min(c.o, c.c) - c.l;
        const closePos = bsl ? (c.h - c.c) / r : (c.c - c.l) / r;
        const bodyOk = bsl ? c.c < c.o : c.c > c.o;
        if (!((wk >= 0.5 * r && closePos >= 0.6) || (bodyOk && wk >= 0.42 * r))) continue;
        if (!isLocalExt(i, buy, 4)) continue;
        if (strictTrend && TD[i] && (bsl ? TD[i] > 0 : TD[i] < 0)) continue;
        out.push({ i, t: c.t, side: bsl ? 'SELL' : 'BUY', price: c.c, level: w.p, ktf: 'sweep', touches: 1, score: 5, big: r >= 1.6 * a });
      }
    } catch (e) { /* keep level signals */ }
    out.sort((x, y) => x.i - y.i || (x.ktf === 'sweep') - (y.ktf === 'sweep') || y.score - x.score);
    const keep = []; let lk = -1e9;
    for (const q of out) { if (q.i - lk >= gap) { keep.push(q); lk = q.i; } }
    return keep;
  }
  function plan(o) {
    const C = o.candles || {}, price = +o.price, D1 = C['1D'], H1 = C['1H'], H4 = C['4H'];
    if (!(price > 0) || !D1 || D1.length < 8 || !H1 || H1.length < 120 || !H4 || H4.length < 60) return { ready: false };
    const ev = o.noTrade ? { direction: 'No Setup' } : evaluate(Object.assign({}, o, { style: 'day' })), dl = dol(Object.assign({}, o, { style: 'day' }));
    const a1 = atr(H1.slice(0, -1)).pop(), a4 = atr(H4.slice(0, -1)).pop();
    if (!(a1 > 0) || !(a4 > 0)) return { ready: false };
    const pools = (dl ? dl.levels : []).filter(l => POOLS.test(l.type)).map(l => ({ p: l.p, type: l.type, up: l.p > price }));
    const wk = t => { const d = new Date(t); return Math.floor((t / 864e5 + 3) / 7) + 0 * d; };
    const dd = D1.slice(0, -1), cw = wk(D1[D1.length - 1].t), pw = dd.filter(c => wk(c.t) === cw - 1);
    if (pw.length >= 3) {
      const ph = Math.max(...pw.map(c => c.h)), pl = Math.min(...pw.map(c => c.l)), after = dd.filter(c => wk(c.t) === cw);
      if (!after.some(c => c.h >= ph)) pools.push({ p: ph, type: 'PWH', up: ph > price });
      if (!after.some(c => c.l <= pl)) pools.push({ p: pl, type: 'PWL', up: pl > price });
    }
    // stop pools: highs only count above price (buy stops), lows only below (sell stops); keep the nearest few each side
    const isHi = t => /H$/.test(t) || t === 'EQH', near = pools.filter(q => (isHi(q.type) ? q.p > price : q.p < price) && Math.abs(q.p - price) <= 25 * a1).sort((x, y) => Math.abs(x.p - price) - Math.abs(y.p - price));
    pools.length = 0;
    for (const q of near) { if (pools.some(r => r.up === q.up && Math.abs(r.p - q.p) < 0.25 * a1)) { const r = pools.find(r => r.up === q.up && Math.abs(r.p - q.p) < 0.25 * a1); if (!r.also) r.also = []; if (r.type !== q.type && !r.also.includes(q.type)) r.also.push(q.type); continue; } if (pools.filter(r => r.up === q.up).length < 5) pools.push(q); }
    const dayOpen = D1[D1.length - 1].o, story = storyline(H4.slice(0, -1).slice(-200)).dir, dayBias = price > dayOpen ? 1 : -1;
    // big reversal zones: a fresh 4H or 1D MSNR level that sits on a liquidity pool of the same side
    const rz = [];
    for (const [tf, cs, a] of [['4H', H4, a4], ['1D', D1, atr(dd).pop()]]) {
      if (!(a > 0)) continue;
      for (const L of msLevels(cs.slice(0, -1).slice(-200), a)) {
        if (!L.fresh || !L.ready || Math.abs(L.p - price) > 10 * a1) continue;
        const pool = pools.find(q => q.up === (L.type === 'A') && (L.type === 'A') === (L.p > price) && Math.abs(q.p - L.p) <= 0.6 * a);
        if (!pool) continue;
        if (rz.some(r => Math.abs(r.p - L.p) < 0.5 * a)) continue;
        rz.push({ p: L.p, lo: L.p - 0.3 * a, hi: L.p + 0.3 * a, side: L.type === 'A' ? 'sell' : 'buy', tf, pool: pool.type, big: tf === '1D' || pool.type === 'PDH' || pool.type === 'PDL' || pool.type === 'PWH' || pool.type === 'PWL' });
      }
    }
    for (const [tf, cs, a] of [['1H', H1, a1], ['4H', H4, a4], ['1D', D1, atr(dd).pop()]]) {
      if (!(a > 0)) continue;
      for (const L of keyLevels(cs.slice(0, -1).slice(-300), a, tf)) {
        if (L.score < 4 || (L.type === 'A') !== (L.p > price) || Math.abs(L.p - price) > 10 * a1) continue;
        if (rz.some(r => Math.abs(r.p - L.p) < 0.5 * a1)) continue;
        rz.push({ p: L.p, lo: L.p - 0.3 * a, hi: L.p + 0.3 * a, side: L.type === 'A' ? 'sell' : 'buy', tf, pool: 'key', big: L.score >= 8 || tf !== '1H', touches: L.touches, score: L.score });
      }
    }
    // the trade: live signal if the engine fired, otherwise the zone to wait at
    let t;
    if (ev.direction !== 'No Setup') {
      const d = ev.direction === 'Long' ? 1 : -1;
      t = { state: 'active', dir: ev.direction, d, entry: price, sl: ev.sl, tp: ev.tp, lo: price, hi: price, grade: ev.grade, why: ev.reasons };
    } else {
      const d = story || dayBias, want = d > 0 ? 'V' : 'A';
      const kl = [['1H', H1, a1], ['4H', H4, a4], ['1D', D1, atr(dd).pop()]].flatMap(([tf, cs, a]) => keyLevels(cs.slice(0, -1).slice(-300), a, tf));
      const levels = kl.filter(L => L.type === want && L.score >= 4 && (L.p - price) * d < 0 && Math.abs(L.p - price) <= 8 * a1).sort((x, y) => (y.score - 0.5 * Math.abs(y.p - price) / a1) - (x.score - 0.5 * Math.abs(x.p - price) / a1));
      const L = levels[0];
      if (L) {
        const sl = L.p - d * 1.2 * a1, risk = Math.abs(L.p - sl), tpPool = pools.find(q => (q.p - L.p) * d > 1.5 * risk);
        t = { state: 'wait', dir: d > 0 ? 'Long' : 'Short', d, entry: L.p, sl, tp: tpPool ? tpPool.p : L.p + d * 1.5 * risk, tpName: tpPool ? tpPool.type : '1.5R', lo: Math.min(L.p, L.p + d * 0.3 * a1), hi: Math.max(L.p, L.p + d * 0.3 * a1), why: ['Key level on ' + L.tf + ': price has turned here ' + L.touches + (L.touches === 1 ? ' time' : ' times'), 'wait for the tap, then a 15m close beyond the previous candle'] };
      } else t = { state: 'none', why: ['No fresh level in range. Nothing to do.'] };
    }
    if (t.state !== 'none') { t.risk = Math.abs(t.entry - t.sl); t.rr = t.risk > 0 ? +(Math.abs(t.tp - t.entry) / t.risk).toFixed(2) : 0; }
    return { ready: true, price, atr: a1, dayOpen, dayBias, story, pools, rz: rz.sort((x, y) => Math.abs(x.p - price) - Math.abs(y.p - price)).slice(0, 4), trade: t, target: dl && dl.target };
  }

  /* Inflections: the few levels where a real reversal is likely (a fresh 4H/1D level sitting on liquidity), each with the
     stop that sits just past the stop-run wick and the next liquidity pool as the target. Only levels that pay at least minRR are kept.
     When price has already run the level and closed back away from it, the inflection is "live". */
  function reversals(o) {
    o = o || {}; const minRR = o.minRR || 3, P0 = plan(Object.assign({}, o, { noTrade: true }));
    if (!P0.ready) return { ready: false };
    const price = P0.price, a1 = P0.atr, C = o.candles, m15 = (C['15m'] || []).slice(0, -1).slice(-8), out = [];
    for (const z of P0.rz) {
      const sell = z.side === 'sell', d = sell ? -1 : 1, pool = P0.pools.find(q => q.type === z.pool || (q.also || []).includes(z.pool));
      if (sell ? z.p <= price - 0.6 * a1 : z.p >= price + 0.6 * a1) continue;          // level already behind price
      let entry = z.p, wick = sell ? z.hi : z.lo, live = false;
      const touched = m15.filter(c => sell ? c.h >= z.p - 0.15 * a1 : c.l <= z.p + 0.15 * a1);
      if (touched.length && m15.length) {
        const lc = m15[m15.length - 1], back = sell ? lc.c < z.p - 0.1 * a1 && lc.c < lc.o : lc.c > z.p + 0.1 * a1 && lc.c > lc.o;
        if (back && Math.abs(price - z.p) < 1.0 * a1) { live = true; entry = price; wick = sell ? Math.max(...touched.map(c => c.h)) : Math.min(...touched.map(c => c.l)); }
      }
      const sl = sell ? Math.max(wick, pool ? pool.p : wick) + 0.2 * a1 : Math.min(wick, pool ? pool.p : wick) - 0.2 * a1, risk = Math.abs(sl - entry);
      if (!(risk > 0.25 * a1) || risk > 2.2 * a1) continue;
      const tp = P0.pools.filter(q => (q.p - entry) * d > minRR * risk && (q.p - entry) * d > 2.5 * a1).sort((x, y) => Math.abs(x.p - entry) - Math.abs(y.p - entry))[0];
      if (!tp) continue;
      out.push({ p: z.p, side: z.side, d, tf: z.tf, big: z.big, pool: z.pool, live, entry, sl, tp: tp.p, tpName: tp.type, risk, rr: +(Math.abs(tp.p - entry) / risk).toFixed(1), dist: Math.abs(z.p - price) });
    }
    out.sort((x, y) => (y.live - x.live) || (x.dist - y.dist));
    return { ready: true, price, atr: a1, pools: P0.pools, story: P0.story, dayBias: P0.dayBias, infl: out };
  }

  /* stop hunts: a wick takes out an earlier swing high/low (where stops sit) and the candle closes back inside */
  function sweeps(cs, o) {
    o = o || {}; const k = o.k || 3, look = o.look || 90, n = cs.length, out = [];
    for (let i = k; i < n - 1; i++) {
      let hi = i < n - k, lo = i < n - k;
      for (let j = 1; j <= k && (hi || lo); j++) { if (i + j >= n) { hi = lo = false; break; } if (cs[i].h <= cs[i - j].h || cs[i].h <= cs[i + j].h) hi = false; if (cs[i].l >= cs[i - j].l || cs[i].l >= cs[i + j].l) lo = false; }
      if (hi) for (let j = i + k + 1; j < n; j++) if (cs[j].h > cs[i].h) { if (cs[j].c < cs[i].h && j - i <= look) out.push({ side: 'BSL', p: cs[i].h, from: i, i: j, wick: cs[j].h, t: cs[j].t }); break; }
      if (lo) for (let j = i + k + 1; j < n; j++) if (cs[j].l < cs[i].l) { if (cs[j].c > cs[i].l && j - i <= look) out.push({ side: 'SSL', p: cs[i].l, from: i, i: j, wick: cs[j].l, t: cs[j].t }); break; }
    }
    return out.sort((a, b) => a.i - b.i);
  }
  /* LEVEL entries: yesterday's high and low, known before the day starts. First touch of each between 07:00 and 17:00 UTC,
     then a confirm candle within 5 closed candles (closes beyond the touch candle and back on the right side of the level). */
  const tradeDay = t => Math.floor((t + 2 * 3600e3) / 864e5);   // a gold day starts 22:00 UTC
  function prevDay(h1, now) {
    const today = tradeDay(now); let d = null, h = -Infinity, l = Infinity, n = 0;
    for (let i = h1.length - 1; i >= 0; i--) {
      const k = tradeDay(h1[i].t); if (k >= today) continue;
      if (d !== null && k !== d) { if (n >= 6) break; d = null; h = -Infinity; l = Infinity; n = 0; }   // skip weekend stubs
      d = k; h = Math.max(h, h1[i].h); l = Math.min(l, h1[i].l); n++;
    }
    return n >= 6 ? { h, l } : null;
  }
  function levelSignals(cs, h1) {
    const out = []; if (!cs || cs.length < 2) return out;
    const last = cs[cs.length - 1].t, today = tradeDay(last), pd = prevDay(h1 || [], last); if (!pd) return out;
    for (const [name, v] of [['yesterday high', pd.h], ['yesterday low', pd.l]]) {
      for (let i = 1; i < cs.length; i++) {
        const c = cs[i], hr = new Date(c.t).getUTCHours();
        if (tradeDay(c.t) !== today || hr < 7 || hr >= 17 || c.h < v || c.l > v) continue;
        const above = cs[i - 1].c > v;
        for (let m = i + 1; m <= i + 5 && m < cs.length; m++) {
          const x = cs[m];
          if (above ? x.c > c.h && x.c > v : x.c < c.l && x.c < v) { out.push({ i: m, t: x.t, side: above ? 'BUY' : 'SELL', price: x.c, level: v, ktf: name }); break; }
        }
        break;   // one try per level per day
      }
    }
    return out.sort((a, b) => a.t - b.t);
  }

  return { prevDay, levelSignals, evaluate, dol, plan, reversals, sweeps, keyLevels, signals, DOL_TF, atr, msLevels, msnrMap, storyline, MIN_SCORE, MODES, STYLES };
});
