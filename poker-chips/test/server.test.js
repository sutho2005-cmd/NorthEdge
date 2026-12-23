'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('./client');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chips-'));
let proc;
function boot() {
  return new Promise((ok) => {
    proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'inherit'] });
    proc.stdout.once('data', (d) => ok('http://127.0.0.1:' + /:(\d+) /.exec(d)[1]));
  });
}
const kill = () => new Promise((ok) => { proc.once('exit', ok); proc.kill('SIGKILL'); });
test.after(async () => { proc.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });

test('rooms, permissions, duplicate taps, dropouts and a server crash', async () => {
  let base = await boot();
  const a = new Client(base, 'Ann'), b = new Client(base, 'Bo'), c = new Client(base, 'Cy');
  const code = await a.create({ stack: 500, sb: 5, bb: 10 });
  assert.match(code, /^[A-Z]{4}$/);
  await b.join(code.toLowerCase()); await c.join(code);
  await a.until((x) => x.state.players.length === 3);

  // nothing secret leaves the server
  assert.ok(!JSON.stringify(a.state).includes(b.token));

  // name taken; non-host blocked
  const d = new Client(base, 'bo');
  await d.open(); d.send({ t: 'join', code, name: 'bo', token: d.token });
  await d.until((x) => x.errors.length); assert.match(d.errors[0], /taken/); d.drop();
  b.game({ t: 'host', op: 'stack', id: b.state.me, value: 9999 });
  await b.until((x) => x.errors.length); assert.match(b.errors[0], /Only the host/);
  b.game({ t: 'claimhost' });
  await b.until((x) => x.errors.length === 2); assert.match(b.errors[1], /offline/);

  // repeated create/join with the same token keeps one seat
  b.drop(); await b.open(); b.send({ t: 'join', code, name: 'Bo', token: b.token });
  await b.until((x) => x.state.players.filter((p) => p.online).length === 3);
  assert.equal(b.state.players.length, 3);

  a.game({ t: 'start' });
  await Promise.all([a, b, c].map((x) => x.until((y) => y.state.hand)));
  assert.equal(a.state.hand.toAct, a.state.me); assert.ok(a.state.legal); assert.equal(b.state.legal, null);

  // the same tap sent twice counts once
  const tap = { t: 'act', type: 'call', rev: a.state.rev };
  a.send(tap); a.send(tap);
  await Promise.all([b, c].map((x) => x.until((y) => y.state.hand.toAct === b.state.me)));
  assert.equal(c.state.hand.pot, 25);

  // hard kill: everything comes back from disk, same seats, same turn
  const before = b.state;
  await kill(); base = await boot();
  for (const x of [a, b, c]) { x.url = base.replace('http', 'ws') + '/ws'; await x.resume(code); }
  assert.deepEqual(b.state.hand, before.hand);
  assert.equal(b.state.me, before.me);
  assert.ok(b.state.legal);

  // removed player is told, and undo gives the seat back
  await a.until((x) => x.state.players.every((p) => p.online));
  a.game({ t: 'host', op: 'remove', id: c.state.me });
  await c.until((x) => x.gone); assert.equal(c.gone.kicked, true);
  await a.until((x) => x.state.players.find((p) => p.name === 'Cy').removed);
  a.game({ t: 'host', op: 'undo' });
  await a.until((x) => !x.state.players.find((p) => p.name === 'Cy').removed);
  await c.resume(code); assert.equal(c.me().stack, 490);

  // unknown room
  const e = new Client(base, 'E'); await e.resume('ZZZZ'); assert.equal(e.gone.room, false);
  for (const x of [a, b, c, e]) x.drop();
});

test('garbage input does not take the server down', async () => {
  const a = new Client(`http://127.0.0.1:${/:(\d+)/.exec((await (async () => { await kill(); return boot(); })()).slice(7))[1]}`, 'X');
  await a.create();
  for (const m of ['null', '[]', '{', '{"t":"act"}', '{"t":"host","op":"__proto__","rev":0}', '{"t":"host","op":"stack","rev":0}', '{"t":"host","op":"order","ids":[1],"rev":0}', '{"t":"host","op":"config","config":null,"rev":0}', '{"t":"create"}']) a.ws.send(m);
  a.ws.send('{"t":"ping"}');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(a.ws.readyState, 1); assert.equal(a.state.players.length, 1);
  a.drop();
});
