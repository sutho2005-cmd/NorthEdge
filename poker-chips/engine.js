'use strict';
// Pure Texas Hold'em chip engine. No I/O: every function mutates a plain, JSON-safe room object.
// It never knows about cards; the host says who won each pot.

const MAX_PLAYERS = 10;
const MAX_CHIPS = 1e9;
const HISTORY = 60;
const STREETS = ['preflop', 'flop', 'turn', 'river'];

class GameError extends Error {}
const fail = (m) => { throw new GameError(m); };
const int = (v, min, max, what) => {
  if (!Number.isSafeInteger(v) || v < min || v > max) fail(`${what} must be a whole number from ${min} to ${max}`);
  return v;
};
const checkConfig = (c = {}) => {
  const cfg = {
    stack: int(c.stack ?? 1000, 1, MAX_CHIPS, 'Starting stack'),
    sb: int(c.sb ?? 5, 1, MAX_CHIPS, 'Small blind'),
    bb: int(c.bb ?? 10, 1, MAX_CHIPS, 'Big blind'),
  };
  if (cfg.sb > cfg.bb) fail('Small blind cannot be bigger than the big blind');
  return cfg;
};

function createRoom(code, config) {
  return { code, hostId: null, config: checkConfig(config), players: [], button: null, lastBB: null,
    nextButton: null, handNo: 0, hand: null, rev: 0, nextId: 1, log: [], history: [] };
}

const cleanName = (n) => String(n ?? '').replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 14);

function addPlayer(room, name, token) {
  name = cleanName(name);
  if (!name) fail('Enter a nickname');
  if (room.players.filter((p) => !p.removed).length >= MAX_PLAYERS) fail('This table is full (10 players)');
  if (room.players.some((p) => !p.removed && p.name.toLowerCase() === name.toLowerCase()))
    fail('That nickname is taken. If it is you on another browser, ask the host for your seat link.');
  const p = { id: 'p' + room.nextId++, token, name, stack: room.config.stack, sitOut: false };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  log(room, `${name} joined`);
  return p;
}

const player = (room, id) => room.players.find((p) => p.id === id && !p.removed) || fail('Player not found');
const anyPlayer = (room, id) => room.players.find((p) => p.id === id);
const nameOf = (room, id) => anyPlayer(room, id)?.name ?? '?';
const log = (room, text) => { room.log.push(text); if (room.log.length > 40) room.log.shift(); };
const inHand = (room) => !!room.hand && room.hand.phase !== 'done';

// ---------- undo ----------
function snapshot(room, label) {
  const { players, config, button, lastBB, nextButton, handNo, hand } = room;
  room.history.push({ label, state: JSON.stringify({ players, config, button, lastBB, nextButton, handNo, hand, log: room.log }) });
  if (room.history.length > HISTORY) room.history.shift();
}
function undo(room) {
  const h = room.history.pop() || fail('Nothing to undo');
  const old = JSON.parse(h.state);
  const now = room.players;
  for (const p of old.players) { // sitting out is a personal toggle, not a game action
    const cur = now.find((q) => q.id === p.id);
    if (cur) p.sitOut = cur.sitOut;
  }
  for (const p of now) if (!p.removed && !old.players.some((q) => q.id === p.id)) old.players.push(p); // joined since
  Object.assign(room, old);
  log(room, `↩ Host undid: ${h.label}`);
}
// Run fn as one undoable change; on error nothing is changed.
function change(room, label, fn) {
  snapshot(room, label);
  try { fn(); } catch (e) {
    Object.assign(room, JSON.parse(room.history.pop().state));
    throw e;
  }
}

// ---------- positions ----------
function nextPositions(room) {
  const ok = (p) => !p.removed && !p.sitOut && p.stack > 0;
  const elig = room.players.filter(ok);
  if (elig.length < 2) return null;
  const after = (id) => {
    const n = room.players.length;
    const i = room.players.findIndex((p) => p.id === id);
    for (let k = 1; k <= n; k++) { const p = room.players[(i + k + n) % n]; if (ok(p)) return p.id; }
  };
  let button;
  if (room.nextButton && elig.some((p) => p.id === room.nextButton)) button = room.nextButton;
  else if (elig.length === 2 && room.lastBB) { // heads-up: nobody pays the big blind twice in a row
    const bb = after(room.lastBB);
    button = elig.find((p) => p.id !== bb).id;
  } else button = after(room.button);
  // order starts left of the button and ends with the button
  const order = [];
  for (let id = after(button); order.length < elig.length; id = after(id)) order.push(id);
  const hu = order.length === 2;
  return { button, order, sb: hu ? button : order[0], bb: hu ? order[0] : order[1] };
}

