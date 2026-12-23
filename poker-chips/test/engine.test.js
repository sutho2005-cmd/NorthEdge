'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine');

const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
function table(stacks, cfg) {
  const r = E.createRoom('TEST', cfg);
  stacks.forEach((s, i) => { E.addPlayer(r, names[i], 't' + i).stack = s; });
  return r;
}
const id = (r, n) => r.players.find((p) => p.name === n).id;
const stack = (r, n) => r.players.find((p) => p.name === n).stack;
const turn = (r) => r.players.find((p) => p.id === r.hand.toAct)?.name ?? null;
const act = (r, n, t, to) => E.act(r, id(r, n), t, to);
const total = (r) => r.players.reduce((s, p) => s + p.stack, 0) + (E.inHand(r) ? E.potTotal(r.hand) : 0);
const pots = (r) => r.hand.pots.map((p) => [p.amount, p.eligible.map((x) => r.players.find((q) => q.id === x).name).sort().join('')]);
const win = (r, ...w) => E.award(r, w.map((s) => [...s].map((n) => id(r, n))));

test('4-handed: preflop starts left of BB, BB has the option, postflop starts left of button', () => {
  const r = table([1000, 1000, 1000, 1000]);
  E.startHand(r);
  assert.equal(r.hand.button, id(r, 'A'));
  assert.deepEqual([stack(r, 'B'), stack(r, 'C')], [995, 990]);
  assert.equal(turn(r), 'D');
  assert.throws(() => act(r, 'A', 'call'), /not your turn/);
  assert.throws(() => act(r, 'D', 'check'), /cannot check/);
  act(r, 'D', 'call'); act(r, 'A', 'call'); act(r, 'B', 'call');
  assert.equal(turn(r), 'C');
  assert.equal(E.legal(r, id(r, 'C')).check, true);
  assert.equal(E.legal(r, id(r, 'C')).canRaise, true);
  act(r, 'C', 'check');
  assert.equal(r.hand.phase, 'deal');
  assert.throws(() => act(r, 'B', 'check'), /not your turn/);
  E.dealt(r);
  assert.equal(r.hand.street, 'flop');
  assert.equal(turn(r), 'B');
  act(r, 'B', 'fold');
  act(r, 'C', 'bet', 20); act(r, 'D', 'call'); act(r, 'A', 'fold');
  E.dealt(r);
  assert.equal(turn(r), 'C');
});

test('heads-up: button is SB, acts first preflop and last after; button alternates', () => {
  const r = table([1000, 1000]);
  E.startHand(r);
  assert.equal(r.hand.sbId, r.hand.button);
  assert.equal(turn(r), 'A');
  act(r, 'A', 'call');
  assert.equal(turn(r), 'B');
  act(r, 'B', 'check'); E.dealt(r);
  assert.equal(turn(r), 'B');
  act(r, 'B', 'fold');
  E.startHand(r);
  assert.equal(r.hand.button, id(r, 'B'));
  assert.equal(r.hand.bbId, id(r, 'A'));
});

test('going from 3 to 2 players nobody pays the big blind twice in a row', () => {
  const r = table([1000, 1000, 1000]);
  E.startHand(r); // A button, B sb, C bb
  act(r, 'A', 'fold'); act(r, 'B', 'fold');
  E.removePlayer(r, id(r, 'B'));
  E.startHand(r);
  assert.equal(r.hand.bbId, id(r, 'A'));
  assert.equal(r.hand.button, id(r, 'C'));
});

test('button skips busted, sitting-out and removed players', () => {
  const r = table([1000, 0, 1000, 1000, 1000]);
  r.players[2].sitOut = true;
  E.startHand(r);
  act(r, 'A', 'fold'); act(r, 'D', 'fold');
  E.startHand(r);
  assert.equal(r.hand.button, id(r, 'D'));
  act(r, 'D', 'fold'); act(r, 'E', 'fold');
  E.removePlayer(r, id(r, 'D'));
  r.players[2].sitOut = false;
  E.startHand(r);
  assert.equal(r.hand.button, id(r, 'E'));
});

test('minimum raise follows the last full raise', () => {
  const r = table([1000, 1000, 1000, 1000]);
  E.startHand(r);
  assert.throws(() => act(r, 'D', 'raise', 19), /Minimum is 20/);
  act(r, 'D', 'raise', 35); // raise of 25
  assert.throws(() => act(r, 'A', 'raise', 59), /Minimum is 60/);
  act(r, 'A', 'raise', 60);
  assert.throws(() => act(r, 'B', 'raise', 84), /Minimum is 85/);
  assert.throws(() => act(r, 'B', 'raise', 1001), /not have that many/);
  assert.throws(() => act(r, 'B', 'raise', 90.5), /whole number/);
  act(r, 'B', 'fold'); act(r, 'C', 'fold'); act(r, 'D', 'call');
  E.dealt(r);
  assert.throws(() => act(r, 'D', 'bet', 9), /Minimum is 10/);
  act(r, 'D', 'bet', 10);
});

