// Moonlight friends server. No dependencies: `node server/server.js`
// Keeps usernames, friendships and "who is online right now". Run it somewhere everyone can reach.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8787;
const FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const ONLINE_MS = 50000;          // seen in the last 50s = online (the app pings every 20s)
const LIST_BELOW = 5;             // only list who is online when fewer than this many are
const MAX_FRIENDS = 200;
const MAX_MSGS = 300;      // per conversation, oldest trimmed off
const MSG_MAX_LEN = 2000;

let db = { users: {}, friends: {}, requests: [], messages: {}, reads: {} };
// users[key] = { name, display, hash, bio, avatar }, friends[key] = [keys], requests = [{from,to}],
// messages[pairKey] = [{id,from,to,text,at}] (pairKey = the two keys, sorted, joined with '|'), reads[me][friendKey] = last time me read that chat
try { db = Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch {}
const seen = new Map();           // key -> last ping time (memory only)

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(db)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.error('save failed', e.message); }
  }, 400);
}

const media = new Map();          // key -> { status, title, artist, app, at } (memory only; never saved to disk)
const MEDIA_MAX_AGE = ONLINE_MS;  // stale "now playing" is treated as nothing
const cleanBio = (b) => String(b || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
const cleanAvatar = (a) => (typeof a === 'string' && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(a) && a.length <= 200000) ? a : undefined;
function cleanMediaIn(m) {
  if (!m || typeof m !== 'object' || !['playing', 'paused'].includes(m.status)) return null;
  const s2 = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  return { status: m.status, title: s2(m.title), artist: s2(m.artist), app: s2(m.app) };
}
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const keyOf = (n) => String(n || '').trim().toLowerCase();
const validName = (n) => /^[A-Za-z0-9_.-]{3,20}$/.test(String(n || ''));
const cleanDisplay = (d, fallback) => String(d || '').trim().slice(0, 30) || fallback;
const isOnline = (k) => Date.now() - (seen.get(k) || 0) < ONLINE_MS;
const onlineKeys = () => Object.keys(db.users).filter(isOnline);
function pub(k, full) {
  const u = db.users[k], out = { name: u.name, display: u.display };
  if (full) {
    out.bio = u.bio || '';
    out.avatar = u.avatar || '';
    const m = media.get(k);
    out.media = (m && isOnline(k) && Date.now() - m.at < MEDIA_MAX_AGE) ? { status: m.status, title: m.title, artist: m.artist, app: m.app } : null;
  }
  return out;
}
const msgKey = (a, b) => [a, b].sort().join('|');
function convo(a, b) { const k = msgKey(a, b); return db.messages[k] || (db.messages[k] = []); }
function unreadFor(me) {
  const out = {};
  for (const f of (db.friends[me] || [])) {
    const since = (db.reads[me] && db.reads[me][f]) || 0;
    const n = convo(me, f).filter((m) => m.from === f && m.at > since).length;
    if (n) out[f] = n;
  }
  return out;
}

function auth(req) {
  const k = keyOf(req.headers['x-user']), token = String(req.headers['x-token'] || '');
  const u = db.users[k];
  if (!u || !token) return null;
  const a = Buffer.from(sha(token)), b = Buffer.from(u.hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? k : null;
}

function stateFor(me) {
  const on = onlineKeys();
  const mine = db.friends[me] || [];
  const incoming = db.requests.filter((r) => r.to === me).map((r) => r.from);
  const outgoing = db.requests.filter((r) => r.from === me).map((r) => r.to);
  const st = {
    online: on.length,
    unread: unreadFor(me),
    friends: mine.filter((k) => db.users[k]).map((k) => ({ ...pub(k, true), online: isOnline(k) })),
    incoming: incoming.filter((k) => db.users[k]).map(pub),
    outgoing: outgoing.filter((k) => db.users[k]).map(pub),
    users: null,
  };
  if (on.length < LIST_BELOW) {   // few people on: show who they are (never yourself, friends or pending requests)
    const skip = new Set([me, ...mine, ...incoming, ...outgoing]);
    st.users = on.filter((k) => !skip.has(k)).map(pub);
  }
  return st;
}

// very small per-IP rate limit
const hits = new Map();
setInterval(() => hits.clear(), 60000).unref();
function limited(req) {
  const ip = req.socket.remoteAddress || '?';
  const n = (hits.get(ip) || 0) + 1;
  hits.set(ip, n);
  return n > 600;
}

const MESSAGES = { 404: 'No one with that username.', 409: 'That username is already in use.' };

const routes = {
  async '/count'() { return { code: 200, body: { online: onlineKeys().length } }; },

  async '/register'(req, body) {
    const name = String(body.name || '').trim();
    if (!validName(name)) return { code: 400, body: { error: 'Username: 3 to 20 letters, numbers, . _ or -' } };
    const k = keyOf(name);
    const u = db.users[k];
    if (u) {
      if (body.token && crypto.timingSafeEqual(Buffer.from(sha(body.token)), Buffer.from(u.hash))) return { code: 200, body: { token: String(body.token) } };
      return { code: 409, body: { error: 'That username is already taken on the friends server.' } };
    }
    const token = crypto.randomBytes(32).toString('hex');
    db.users[k] = { name, display: cleanDisplay(body.display, name), hash: sha(token) };
    db.friends[k] = [];
    save();
    return { code: 200, body: { token } };
  },

  async '/ping'(req, body, me) {
    seen.set(me, Date.now());
    const u = db.users[me];
    let changed = false;
    const d = cleanDisplay(body.display, u.name);
    if (d !== u.display) { u.display = d; changed = true; }
    if (body.bio !== undefined) { const b = cleanBio(body.bio); if (b !== (u.bio || '')) { u.bio = b; changed = true; } }
    const av = cleanAvatar(body.avatar);
    if (av !== undefined && av !== u.avatar) { u.avatar = av; changed = true; }
    if (changed) save();
    const m = cleanMediaIn(body.media);
    if (m) media.set(me, { ...m, at: Date.now() }); else media.delete(me);
    return { code: 200, body: stateFor(me) };
  },

  async '/friends/add'(req, body, me) {
    const to = keyOf(body.to);
    if (!to || !db.users[to]) return { code: 404, body: { error: MESSAGES[404] } };
    if (to === me) return { code: 400, body: { error: 'That is you.' } };
    const mine = (db.friends[me] = db.friends[me] || []);
    if (mine.includes(to)) return { code: 400, body: { error: 'You are already friends.' } };
    if (mine.length >= MAX_FRIENDS) return { code: 400, body: { error: 'Friend list is full.' } };
    const their = db.requests.findIndex((r) => r.from === to && r.to === me);
    if (their >= 0) {   // they already asked you: this makes you friends
      db.requests.splice(their, 1);
      mine.push(to);
      (db.friends[to] = db.friends[to] || []).push(me);
      save();
      return { code: 200, body: { message: 'You and ' + db.users[to].display + ' are now friends.' } };
    }
    if (db.requests.some((r) => r.from === me && r.to === to)) return { code: 400, body: { error: 'Request already sent.' } };
    if (db.requests.filter((r) => r.from === me).length >= 50) return { code: 400, body: { error: 'Too many pending requests.' } };
    db.requests.push({ from: me, to });
    save();
    return { code: 200, body: { message: 'Request sent to ' + db.users[to].display + '.' } };
  },

  async '/friends/accept'(req, body, me) {
    const from = keyOf(body.who);
    const i = db.requests.findIndex((r) => r.from === from && r.to === me);
    if (i < 0 || !db.users[from]) return { code: 404, body: { error: 'That request is gone.' } };
    db.requests.splice(i, 1);
    const mine = (db.friends[me] = db.friends[me] || []), theirs = (db.friends[from] = db.friends[from] || []);
    if (!mine.includes(from)) mine.push(from);
    if (!theirs.includes(me)) theirs.push(me);
    save();
    return { code: 200, body: { message: 'You and ' + db.users[from].display + ' are now friends.' } };
  },

  async '/friends/decline'(req, body, me) {
    const from = keyOf(body.who);
    db.requests = db.requests.filter((r) => !(r.from === from && r.to === me));
    save();
    return { code: 200, body: { message: 'Declined.' } };
  },

  async '/friends/cancel'(req, body, me) {
    const to = keyOf(body.who);
    db.requests = db.requests.filter((r) => !(r.from === me && r.to === to));
    save();
    return { code: 200, body: { message: 'Request cancelled.' } };
  },

  async '/messages/send'(req, body, me) {
    const to = keyOf(body.to);
    if (!to || !db.users[to]) return { code: 404, body: { error: MESSAGES[404] } };
    if (!(db.friends[me] || []).includes(to)) return { code: 400, body: { error: 'You are only able to message friends.' } };
    const text = String(body.text || '').trim().slice(0, MSG_MAX_LEN);
    if (!text) return { code: 400, body: { error: 'Message is empty.' } };
    const list = convo(me, to);
    const msg = { id: crypto.randomBytes(8).toString('hex'), from: me, to, text, at: Date.now() };
    list.push(msg);
    if (list.length > MAX_MSGS) list.splice(0, list.length - MAX_MSGS);
    save();
    return { code: 200, body: { message: msg } };
  },

  async '/messages/get'(req, body, me) {
    const w = keyOf(body.with);
    if (!w || !db.users[w]) return { code: 404, body: { error: MESSAGES[404] } };
    const list = convo(me, w);
    db.reads[me] = db.reads[me] || {};
    db.reads[me][w] = Date.now();
    save();
    return { code: 200, body: { messages: list.map((m) => ({ id: m.id, from: m.from, text: m.text, at: m.at })) } };
  },

  async '/friends/remove'(req, body, me) {
    const who = keyOf(body.who);
    db.friends[me] = (db.friends[me] || []).filter((k) => k !== who);
    db.friends[who] = (db.friends[who] || []).filter((k) => k !== me);
    save();
    return { code: 200, body: { message: 'Removed.' } };
  },
};
const PUBLIC = new Set(['/count', '/register']);

const server = http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method !== 'POST' || !routes[req.url]) return send(404, { error: 'Not found' });
  if (limited(req)) return send(429, { error: 'Slow down.' });
  let raw = '';
  const MAX_BODY = 220000;   // room for a small avatar image
  req.on('data', (d) => { raw += d; if (raw.length > MAX_BODY) { send(413, { error: 'Too large' }); req.destroy(); } });
  req.on('end', async () => {
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { error: 'Bad request' }); }
    if (!body || typeof body !== 'object') body = {};
    let me = null;
    if (!PUBLIC.has(req.url)) { me = auth(req); if (!me) return send(401, { error: 'Not signed in.' }); }
    try { const r = await routes[req.url](req, body, me); send(r.code, r.body); }
    catch (e) { console.error(e); send(500, { error: 'Server error' }); }
  });
});

server.listen(PORT, () => console.log('Moonlight friends server on port ' + PORT));