// ---------- betting ----------
const live = (h) => h.order.filter((id) => !h.seats[id].folded);
const active = (h) => live(h).filter((id) => !h.seats[id].allIn);
const potTotal = (h) => h.order.reduce((s, id) => s + h.seats[id].total, 0);
const maxOther = (h, id) => Math.max(0, ...live(h).filter((x) => x !== id).map((x) => h.seats[x].bet));

function needsToAct(h, id) {
  const s = h.seats[id];
  if (s.folded || s.allIn) return false;
  if (active(h).length === 1) return s.bet < maxOther(h, id); // everyone else is all-in
  return s.actedAt === null || s.bet < h.currentBet;
}

function put(room, id, amount) {
  const p = anyPlayer(room, id), s = room.hand.seats[id];
  const a = Math.min(amount, p.stack);
  p.stack -= a; s.bet += a; s.total += a;
  if (p.stack === 0) s.allIn = true;
}

function legal(room, id) {
  const h = room.hand;
  if (!h || h.phase !== 'betting' || h.toAct !== id) return null;
  const s = h.seats[id], stack = anyPlayer(room, id).stack;
  const alone = active(h).length === 1;
  const target = alone ? maxOther(h, id) : h.currentBet;
  const owe = Math.max(0, target - s.bet);
  const call = Math.min(stack, owe);
  // A short all-in does not reopen raising; several that add up to a full raise do.
  const reopened = s.actedAt === null || h.currentBet - s.actedAt >= h.minRaise;
  const max = s.bet + stack;
  const canRaise = !alone && stack > owe && reopened;
  const min = Math.min(max, h.currentBet + h.minRaise);
  return { check: owe === 0, call, callAllIn: call > 0 && call === stack, canRaise, isBet: h.currentBet === 0,
    min, max, allIn: canRaise || stack <= owe, bet: s.bet, noReopen: !alone && stack > owe && !reopened };
}

function startHand(room) {
  if (inHand(room)) fail('A hand is already running');
  const pos = nextPositions(room) || fail('Need at least 2 players with chips');
  change(room, `start of hand ${room.handNo + 1}`, () => {
    room.players.filter((p) => p.removed).forEach((p) => drop(room, p.id));
    const { sb, bb } = room.config;
    const h = room.hand = { no: ++room.handNo, street: 'preflop', phase: 'betting', button: pos.button, order: pos.order,
      sbId: pos.sb, bbId: pos.bb, sb, bb, seats: {}, currentBet: bb, minRaise: bb, toAct: null, runout: false,
      pots: null, results: null };
    for (const id of pos.order) h.seats[id] = { bet: 0, total: 0, folded: false, allIn: false, actedAt: null, last: '' };
    room.button = pos.button; room.lastBB = pos.bb; room.nextButton = null;
    put(room, pos.sb, sb); put(room, pos.bb, bb);
    log(room, `Hand ${h.no}: ${nameOf(room, pos.button)} deals. Blinds ${sb}/${bb}`);
    seekFrom(room, pos.bb);
  });
}

// Move the turn to the next player after `id` who still has to act, or close the round.
function seekFrom(room, id) {
  const h = room.hand;
  if (live(h).length === 1) return winByFold(room);
  if (h.phase === 'deal') { h.runout = active(h).length <= 1; return; }
  if (h.phase === 'showdown') return openShowdown(room);
  if (h.toAct && needsToAct(h, h.toAct)) return;
  const n = h.order.length, i = h.order.indexOf(id);
  for (let k = 1; k <= n; k++) {
    const x = h.order[(i + k + n) % n];
    if (needsToAct(h, x)) { h.toAct = x; return; }
  }
  closeStreet(room);
}

function refundUncalled(room) {
  const h = room.hand;
  const byBet = [...h.order].sort((a, b) => h.seats[b].bet - h.seats[a].bet);
  const top = h.seats[byBet[0]], extra = top.bet - h.seats[byBet[1]].bet;
  if (extra > 0 && !top.folded) {
    top.bet -= extra; top.total -= extra; top.allIn = false;
    anyPlayer(room, byBet[0]).stack += extra;
    return { id: byBet[0], extra };
  }
}

function closeStreet(room) {
  const h = room.hand;
  h.toAct = null;
  const r = refundUncalled(room);
  if (r) log(room, `${r.extra} uncalled goes back to ${nameOf(room, r.id)}`);
  for (const id of h.order) { const s = h.seats[id]; s.bet = 0; s.actedAt = null; if (!s.folded && !s.allIn) s.last = ''; }
  h.currentBet = 0; h.minRaise = h.bb;
  if (h.street === 'river') return openShowdown(room);
  h.phase = 'deal';
  h.runout = active(h).length <= 1;
}

