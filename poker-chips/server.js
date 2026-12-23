'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const E = require('./engine');

const PORT = Number(process.env.PORT ?? 8090);
const HOST = process.env.HOST || '127.0.0.1';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_ROOMS = 1000, ROOM_TTL = 7 * 864e5, HOST_GRACE = 30e3;
fs.mkdirSync(DATA, { recursive: true });

// ---------- rooms on disk ----------
const rooms = new Map(); // code -> room
const conns = new Map(); // code -> Set<ws>
const lastSeen = new Map(); // player token -> time the last socket closed
const boot = Date.now();
const file = (code) => path.join(DATA, code + '.json');
function save(room) {
  room.updated = Date.now();
  const tmp = file(room.code) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(room));
  fs.renameSync(tmp, file(room.code));
}
function sweep() {
  for (const [code, r] of rooms) if (Date.now() - r.updated > ROOM_TTL && !conns.get(code)?.size) {
    rooms.delete(code); fs.rmSync(file(code), { force: true });
  }
}
for (const f of fs.readdirSync(DATA)) {
  if (!/^[A-Z]{4}\.json$/.test(f)) continue;
  try { const r = JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); rooms.set(r.code, r); }
  catch (e) { console.error('Skipping unreadable room', f, e.message); }
}
sweep();
setInterval(sweep, 36e5).unref();

function newCode() {
  if (rooms.size >= MAX_ROOMS) throw new E.GameError('Server is full, try again later');
  for (;;) {
    const c = Array.from({ length: 4 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
    if (!rooms.has(c)) return c;
  }
}

// ---------- static files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const assets = new Map();
for (const f of fs.readdirSync(path.join(__dirname, 'public'))) {
  const raw = fs.readFileSync(path.join(__dirname, 'public', f));
  assets.set('/' + f, { raw, gz: zlib.gzipSync(raw), type: TYPES[path.extname(f)] || 'application/octet-stream',
    etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) + '"' });
}
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') return res.end('ok');
  const a = assets.get(url === '/' || /^\/[A-Za-z]{4}$/.test(url) ? '/index.html' : url);
  if (!a || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404); return res.end('Not found'); }
  const h = { 'content-type': a.type, etag: a.etag, 'cache-control': 'no-cache', vary: 'accept-encoding',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  if (req.headers['if-none-match'] === a.etag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gz) h['content-encoding'] = 'gzip';
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : gz ? a.gz : a.raw);
});

// ---------- live state ----------
const send = (ws, m) => { if (ws.readyState === 1) ws.send(typeof m === 'string' ? m : JSON.stringify(m)); };
const isOnline = (room, id) => [...(conns.get(room.code) || [])].some((ws) => ws.pid === id);
const hostGone = (room) => {
  if (isOnline(room, room.hostId)) return 0;
  const t = room.players.find((p) => p.id === room.hostId)?.token;
  return Date.now() - (lastSeen.get(t) ?? boot);
};

function view(room, pid) {
  const h = room.hand, inHand = E.inHand(room);
  const next = inHand ? null : E.nextPositions(room);
  return { t: 'state', me: pid, code: room.code, rev: room.rev, hostId: room.hostId, config: room.config, handNo: room.handNo,
    players: room.players.filter((p) => !p.removed || h?.seats[p.id]).map((p) => ({ id: p.id, name: p.name, stack: p.stack,
      sitOut: p.sitOut, removed: !!p.removed, online: isOnline(room, p.id) })),
    hand: h && { ...h, pot: E.potTotal(h), pots: h.pots || (h.order.some((x) => h.seats[x].allIn) ? E.calcPots(h) : null) },
    legal: h && h.toAct === pid ? E.legal(room, pid) : null,
    next: next && { button: next.button, sb: next.sb, bb: next.bb },
    log: room.log.slice(-25), undo: pid === room.hostId ? room.history.at(-1)?.label ?? null : null };
}
function broadcast(room) { for (const ws of conns.get(room.code) || []) send(ws, view(room, ws.pid)); }

function attach(ws, room, p) {
  detach(ws);
  ws.code = room.code; ws.pid = p.id; ws.token = p.token;
  if (!conns.has(room.code)) conns.set(room.code, new Set());
  conns.get(room.code).add(ws);
  send(ws, { t: 'seat', code: room.code, token: p.token });
  broadcast(room);
}
function detach(ws) {
  if (!ws.code) return;
  const room = rooms.get(ws.code);
  conns.get(ws.code)?.delete(ws);
  lastSeen.set(ws.token, Date.now());
  ws.code = ws.pid = null;
  if (room) broadcast(room);
}

const goodToken = (t) => typeof t === 'string' && /^[a-f0-9]{32}$/.test(t);
const getRoom = (code) => rooms.get(String(code ?? '').toUpperCase()) || null;