test('a short all-in raise does not reopen betting for those who acted', () => {
  const r = table([1000, 1000, 1000, 140]);
  E.startHand(r);
  act(r, 'D', 'call'); act(r, 'A', 'call'); act(r, 'B', 'call'); act(r, 'C', 'check');
  E.dealt(r);
  act(r, 'B', 'check'); act(r, 'C', 'bet', 100); act(r, 'D', 'allin'); // 130: a raise of only 30
  assert.equal(r.hand.minRaise, 100);
  const a = E.legal(r, id(r, 'A'));
  assert.equal(a.canRaise, true); assert.equal(a.min, 230); // A has not acted yet
  act(r, 'A', 'call');
  assert.equal(E.legal(r, id(r, 'B')).canRaise, true); // B only checked, and faces a full bet
  act(r, 'B', 'call');
  const c = E.legal(r, id(r, 'C'));
  assert.equal(c.canRaise, false); assert.equal(c.allIn, false); assert.equal(c.call, 30);
  assert.throws(() => act(r, 'C', 'raise', 300), /closed/);
  assert.throws(() => act(r, 'C', 'allin'), /closed/);
  act(r, 'C', 'call');
  assert.equal(r.hand.phase, 'deal');
});

test('short all-ins that add up to a full raise do reopen betting', () => {
  const r = table([1000, 1000, 160, 210]);
  E.startHand(r); // D first
  act(r, 'D', 'call'); act(r, 'A', 'call'); act(r, 'B', 'call'); act(r, 'C', 'check');
  E.dealt(r);
  act(r, 'B', 'bet', 100);
  act(r, 'C', 'allin'); // 150
  act(r, 'D', 'allin'); // 200
  act(r, 'A', 'call');
  const b = E.legal(r, id(r, 'B'));
  assert.equal(b.canRaise, true); assert.equal(b.min, 300);
});

test('side pots: three different all-ins, uncalled chips returned', () => {
  const r = table([1000, 50, 200, 400]);
  E.startHand(r);
  act(r, 'D', 'allin'); act(r, 'A', 'allin'); act(r, 'B', 'allin'); act(r, 'C', 'allin');
  assert.equal(r.hand.phase, 'deal'); assert.equal(r.hand.runout, true);
  assert.equal(stack(r, 'A'), 600); // 600 uncalled
  E.dealt(r);
  assert.deepEqual(pots(r), [[200, 'ABCD'], [450, 'ACD'], [400, 'AD']]);
  assert.throws(() => win(r, 'B', 'B', 'A'), /cannot win/);
  assert.throws(() => win(r, 'B', 'C', ''), /every pot/);
  win(r, 'B', 'C', 'D');
  assert.deepEqual(['A', 'B', 'C', 'D'].map((n) => stack(r, n)), [600, 200, 450, 400]);
  assert.equal(total(r), 1650);
});

test('folded chips stay in the pots they were bet into', () => {
  const r = table([1000, 1000, 1000, 100]);
  E.startHand(r);
  act(r, 'D', 'allin'); act(r, 'A', 'call'); act(r, 'B', 'call'); act(r, 'C', 'fold'); // C leaves 10
  E.dealt(r);
  act(r, 'B', 'bet', 200); act(r, 'A', 'call');
  E.dealt(r); act(r, 'B', 'bet', 100); act(r, 'A', 'fold');
  // B alone against the all-in: the uncalled 100 comes back, board is run out
  assert.equal(r.hand.runout, true);
  assert.equal(stack(r, 'B'), 700);
  E.dealt(r);
  assert.deepEqual(pots(r), [[310, 'BD'], [400, 'B']]);
  win(r, 'D', '');
  assert.equal(stack(r, 'D'), 310); assert.equal(stack(r, 'B'), 1100); assert.equal(total(r), 3100);
});

test('split pot: odd chips go one each from the left of the button', () => {
  const r = table([1000, 1000, 1000, 1000], { stack: 1000, sb: 5, bb: 11 });
  E.startHand(r); // A button, B sb, C bb
  act(r, 'D', 'call'); act(r, 'A', 'call'); act(r, 'B', 'fold'); act(r, 'C', 'check');
  for (let i = 0; i < 3; i++) { E.dealt(r); act(r, 'C', 'check'); act(r, 'D', 'check'); act(r, 'A', 'check'); }
  assert.equal(r.hand.phase, 'showdown');
  assert.deepEqual(pots(r), [[38, 'ACD']]);
  win(r, 'ADC'); // 12 each, 2 odd: C then D
  assert.deepEqual(['A', 'C', 'D'].map((n) => stack(r, n)), [1001, 1002, 1002]);
  E.undo(r); win(r, 'AD');
  assert.deepEqual(['A', 'C', 'D'].map((n) => stack(r, n)), [1008, 989, 1008]);
});