function dealt(room) {
  const h = room.hand;
  if (!h || h.phase !== 'deal') fail('Nothing to deal right now');
  const next = STREETS[STREETS.indexOf(h.street) + 1];
  change(room, h.runout ? 'board dealt out' : `${next} dealt`, () => {
    if (h.runout) { h.street = 'river'; return openShowdown(room); }
    h.street = next; h.phase = 'betting';
    log(room, `${next[0].toUpperCase() + next.slice(1)} dealt`);
    seekFrom(room, h.button); // first live player left of the button
  });
}

function calcPots(h) {
  const levels = [...new Set(live(h).map((id) => h.seats[id].total))].sort((a, b) => a - b).filter((x) => x > 0);
  const pots = [];
  let prev = 0;
  for (const L of levels) {
    const amount = h.order.reduce((s, id) => s + Math.min(h.seats[id].total, L) - Math.min(h.seats[id].total, prev), 0);
    pots.push({ amount, eligible: live(h).filter((id) => h.seats[id].total >= L) });
    prev = L;
  }
  // chips above the top live level can only come from someone removed mid-hand: dead money
  const rest = potTotal(h) - pots.reduce((s, p) => s + p.amount, 0);
  if (rest > 0 && pots.length) pots[pots.length - 1].amount += rest;
  return pots;
}

function openShowdown(room) {
  const h = room.hand;
  h.phase = 'showdown'; h.toAct = null; h.runout = false;
  h.pots = calcPots(h);
}

function finish(room, pots, winners) {
  const h = room.hand;
  h.results = pots.map((pot, i) => {
    const w = h.order.filter((id) => winners[i].includes(id)); // left of the button first: gets the odd chip
    const share = Math.floor(pot.amount / w.length), odd = pot.amount % w.length;
    const pays = w.map((id, k) => ({ id, amount: share + (k < odd ? 1 : 0) }));
    for (const x of pays) anyPlayer(room, x.id).stack += x.amount;
    const label = pots.length === 1 ? 'the pot' : i === 0 ? 'the main pot' : `side pot ${i}`;
    log(room, pays.map((x) => `${nameOf(room, x.id)} wins ${x.amount}`).join(', ') + ` from ${label}`);
    return { amount: pot.amount, pays };
  });
  h.pots = pots; h.phase = 'done'; h.toAct = null; h.currentBet = 0;
  for (const id of h.order) h.seats[id].bet = 0;
}

function winByFold(room) {
  const h = room.hand;
  refundUncalled(room);
  const w = live(h)[0];
  finish(room, [{ amount: potTotal(h), eligible: [w] }], [[w]]);
}

function award(room, winners) {
  const h = room.hand;
  if (!h || h.phase !== 'showdown') fail('No showdown right now');
  if (!Array.isArray(winners) || winners.length !== h.pots.length) fail('Pick a winner for every pot');
  const picks = h.pots.map((pot, i) => {
    const w = pot.eligible.length === 1 ? pot.eligible : winners[i];
    if (!Array.isArray(w) || !w.length) fail('Pick a winner for every pot');
    if (w.some((id) => !pot.eligible.includes(id))) fail('That player cannot win this pot');
    return [...new Set(w)];
  });
  change(room, 'pot payout', () => finish(room, h.pots, picks));
}

function act(room, id, type, to) {
  const L = legal(room, id) || fail('It is not your turn');
  const h = room.hand, s = h.seats[id], who = nameOf(room, id);
  if (type === 'allin') {
    if (!L.allIn) fail('Raising is closed: the last all-in was less than a full raise');
    if (L.canRaise) { type = 'raise'; to = L.max; } else type = 'call';
  }
  if (type === 'bet') type = 'raise';
  let text;
  if (type === 'fold') text = 'folds';
  else if (type === 'check') { if (!L.check) fail(`You cannot check, ${L.call} to call`); text = 'checks'; }
  else if (type === 'call') { if (L.check) fail('Nothing to call'); text = L.callAllIn ? `is all-in, calling ${L.call}` : `calls ${L.call}`; }
  else if (type === 'raise') {
    if (!L.canRaise) fail(L.noReopen ? 'Raising is closed: the last all-in was less than a full raise' : 'You cannot raise');
    int(to, 1, MAX_CHIPS * 10, 'Bet');
    if (to > L.max) fail('You do not have that many chips');
    if (to < L.min) fail(`Minimum is ${L.min}`);
    text = to === L.max ? `is all-in for ${to}` : L.isBet ? `bets ${to}` : `raises to ${to}`;
  } else fail('Unknown action');

  change(room, `${who} ${text}`, () => {
    if (type === 'fold') s.folded = true;
    if (type === 'call') put(room, id, L.call);
    if (type === 'raise') {
      const inc = to - h.currentBet;
      put(room, id, to - s.bet);
      if (inc >= h.minRaise) h.minRaise = inc;
      h.currentBet = to;
    }
    s.actedAt = h.currentBet;
    s.last = s.allIn ? 'All-in' : { fold: 'Fold', check: 'Check', call: 'Call', raise: L.isBet ? 'Bet' : 'Raise' }[type];
    log(room, `${who} ${text}`);
    seekFrom(room, id);
  });
}