const hostOps = {
  undo: (r) => E.undo(r),
  skip: (r) => E.skip(r),
  award: (r, m) => E.award(r, m.winners),
  stack: (r, m) => E.setStack(r, m.id, m.value),
  rebuy: (r, m) => E.rebuy(r, m.id, m.value),
  remove: (r, m) => E.removePlayer(r, m.id),
  order: (r, m) => E.setOrder(r, m.ids),
  config: (r, m) => E.setConfig(r, m.config),
  button: (r, m) => E.setButton(r, m.id),
  sitout: (r, m) => { E.player(r, m.id).sitOut = !!m.value; },
  host: (r, m) => { r.hostId = E.player(r, m.id).id; E.log(r, `${E.player(r, m.id).name} is now the host`); },
};

function handle(ws, m) {
  if (m.t === 'ping') return send(ws, '{"t":"pong"}');

  // The client makes its own secret token, so repeating a create/join after a dropout lands in the same seat.
  if (m.t === 'create' || m.t === 'join') {
    if (!goodToken(m.token)) throw new E.GameError('Please reload the page');
    let room = m.t === 'join' ? getRoom(m.code) : [...rooms.values()].find((r) => r.players.some((p) => p.token === m.token));
    if (m.t === 'join' && !room) {
      if (++ws.misses > 10) return ws.close(4008, 'too many tries');
      throw new E.GameError('No table with that code');
    }
    let p = room?.players.find((q) => q.token === m.token && !q.removed);
    if (!p) {
      if (!room) room = E.createRoom(newCode(), m.config);
      p = E.addPlayer(room, m.name, m.token);
      rooms.set(room.code, room);
      save(room);
    }
    return attach(ws, room, p);
  }
  if (m.t === 'resume') {
    const room = getRoom(m.code);
    const p = goodToken(m.token) && room?.players.find((q) => q.token === m.token && !q.removed);
    if (!p) return send(ws, { t: 'gone', code: m.code, room: !!room });
    return attach(ws, room, p);
  }

  const room = ws.code && rooms.get(ws.code);
  if (!room) throw new E.GameError('Join a table first');
  const isHost = ws.pid === room.hostId;

  if (m.t === 'seatlink') {
    if (!isHost) throw new E.GameError('Only the host can do that');
    return send(ws, { t: 'seatlink', name: E.player(room, m.id).name, token: E.player(room, m.id).token });
  }
  // Every change names the version it was made against. A tap that was already applied, or was made
  // against an old screen, is ignored instead of hitting the next player or being applied twice.
  if (m.rev !== room.rev) return send(ws, view(room, ws.pid));

  if (m.t === 'act') E.act(room, ws.pid, m.type, m.to);
  else if (m.t === 'dealt') {
    if (!isHost && ws.pid !== room.hand?.button) throw new E.GameError('The dealer or host confirms the deal');
    E.dealt(room);
  } else if (m.t === 'start') {
    if (!isHost && ws.pid !== E.nextPositions(room)?.button) throw new E.GameError('The next dealer or host starts the hand');
    E.startHand(room);
  } else if (m.t === 'sitout') E.player(room, ws.pid).sitOut = !!m.value;
  else if (m.t === 'claimhost') {
    if (hostGone(room) < HOST_GRACE) throw new E.GameError('The host must be offline for 30 seconds first');
    hostOps.host(room, { id: ws.pid });
  } else if (m.t === 'host' && Object.hasOwn(hostOps, m.op)) {
    if (!isHost) throw new E.GameError('Only the host can do that');
    hostOps[m.op](room, m);
  } else throw new E.GameError('Unknown request');

  room.rev++;
  save(room); // on disk before anyone sees it
  for (const c of [...(conns.get(room.code) || [])]) {
    if (!room.players.some((p) => p.id === c.pid && !p.removed)) { send(c, { t: 'gone', code: room.code, room: true, kicked: true }); detach(c); }
  }
  broadcast(room);
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096, perMessageDeflate: { threshold: 512 } });
wss.on('connection', (ws) => {
  ws.alive = true; ws.misses = 0; ws.budget = 40;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', (data) => {
    ws.alive = true;
    if (--ws.budget < 0) return ws.close(4008, 'too fast');
    try {
      const m = JSON.parse(data);
      if (m && typeof m === 'object') handle(ws, m);
    } catch (e) {
      if (!(e instanceof E.GameError) && !(e instanceof SyntaxError)) console.error(e);
      send(ws, { t: 'error', text: e instanceof E.GameError ? e.message : 'Something went wrong, try again' });
      const room = ws.code && rooms.get(ws.code);
      if (room) send(ws, view(room, ws.pid));
    }
  });
  ws.on('close', () => detach(ws));
  ws.on('error', () => {});
});
setInterval(() => { for (const ws of wss.clients) ws.budget = Math.min(40, ws.budget + 5); }, 1000).unref();
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
}, 15000).unref();

server.listen(PORT, HOST, () => console.log(`Poker chips on http://${HOST}:${server.address().port} (data in ${DATA})`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0)); // state is already on disk
