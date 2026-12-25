'use strict';
/* Member accounts, saved in Supabase (plain REST, no packages). Off until SUPABASE_URL and SUPABASE_KEY are set.
   The key is the secret / service_role key: it stays on the server and is never sent to the browser. */
const crypto = require('crypto');
const URL_ = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''), KEY = (process.env.SUPABASE_KEY || '').trim();
const on = !!(URL_ && KEY);
const SECRET = crypto.createHash('sha256').update('vortex-session' + KEY).digest();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const pwOk = p => typeof p === 'string' && p.length >= 8 && p.length <= 200 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p);
const err = (code, message) => Object.assign(new Error(message), { code });

async function db(method, query, body) {
  const h = { apikey: KEY, 'Content-Type': 'application/json', Prefer: 'return=representation' };
  if (KEY.startsWith('eyJ')) h.Authorization = 'Bearer ' + KEY;
  let r;
  try { r = await fetch(URL_ + '/rest/v1/accounts' + query, { method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000) }); }
  catch (e) { console.error('accounts db:', e.message); throw err(503, 'Accounts are unavailable right now. Try again shortly.'); }
  if (r.status === 409) throw err(409, 'An account with this email already exists.');
  if (!r.ok) { console.error('accounts db: HTTP', r.status, (await r.text()).slice(0, 200)); throw err(503, 'Accounts are unavailable right now. Try again shortly.'); }
  return r.json();
}
const byId = async id => (await db('GET', '?select=*&id=eq.' + encodeURIComponent(id)))[0];
const byEmail = async email => (await db('GET', '?select=*&email=eq.' + encodeURIComponent(email)))[0];

const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const newPass = async pw => { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: await scrypt(pw, salt) }; };

/* a signed token; part of the password hash is inside, so changing the password signs out old sessions */
const mac = s => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
const sign = a => { const p = Buffer.from(JSON.stringify({ id: a.id, v: a.hash.slice(0, 12), exp: Date.now() + 30 * 864e5 })).toString('base64url'); return p + '.' + mac(p); };
async function auth(req) {
  const [p, s] = String(req.headers['x-user-token'] || '').split('.');
  if (!p || !s || !same(s, mac(p))) throw err(401, 'Please log in again.');
  const t = JSON.parse(Buffer.from(p, 'base64url').toString()), a = t.exp > Date.now() && await byId(t.id);
  if (!a || a.hash.slice(0, 12) !== t.v) throw err(401, 'Please log in again.');
  if (a.status === 'suspended') throw err(401, 'This account is suspended. Contact support.');
  return a;
}
/* Pro counts only while paid_until is in the future */
const planOf = a => a.plan === 'pro' && a.status === 'active' && Date.parse(a.paid_until) > Date.now() ? 'pro' : 'free';
const view = a => ({ id: a.id, email: a.email, name: a.name, plan: planOf(a), paidUntil: a.paid_until ? Date.parse(a.paid_until) : 0, status: a.status, created: Date.parse(a.created) || 0 });

const tries = new Map();
function limit(key, max, ms) { const now = Date.now(), t = tries.get(key); if (!t || t.until < now) { if (tries.size > 5000) tries.clear(); tries.set(key, { n: 1, until: now + ms }); return; } if (++t.n > max) throw err(429, 'Too many attempts. Wait a few minutes and try again.'); }

/* returns true if the request was one of ours */
async function handle(req, res, u, { send, readBody, admOk }) {
  const p = u.pathname;
  if (p !== '/api/community' && !p.startsWith('/api/auth/') && !p.startsWith('/api/members')) return false;
  try {
    if (p === '/api/auth/config') return send(res, 200, { on }), true;
    if (!on) throw err(503, 'Accounts are not set up on this server.');
    const post = req.method === 'POST', b = post ? JSON.parse(await readBody(req, 2048) || '{}') : {};
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',').pop().trim();
    const email = String(b.email || '').trim().toLowerCase().slice(0, 120);

    if (post && p === '/api/auth/signup') {
      const name = String(b.name || '').trim().slice(0, 60);
      if (name.length < 2 || !EMAIL.test(email) || !pwOk(b.password)) throw err(400, 'Enter a name, a valid email and a password with 8+ characters, upper and lower case, and a number.');
      limit('signup ' + ip, 6, 36e5);
      if (await byEmail(email)) throw err(409, 'An account with this email already exists.');
      const [a] = await db('POST', '', { email, name, ...await newPass(b.password) });
      return send(res, 200, { token: sign(a), user: view(a) }), true;
    }
    if (post && p === '/api/auth/login') {
      limit('login ' + ip + ' ' + email, 8, 3e5);
      const a = EMAIL.test(email) && await byEmail(email);
      const hash = await scrypt(String(b.password || '').slice(0, 200), a ? a.salt : 'none');
      if (!a || !same(hash, a.hash)) throw err(401, 'Invalid email or password.');
      if (a.status === 'suspended') throw err(403, 'This account is suspended. Contact support.');
      tries.delete('login ' + ip + ' ' + email);
      return send(res, 200, { token: sign(a), user: view(a) }), true;
    }
    if (!post && p === '/api/auth/me') return send(res, 200, { user: view(await auth(req)) }), true;
    if (post && p === '/api/auth/password') {
      const a = await auth(req); limit('pw ' + a.id, 6, 3e5);
      if (!same(await scrypt(String(b.current || '').slice(0, 200), a.salt), a.hash)) throw err(400, 'Current password is incorrect.');
      if (!pwOk(b.password)) throw err(400, 'Password needs 8+ characters, upper and lower case, and a number.');
      const [n] = await db('PATCH', '?id=eq.' + a.id, await newPass(b.password));
      return send(res, 200, { token: sign(n) }), true;
    }
    if (!post && p === '/api/community') {
      const a = await auth(req);
      if (planOf(a) !== 'pro') throw err(403, 'The community groups are part of Pro.');
      return send(res, 200, { telegram: process.env.TELEGRAM_INVITE || '', discord: process.env.DISCORD_INVITE || '' }), true;
    }
    /* owner only */
    if (!admOk(req)) throw err(401, 'admin sign-in required');
    if (!post && p === '/api/members') return send(res, 200, { members: (await db('GET', '?select=*&order=created.desc&limit=1000')).map(view) }), true;
    if (post && p === '/api/members') {
      const a = /^[0-9a-f-]{36}$/i.test(b.id) && await byId(b.id);
      if (!a) throw err(404, 'member not found');
      let change, password;
      if (b.action === 'pro') change = { plan: 'pro', paid_until: new Date(Math.max(Date.now(), Date.parse(a.paid_until) || 0) + 30 * 864e5).toISOString() };
      else if (b.action === 'free') change = { plan: 'free', paid_until: null };
      else if (b.action === 'suspend') change = { status: 'suspended' };
      else if (b.action === 'activate') change = { status: 'active' };
      else if (b.action === 'reset') { password = 'Vx7' + crypto.randomBytes(6).toString('hex'); change = await newPass(password); }
      else throw err(400, 'unknown action');
      await db('PATCH', '?id=eq.' + a.id, change);
      return send(res, 200, { ok: true, password }), true;
    }
    throw err(404, 'not found');
  } catch (e) {
    const code = e.code >= 400 && e.code < 600 ? e.code : e instanceof SyntaxError ? 400 : 500;
    if (code === 500) console.error('accounts:', e.message);
    return send(res, code, { error: code === 500 ? 'Something went wrong.' : e.message }), true;
  }
}
module.exports = { on, handle };