test('split side pot separately from the main pot', () => {
  const r = table([500, 500, 500, 101]);
  E.startHand(r);
  act(r, 'D', 'allin'); act(r, 'A', 'allin'); act(r, 'B', 'allin'); act(r, 'C', 'allin');
  E.dealt(r);
  assert.deepEqual(pots(r), [[404, 'ABCD'], [1197, 'ABC']]);
  win(r, 'BD', 'AC'); // side 1197 = 599 to C (nearer the button's left), 598 to A
  assert.deepEqual(['A', 'B', 'C', 'D'].map((n) => stack(r, n)), [598, 202, 599, 202]);
});

test('short big blind: callers still owe the full blind, the lone caller is not asked for more', () => {
  const r = table([1000, 1000, 4]);
  E.startHand(r);
  assert.equal(E.legal(r, id(r, 'A')).call, 10);
  assert.equal(E.legal(r, id(r, 'A')).min, 20);
  act(r, 'A', 'fold');
  assert.equal(r.hand.phase, 'deal'); assert.equal(r.hand.runout, true); // SB's 5 already covers 4
  E.dealt(r);
  assert.deepEqual(pots(r), [[8, 'BC']]);
  assert.equal(stack(r, 'B'), 996);
  win(r, 'C'); assert.equal(total(r), 2004);
});

test('everyone folds: last player wins without showdown', () => {
  const r = table([1000, 1000, 1000]);
  E.startHand(r);
  act(r, 'A', 'raise', 300); act(r, 'B', 'fold'); act(r, 'C', 'fold');
  assert.equal(r.hand.phase, 'done'); assert.equal(stack(r, 'A'), 1015);
});

test('host tools: undo chain, fix stack, rebuy, skip, remove mid-hand', () => {
  const r = table([1000, 1000, 1000, 1000]);
  E.startHand(r);
  const before = JSON.stringify([r.players, r.hand]);
  act(r, 'D', 'raise', 100); act(r, 'A', 'call');
  E.addPlayer(r, 'Late', 'x'); // joining is kept through an undo
  E.undo(r); E.undo(r);
  assert.equal(r.players.pop().name, 'Late');
  assert.equal(JSON.stringify([r.players, r.hand]), before);
  E.skip(r); assert.equal(r.hand.seats[id(r, 'D')].folded, true); // facing a bet: fold
  act(r, 'A', 'raise', 200);
  E.setStack(r, id(r, 'D'), 500); assert.equal(stack(r, 'D'), 500);
  E.rebuy(r, id(r, 'D'), 1000); assert.equal(stack(r, 'D'), 1500);
  assert.throws(() => E.rebuy(r, id(r, 'B'), 100), /still in the hand/);
  assert.throws(() => E.removePlayer(r, id(r, 'A')), /host/);
  E.removePlayer(r, id(r, 'B')); // it was B's turn
  assert.equal(turn(r), 'C');
  act(r, 'C', 'call'); E.dealt(r);
  assert.equal(turn(r), 'C');
  E.skip(r); assert.equal(r.hand.seats[id(r, 'C')].last, 'Check');
  E.removePlayer(r, id(r, 'C'));
  assert.equal(r.hand.phase, 'done');
  assert.equal(stack(r, 'A'), 1205);
});

test('failed actions change nothing', () => {
  const r = table([1000, 1000]);
  E.startHand(r);
  const s = JSON.stringify(r);
  for (const bad of [['raise', 15], ['raise', NaN], ['raise', '50'], ['check'], ['nope']]) assert.throws(() => act(r, 'A', ...bad));
  assert.equal(JSON.stringify(r), s);
});

test('fuzz: 3000 random hands never lose a chip, stall or go negative; undo is exact', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  for (let g = 0; g < 300; g++) {
    const r = table(Array.from({ length: 2 + rnd(9) }, () => 1 + rnd(400)));
    const sum = total(r);
    for (let hnd = 0; hnd < 10 && E.nextPositions(r); hnd++) {
      E.startHand(r);
      let steps = 0;
      while (r.hand.phase !== 'done') {
        assert.ok(++steps < 300, 'hand stalled');
        const h = r.hand, pre = JSON.stringify([r.players, h]);
        const step = () => {
          if (h.phase === 'deal') return E.dealt(r);
          if (h.phase === 'showdown') return E.award(r, h.pots.map((p) => p.eligible.filter((_, i) => i === 0 || rnd(2))));
          const L = E.legal(r, h.toAct), k = rnd(10);
          if (k < 2) return E.act(r, h.toAct, 'fold');
          if (k < 5 && L.canRaise) return E.act(r, h.toAct, 'raise', L.min + rnd(L.max - L.min + 1));
          if (k === 5 && L.allIn) return E.act(r, h.toAct, 'allin');
          return E.act(r, h.toAct, L.check ? 'check' : 'call');
        };
        step();
        assert.equal(total(r), sum);
        assert.ok(r.players.every((p) => p.stack >= 0));
        if (rnd(5) === 0) { E.undo(r); assert.equal(JSON.stringify([r.players, r.hand]), pre); }
        if (r.hand.phase === 'showdown') assert.equal(r.hand.pots.reduce((s, p) => s + p.amount, 0), E.potTotal(r.hand));
      }
    }
  }
});
