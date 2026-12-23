'use strict';
// Plays a real 4-player hand against a running server: node test/simulate.js https://your-url
// Covers a raise, a dropout and rejoin mid-hand, a double tap, two all-ins, a side pot, a split pot and undo.
const assert = require('node:assert/strict');
const { Client } = require('./client');
const base = process.argv[2] || 'http://127.0.0.1:8090';
const proxy = base.startsWith('https') && process.env.HTTPS_PROXY;
const agent = proxy ? new (require('https-proxy-agent').HttpsProxyAgent)(proxy) : undefined;

(async () => {
  const [ann, ben, cat, dan] = ['Ann', 'Ben', 'Cat', 'Dan'].map((n) => new Client(base, n, agent));
  const all = [ann, ben, cat, dan];
  const step = (m) => console.log('✓', m);
  const sync = (test, what) => Promise.all(all.map((c) => c.until((x) => x.state && test(x.state), what)));
  const go = async (c, m, what) => {
    const rev = c.state.rev, t = Date.now(); c.game(m);
    await sync((s) => s.rev > rev, what);
    assert.deepEqual(all.flatMap((x) => x.errors), []);
    step(`${what}  (${Date.now() - t} ms to all 4 phones)`);
  };
  const stacks = () => all.map((c) => c.me().stack);

  const code = await ann.create({ stack: 1000, sb: 5, bb: 10 });
  for (const c of [ben, cat, dan]) await c.join(code);
  await sync((s) => s.players.length === 4, 'four seated');
  step(`Room ${code}: 4 players on ${base}`);
  await go(ann, { t: 'host', op: 'stack', id: dan.state.me, value: 301 }, 'host sets Dan to 301');
  await go(ann, { t: 'start' }, 'hand starts, blinds posted');
  assert.deepEqual(stacks(), [1000, 995, 990, 301]);
  assert.equal(ann.state.hand.toAct, dan.state.me);
  await go(dan, { t: 'act', type: 'raise', to: 30 }, 'Dan raises to 30');
  await go(ann, { t: 'act', type: 'call' }, 'Ann calls');
  cat.drop(); await cat.resume();
  assert.equal(cat.me().stack, 990); step('Cat loses signal and rejoins the same seat');
  await go(ben, { t: 'act', type: 'call' }, 'Ben calls');
  await go(cat, { t: 'act', type: 'fold' }, 'Cat folds');
  assert.equal(ann.state.hand.pot, 100);
  await go(ann, { t: 'dealt' }, 'flop dealt');
  await go(ben, { t: 'act', type: 'bet', to: 100 }, 'Ben bets 100');
  await go(dan, { t: 'act', type: 'allin' }, 'Dan all-in for 271');
  await go(ann, { t: 'act', type: 'call' }, 'Ann calls 271');
  await go(ben, { t: 'act', type: 'call' }, 'Ben calls');
  await go(ann, { t: 'dealt' }, 'turn dealt');
  await go(ben, { t: 'act', type: 'bet', to: 200 }, 'Ben bets 200 into the side pot');
  await go(ann, { t: 'act', type: 'call' }, 'Ann calls 200');
  await go(ann, { t: 'dealt' }, 'river dealt');
  await go(ben, { t: 'act', type: 'check' }, 'Ben checks');
  await go(ann, { t: 'act', type: 'check' }, 'Ann checks');
  assert.deepEqual(ann.state.hand.pots.map((p) => p.amount), [913, 400]); step('main pot 913, side pot 400');
  const D = dan.state.me, A = ann.state.me, B = ben.state.me;
  await go(ann, { t: 'host', op: 'award', winners: [[D], [A]] }, 'host pays Dan main, Ann side');
  await go(ann, { t: 'host', op: 'undo' }, 'host undoes the payout');
  await go(ann, { t: 'host', op: 'award', winners: [[D, B], [A, B]] }, 'host pays split main and split side');
  assert.deepEqual(stacks(), [699, 1156, 990, 456]); // odd chip of 913 goes to Ben, first left of the button
  assert.equal(stacks().reduce((a, b) => a + b), 3301);
  step('final stacks Ann 699, Ben 1156, Cat 990, Dan 456. No chips lost');
  await go(ben, { t: 'start' }, 'next dealer (Ben) starts hand 2');
  assert.equal(ann.state.hand.button, B);
  all.forEach((c) => c.drop());
  console.log('PASS');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