// ---------- host tools ----------
function skip(room) {
  const h = room.hand;
  const L = h && legal(room, h.toAct);
  if (!L) fail('Nobody to skip');
  act(room, h.toAct, L.check ? 'check' : 'fold');
}

function setStack(room, id, stack) {
  const p = player(room, id), s = inHand(room) && room.hand.seats[id];
  int(stack, 0, MAX_CHIPS, 'Stack');
  if (s && !s.folded && s.allIn) fail(`${p.name} is all-in. Fix the stack after this hand.`);
  if (s && !s.folded && stack === 0) fail(`${p.name} is still in the hand, the stack must be at least 1`);
  change(room, `${p.name}'s stack set to ${stack}`, () => {
    log(room, `Host set ${p.name}'s stack: ${p.stack} → ${stack}`);
    p.stack = stack;
  });
}

function rebuy(room, id, amount) {
  const p = player(room, id), s = inHand(room) && room.hand.seats[id];
  int(amount, 1, MAX_CHIPS, 'Rebuy');
  int(p.stack + amount, 1, MAX_CHIPS, 'Stack');
  if (s && !s.folded) fail(`${p.name} is still in the hand. Rebuy after it ends.`);
  change(room, `${p.name}'s rebuy`, () => { p.stack += amount; log(room, `${p.name} rebuys ${amount}`); });
}

function drop(room, id) {
  const i = room.players.findIndex((p) => p.id === id);
  const prev = room.players[(i - 1 + room.players.length) % room.players.length].id;
  const alt = prev === id ? null : prev;
  if (room.button === id) room.button = alt;
  if (room.lastBB === id) room.lastBB = alt;
  if (room.nextButton === id) room.nextButton = null;
  room.players.splice(i, 1);
}

function removePlayer(room, id) {
  const p = player(room, id);
  if (id === room.hostId) fail('Make someone else host first');
  change(room, `removing ${p.name}`, () => {
    log(room, `${p.name} was removed`);
    // stays as a ghost while the current hand still shows them, purged on the next deal
    if (room.hand?.seats[id]) {
      p.removed = true;
      const s = room.hand.seats[id];
      if (inHand(room) && !s.folded) { s.folded = true; s.last = 'Left'; seekFrom(room, id); }
    } else drop(room, id);
  });
}

function setOrder(room, ids) {
  if (inHand(room)) fail('Change seats between hands');
  const cur = room.players.filter((p) => !p.removed);
  if (!Array.isArray(ids) || ids.length !== cur.length || new Set(ids).size !== ids.length || !cur.every((p) => ids.includes(p.id)))
    fail('The player list changed, try again');
  change(room, 'seat change', () => {
    const ghosts = room.players.filter((p) => p.removed);
    room.players = [...ids.map((id) => anyPlayer(room, id)), ...ghosts];
  });
}

function setConfig(room, cfg) {
  const c = checkConfig({ ...room.config, ...cfg });
  change(room, 'settings change', () => {
    room.config = c;
    if (room.handNo === 0) room.players.forEach((p) => { p.stack = c.stack; });
    log(room, `Blinds ${c.sb}/${c.bb}, starting stack ${c.stack}`);
  });
}

function setButton(room, id) {
  const p = player(room, id);
  if (inHand(room)) fail('Change the dealer between hands');
  if (p.stack <= 0 || p.sitOut) fail(`${p.name} is not in the next hand`);
  change(room, `${p.name} as next dealer`, () => { room.nextButton = id; });
}

module.exports = { GameError, MAX_PLAYERS, createRoom, addPlayer, player, checkConfig, startHand, act, dealt, award, legal, calcPots,
  potTotal, nextPositions, skip, setStack, rebuy, removePlayer, setOrder, setConfig, setButton, undo, inHand, cleanName, log };
