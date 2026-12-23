'use strict';
const $ = (s, r = document) => r.querySelector(s);
const app = $('#app'), sheet = $('#sheet');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (n) => Number(n).toLocaleString('en-US');
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};
const newToken = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

let S = null; // last state from the server
let seat = null; // {code, token}
let pending = null; // create/join request that has not been answered yet
let queued = null, queuedOn = null; // unconfirmed game action, and the socket it went out on
let raise = null; // open raise panel: amount
let picks = []; // showdown selections per pot
let armed = null, armTimer;
let menu = null;

// ---------- connection ----------
let ws, retry = 0, retryTimer, lastHeard = 0, up = false;
const urlCode = () => (location.pathname.match(/^\/([A-Za-z]{4})$/) || [])[1]?.toUpperCase();

function connect() {
  clearTimeout(retryTimer);
  if (ws) { ws.onclose = ws.onmessage = ws.onopen = null; try { ws.close(); } catch { /* already closed */ } }
  const s = ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  const giveUp = setTimeout(() => s.readyState === 0 && lost(), 8000);
  s.onopen = () => {
    clearTimeout(giveUp); lastHeard = Date.now(); retry = 0;
    if (pending) s.send(JSON.stringify(pending));
    else if (seat) s.send(JSON.stringify({ t: 'resume', ...seat }));
    setUp(true);
  };
  s.onmessage = (e) => { lastHeard = Date.now(); receive(JSON.parse(e.data)); };
  s.onclose = () => { clearTimeout(giveUp); lost(); };
}
function lost() {
  setUp(false);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, Math.min(5000, 400 * 2 ** retry++));
}
function setUp(v) { up = v; $('#net').hidden = v || !(seat || pending); }
setInterval(() => {
  if (!ws || ws.readyState !== 1) return;
  if (Date.now() - lastHeard > 14000) return connect(), setUp(false); // dead tunnel: do not wait for the browser to notice
  ws.send('{"t":"ping"}');
}, 5000);
const wake = () => {
  if (document.visibilityState !== 'visible') return;
  keepAwake();
  if (!ws || ws.readyState > 1) return connect();
  if (ws.readyState === 1) {
    const at = Date.now();
    ws.send('{"t":"ping"}');
    setTimeout(() => { if (lastHeard < at) { setUp(false); connect(); } }, 2500);
  }
};
addEventListener('online', connect);
addEventListener('pageshow', (e) => e.persisted && wake());
document.addEventListener('visibilitychange', wake);
let lock;
async function keepAwake() { try { if (S && (!lock || lock.released)) lock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed */ } }

function transmit(m) { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); }
// Game changes carry the state version, so a resend after a dropout can never apply twice.
function game(m) {
  if (!S || (queued && queued.rev === S.rev)) return;
  queued = { ...m, rev: S.rev };
  document.body.style.cursor = 'progress';
  sendQueued();
  render();
}
function sendQueued() { queuedOn = ws?.readyState === 1 ? ws : null; if (queuedOn) transmit(queued); }
const host = (op, extra) => game({ t: 'host', op, ...extra });

function receive(m) {
  if (m.t === 'error') { queued = null; if (pending) pending = null; toast(m.text); return render(); }
  if (m.t === 'seat') {
    pending = null; seat = { code: m.code, token: m.token };
    store.set('seat:' + m.code, m.token); store.set('last', m.code);
    history.replaceState(null, '', '/' + m.code);
    return;
  }
  if (m.t === 'gone') {
    if (!seat || m.code !== seat.code) return;
    toast(m.kicked ? 'The host removed you from this table' : m.room ? 'Your seat is no longer at this table' : 'That table no longer exists');
    if (!m.kicked) store.del('seat:' + seat.code);
    if (!m.room) history.replaceState(null, '', '/');
    store.del('last'); seat = S = queued = null; closeSheet(); return render();
  }
  if (m.t === 'seatlink') return share(`${location.origin}/${S.code}#${m.token}`, `Seat link for ${m.name}`);
  if (m.t === 'state') {
    const was = S;
    S = m;
    if (queued && queued.rev !== S.rev) queued = null; // done, or the table moved on
    else if (queued && queuedOn !== ws) sendQueued(); // the old connection died: send it again
    if (!was || was.rev !== S.rev) { raise = null; picks = []; armed = null; }
    if (S.legal && !(was?.legal && was.rev === S.rev)) { if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.([120, 60, 120]); }
    document.title = S.legal ? '● Your turn' : `Table ${S.code}`;
    keepAwake();
    if (raise === null || was?.rev !== S.rev) render(); // do not pull the slider from under a thumb
    if (menu) menu();
    if (S.hand?.toAct && was?.hand?.toAct !== S.hand.toAct) $('.players .turn')?.scrollIntoView({ block: 'center' });
  }
}

// ---------- small UI helpers ----------
let toastTimer;
function toast(text) { const t = $('#toast'); t.textContent = text; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3500); }
async function share(url, title) {
  try { if (navigator.share) return await navigator.share({ title, url }); } catch (e) { if (e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { prompt(title, url); }
}
// First tap arms, second tap does it.
function confirmTap(key, fn) {
  if (armed === key) { armed = null; clearTimeout(armTimer); fn(); return; }
  armed = key; clearTimeout(armTimer);
  armTimer = setTimeout(() => { armed = null; redraw(); }, 3000);
  redraw();
}
const redraw = () => { render(); if (menu) menu(); };
const P = (id) => S.players.find((p) => p.id === id);
const isHost = () => S.me === S.hostId;
const num = (el) => { const v = Number(String(el.value).replace(/[,\s]/g, '')); return Number.isSafeInteger(v) ? v : NaN; };

// ---------- home ----------
function renderHome() {
  if ($('.home')) { document.querySelectorAll('.home button').forEach((b) => { b.disabled = !!pending; }); return; }
  const code = urlCode(), name = store.get('name') || '', last = store.get('last');
  app.innerHTML = `<div class="home">
    <h1><img src="/icon.svg" alt="">Chip Car</h1>
    <p class="dim">You bring the cards. This keeps the chips, the pot and whose turn it is. Play chips only.</p>
    ${last && !code && store.get('seat:' + last) ? `<button class="main" data-do="rejoin" data-code="${esc(last)}">Back to table ${esc(last)}</button>` : ''}
    <label>Your nickname<input id="name" maxlength="14" autocomplete="nickname" value="${esc(name)}"></label>
    <form class="card stack" id="join"><h2>Join a table</h2>
      <label>4-letter code<input id="code" maxlength="4" autocapitalize="characters" autocomplete="off" spellcheck="false" value="${esc(code || '')}"></label>
      <button class="main">Join</button></form>
    <form class="card stack" id="create"><h2>Start a table</h2>
      <label>Starting stack<input id="stack" inputmode="numeric" value="1000"></label>
      <div class="row"><label>Small blind<input id="sb" inputmode="numeric" value="5"></label><label>Big blind<input id="bb" inputmode="numeric" value="10"></label></div>
      <button class="${code ? '' : 'main'}">Create table</button></form></div>`;
  const go = (m) => {
    const n = $('#name').value.trim();
    if (!n) { toast('Enter a nickname first'); return $('#name').focus(); }
    store.set('name', n);
    pending = { ...m, name: n, token: newToken() };
    if (ws?.readyState === 1) transmit(pending); else setUp(false);
    render();
  };
  $('#join').onsubmit = (e) => { e.preventDefault();
    const c = $('#code').value.trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(c)) return toast('The code is 4 letters');
    if (store.get('seat:' + c)) return resume(c);
    go({ t: 'join', code: c }); };
  $('#create').onsubmit = (e) => { e.preventDefault();
    const config = { stack: num($('#stack')), sb: num($('#sb')), bb: num($('#bb')) };
    if (Object.values(config).some((v) => !(v > 0))) return toast('Use whole numbers above 0');
    go({ t: 'create', config }); };
}
function resume(code) { seat = { code, token: store.get('seat:' + code) }; transmit({ t: 'resume', ...seat }); }

// ---------- table ----------
function statusOf(p) {
  const h = S.hand, s = h?.seats[p.id];
  if (p.removed) return 'Left the table';
  const off = p.online ? '' : '<span class="off">Offline</span> ';
  if (h?.phase === 'done') {
    const won = (h.results || []).flatMap((r) => r.pays).filter((x) => x.id === p.id).reduce((a, x) => a + x.amount, 0);
    if (won) return `${off}<span class="st win">Won ${fmt(won)}</span>`;
  }
  if (s && h.phase !== 'done') return off + (s.folded ? s.last || 'Fold' : s.allIn ? '<b>All-in</b>' : h.toAct === p.id ? (p.id === S.me ? 'Your turn' : 'Thinking…') : s.last);
  return off + (p.stack === 0 ? 'Out of chips' : p.sitOut ? 'Sitting out' : h && h.phase !== 'done' ? 'Next hand' : '');
}

function renderTable() {
  const h = S.hand, running = h && h.phase !== 'done';
  const btn = running ? h.button : S.next?.button, sb = running ? h.sbId : S.next?.sb, bb = running ? h.bbId : S.next?.bb;
  const streets = ['preflop', 'flop', 'turn', 'river'];
  const pots = running && h.pots?.length > 1 ? h.pots : null;
  const html = `<header><button class="code sm" data-do="invite" aria-label="Share table ${S.code}">${S.code}</button>
      <button class="sm" data-do="invite">Invite</button>
      <span class="grow">Blinds ${fmt(S.config.sb)}/${fmt(S.config.bb)}</span>
      <button class="sm" data-do="menu">${isHost() ? 'Host' : 'Menu'}</button></header>
    ${h ? `<section class="pot" aria-label="Pot"><div class="streets">${streets.map((x) => `<span class="${running && h.street === x ? 'on' : ''}">${x[0].toUpperCase() + x.slice(1)}</span>`).join('')}</div>
      <b>${fmt(h.pot)}</b><span class="dim small">${running ? 'in the pot' : `pot from hand ${h.no}`}</span>
      ${pots ? `<div class="pots">${pots.map((p, i) => `<span>${i ? `Side ${i}` : 'Main'} ${fmt(p.amount)}</span>`).join('·')}</div>` : ''}</section>`
      : `<section class="pot"><b>${S.code}</b><span class="dim small">Share the code. ${S.players.length} of 10 seated, listed in seat order.</span></section>`}
    <ul class="players ${S.players.length > 6 ? 'dense' : ''}">${S.players.filter((p) => !p.removed || running).map((p) => {
      const s = running ? h.seats[p.id] : null;
      const tag = (p.id === btn ? '<span class="tag d" title="Dealer">D</span>' : '') + (p.id === sb ? '<span class="tag">SB</span>' : p.id === bb ? '<span class="tag">BB</span>' : '');
      return `<li class="${running && h.toAct === p.id ? 'turn' : ''} ${(running && (!s || s.folded)) || (!running && (p.sitOut || !p.stack)) ? 'out' : ''}">
        <div><div class="nm"><span>${esc(p.name)}${p.id === S.me ? ' (you)' : ''}</span>${tag}</div><div class="st">${statusOf(p) || (p.id === S.hostId ? 'Host' : '&nbsp;')}</div></div>
        <div>${s?.bet ? `<span class="bet">${fmt(s.bet)}</span>` : ''}</div><div class="sk">${fmt(p.stack)}</div></li>`; }).join('')}</ul>
    <footer>${footer()}</footer>`;
  const keep = document.activeElement?.id === 'amount' ? [document.activeElement.value, document.activeElement.selectionStart] : null;
  app.innerHTML = html;
  if (keep && $('#amount')) { const a = $('#amount'); a.value = keep[0]; a.focus(); try { a.setSelectionRange(keep[1], keep[1]); } catch { /* fine */ } }
}

function footer() {
  const h = S.hand, L = S.legal, busy = queued ? 'disabled' : '';
  const say = (t, me) => `<div class="say ${me ? 'me' : ''}" aria-live="polite">${t}</div>`;
  const hostLine = !P(S.hostId)?.online && !isHost() ? '<button class="sm ghost" data-do="claimhost">Host is offline. Take over as host</button>' : '';

  if (!h || h.phase === 'done') {
    const won = h?.results ? h.results.flatMap((r) => r.pays) : [];
    const sum = [...new Set(won.map((x) => x.id))].map((id) => `${esc(P(id)?.name ?? 'Player')} +${fmt(won.filter((x) => x.id === id).reduce((a, x) => a + x.amount, 0))}`).join(', ');
    const top = h ? say(sum) : '';
    if (!S.next) return top + say(S.players.length < 2 ? 'Waiting for friends to join' : 'Need 2 players with chips') + (isHost() && S.players.length < 2 ? '<button class="main" data-do="invite">Share invite link</button>' : '') + hostLine;
    const d = P(S.next.button);
    const text = `<p class="dim small" style="text-align:center">${esc(d.name)} shuffles and deals 2 cards each</p>`;
    return isHost() || S.me === d.id
      ? `${top}${text}<button class="main" ${busy} data-do="start">${h ? 'Next hand' : 'Start first hand'}</button>${hostLine}`
      : `${top}${text}${say(`Waiting for ${esc(d.name)} or the host to start`)}${hostLine}`;
  }

  if (h.phase === 'deal') {
    const left = { preflop: 'flop, turn and river', flop: 'turn and river', turn: 'river' }[h.street];
    const one = { preflop: ['flop', '3 cards'], flop: ['turn', '1 card'], turn: ['river', '1 card'] }[h.street];
    const what = h.runout ? `No more betting. Deal the ${left}` : `Deal the ${one[0]}: burn 1, then ${one[1]}`;
    const d = P(h.button);
    return isHost() || S.me === h.button
      ? `${say(what, true)}<button class="main" ${busy} data-do="dealt">${h.runout ? 'Board is dealt' : `${one[0][0].toUpperCase() + one[0].slice(1)} is dealt`}</button>${hostLine}`
      : `${say(what)}<p class="dim small" style="text-align:center">${esc(d.name)} is dealing</p>${hostLine}`;
  }

  if (h.phase === 'showdown') {
    if (!isHost()) return say('Showdown! Show your cards') + '<p class="dim small" style="text-align:center">The host picks who wins each pot</p>' + hostLine;
    const ready = h.pots.every((p, i) => p.eligible.length === 1 || picks[i]?.length);
    return `${say('Who won? Tap more than one to split', true)}<div class="potpick">${h.pots.map((p, i) => `<div class="stack" style="gap:8px"><div><b>${h.pots.length === 1 ? 'Pot' : i ? `Side pot ${i}` : 'Main pot'} ${fmt(p.amount)}</b>${p.eligible.length === 1 ? ` <span class="dim">goes to ${esc(P(p.eligible[0]).name)}</span>` : ''}</div>
      ${p.eligible.length > 1 ? `<div class="pick">${p.eligible.map((id) => `<button aria-pressed="${!!picks[i]?.includes(id)}" data-do="pick" data-pot="${i}" data-id="${id}">${esc(P(id).name)}</button>`).join('')}</div>` : ''}</div>`).join('')}</div>
      <button class="main" ${busy || (ready ? '' : 'disabled')} data-do="award">Pay out</button>`;
  }

  if (!L) {
    const p = P(h.toAct), mine = h.seats[S.me];
    return say(`${esc(p.name)} to act`) + (mine && !mine.folded && h.currentBet > mine.bet && !mine.allIn ? `<p class="dim small" style="text-align:center">${fmt(h.currentBet - mine.bet)} to call for you</p>` : '')
      + (isHost() && !p.online ? `<button class="ghost" ${busy} data-do="skip">${armed === 'skip' ? 'Tap again to confirm' : `${esc(p.name)} is offline. Skip (check or fold)`}</button>` : '') + hostLine;
  }

  if (raise !== null) {
    const pot = h.pot + L.call, frac = (f) => Math.max(L.min, Math.min(L.max, Math.round(h.currentBet + pot * f)));
    return `${say(L.isBet ? 'Bet how much?' : 'Raise to how much in total?', true)}
      <div class="chips"><button data-do="set" data-v="${L.min}">Min</button><button data-do="set" data-v="${frac(0.5)}">½ pot</button><button data-do="set" data-v="${frac(1)}">Pot</button><button data-do="set" data-v="${L.max}">All-in</button></div>
      <div class="amt"><button data-do="step" data-v="-1" aria-label="Less">−</button><input id="amount" inputmode="numeric" aria-label="Amount" value="${raise}"><button data-do="step" data-v="1" aria-label="More">+</button></div>
      <input type="range" id="range" aria-label="Amount slider" min="${L.min}" max="${L.max}" value="${raise}">
      <div class="row"><button data-do="cancel">Back</button><button class="main" ${busy} data-do="raise" id="doraise">${raiseLabel(raise)}</button></div>`;
  }
  const b = [`<button class="hot" ${busy} data-do="fold">${armed === 'fold' ? 'Fold for free? Tap again' : 'Fold'}</button>`,
    L.check ? `<button class="main" ${busy} data-do="check">Check</button>` : `<button class="main" ${busy} data-do="call">${L.callAllIn ? 'Call all-in' : 'Call'}<small>${fmt(L.call)}</small></button>`];
  const c = [];
  if (L.canRaise && L.max > L.min) c.push(`<button ${busy} data-do="openraise">${L.isBet ? 'Bet' : 'Raise'}<small>min ${fmt(L.min)}</small></button>`);
  if (L.canRaise) c.push(`<button ${busy} data-do="allin">${armed === 'allin' ? 'Tap again: all-in' : 'All-in'}<small>${fmt(L.max)}</small></button>`);
  return `${say(queued ? (up ? 'Sending…' : 'Will send when back online') : 'Your turn', true)}<div class="row">${b.join('')}</div>${c.length ? `<div class="row">${c.join('')}</div>` : ''}${L.noReopen ? '<p class="dim small" style="text-align:center">Raising is closed: the last all-in was less than a full raise</p>' : ''}`;
}
const raiseLabel = (v) => { const L = S.legal; return !(v >= L.min && v <= L.max) ? `${fmt(L.min)} to ${fmt(L.max)}` : v === L.max ? `All-in ${fmt(v)}` : `${L.isBet ? 'Bet' : 'Raise to'} ${fmt(v)}`; };
function setRaise(v, from) {
  raise = v;
  if (from !== 'amount') $('#amount').value = Number.isFinite(v) ? v : '';
  if (from !== 'range' && Number.isFinite(v)) $('#range').value = v;
  $('#doraise').innerHTML = raiseLabel(v);
}
function render() { if (!queued) document.body.style.cursor = ''; if (S) renderTable(); else renderHome(); }

// ---------- menu ----------
function closeSheet() { menu = null; sheet.hidden = true; sheet.innerHTML = ''; }
function openSheet(title, body, key) {
  const inner = `<div class="panel" role="dialog" aria-label="${esc(title)}" data-key="${esc(key)}"><div class="top"><h2>${esc(title)}</h2><button class="sm" data-do="close">Close</button></div>${body}</div>`;
  const old = $('.panel', sheet);
  if (old?.dataset.key === key && sheet.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // do not wipe typing
  const top = old?.dataset.key === key ? old.scrollTop : 0;
  sheet.innerHTML = inner; sheet.hidden = false; $('.panel', sheet).scrollTop = top;
}
function mainMenu() {
  menu = mainMenu;
  const me = P(S.me), running = S.hand && S.hand.phase !== 'done', ps = S.players.filter((p) => !p.removed);
  const hostPart = isHost() ? `
    <button class="hot" data-do="undo" ${S.undo ? '' : 'disabled'}>Undo${S.undo ? `: ${esc(S.undo)}` : ''}</button>
    ${running && S.hand.toAct ? `<button data-do="skip">${armed === 'skip' ? 'Tap again to confirm' : `Skip ${esc(P(S.hand.toAct).name)} (check or fold)`}</button>` : ''}
    <div><p class="dim small" style="margin-bottom:8px">Tap a name to fix a stack, rebuy or remove. ${running ? 'Seats can be moved between hands.' : 'Arrows move seats, clockwise order.'}</p>
    <div class="stack" style="gap:8px">${ps.map((p, i) => `<div class="seat"><button class="sm nm" data-do="player" data-id="${p.id}">${esc(p.name)}</button><span>${fmt(p.stack)}</span>
      <button class="sm" aria-label="Move ${esc(p.name)} up" data-do="move" data-i="${i}" data-v="-1" ${running || !i ? 'disabled' : ''}>↑</button><button class="sm" aria-label="Move ${esc(p.name)} down" data-do="move" data-i="${i}" data-v="1" ${running || i === ps.length - 1 ? 'disabled' : ''}>↓</button></div>`).join('')}</div></div>
    <div class="row"><label>Small blind<input id="m-sb" inputmode="numeric" value="${S.config.sb}"></label><label>Big blind<input id="m-bb" inputmode="numeric" value="${S.config.bb}"></label><label>Start stack<input id="m-stack" inputmode="numeric" value="${S.config.stack}"></label></div>
    <button data-do="config">Save ${S.handNo ? 'for next hand' : 'settings'}</button>` : '';
  openSheet(isHost() ? 'Host controls' : 'Menu', `${hostPart}
    <button data-do="sitout">${me.sitOut ? 'I am back: deal me in' : 'Sit out from the next hand'}</button>
    <button class="ghost" data-do="seatlink-me">Move my seat to another browser</button>
    <div><h2>What happened</h2><ul class="log">${[...S.log].reverse().map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>`, 'main');
}
function playerMenu(id) {
  const show = () => {
    const p = P(id); if (!p || p.removed || !isHost()) return mainMenu();
    const running = S.hand && S.hand.phase !== 'done';
    menu = show;
    openSheet(p.name, `<div class="row" style="align-items:end"><label>Stack<input id="m-val" inputmode="numeric" value="${p.stack}"></label><button data-do="stack" data-id="${id}">Fix stack</button></div>
      <div class="row" style="align-items:end"><label>Rebuy chips<input id="m-rebuy" inputmode="numeric" value="${S.config.stack}"></label><button data-do="rebuy" data-id="${id}">Add rebuy</button></div>
      <div class="two"><button data-do="p-sitout" data-id="${id}">${p.sitOut ? 'Deal back in' : 'Sit out'}</button>
      <button data-do="p-button" data-id="${id}" ${running ? 'disabled' : ''}>Deals next</button>
      <button data-do="p-link" data-id="${id}">Send seat link</button>
      ${id === S.hostId ? '' : `<button data-do="p-host" data-id="${id}">${armed === 'host' ? 'Tap again' : 'Make host'}</button>`}</div>
      <p class="dim small">The seat link puts this player back in their seat on any phone. Send it only to them.</p>
      ${id === S.hostId ? '' : `<button class="hot" data-do="p-remove" data-id="${id}">${armed === 'remove' ? 'Tap again to remove' : 'Remove from table'}</button>`}
      <button class="ghost" data-do="menu">Back</button>`, 'p' + id);
  };
  show();
}

// ---------- input ----------
const actions = {
  rejoin: (d) => resume(d.code),
  invite: () => share(`${location.origin}/${S.code}`, `Join my poker table ${S.code}`),
  menu: () => { document.activeElement?.blur?.(); mainMenu(); }, close: closeSheet,
  start: () => game({ t: 'start' }), dealt: () => game({ t: 'dealt' }),
  fold: () => (S.legal.check ? confirmTap('fold', () => game({ t: 'act', type: 'fold' })) : game({ t: 'act', type: 'fold' })),
  check: () => game({ t: 'act', type: 'check' }), call: () => game({ t: 'act', type: 'call' }),
  allin: () => confirmTap('allin', () => game({ t: 'act', type: 'allin' })),
  openraise: () => { raise = S.legal.min; armed = null; render(); }, cancel: () => { raise = null; render(); },
  set: (d) => setRaise(Number(d.v)),
  step: (d) => { const L = S.legal; setRaise(Math.max(L.min, Math.min(L.max, (raise || L.min) + Number(d.v) * S.hand.bb))); },
  raise: () => { const L = S.legal; if (raise >= L.min && raise <= L.max) game({ t: 'act', type: 'raise', to: raise }); else toast(`Choose ${fmt(L.min)} to ${fmt(L.max)}`); },
  pick: (d) => { const l = picks[d.pot] ||= []; const i = l.indexOf(d.id); if (i < 0) l.push(d.id); else l.splice(i, 1); render(); },
  award: () => host('award', { winners: S.hand.pots.map((p, i) => picks[i] || []) }),
  claimhost: () => game({ t: 'claimhost' }),
  undo: () => host('undo'), skip: () => confirmTap('skip', () => host('skip')),
  player: (d) => playerMenu(d.id),
  move: (d) => { const ids = S.players.filter((p) => !p.removed).map((p) => p.id), i = +d.i, j = i + +d.v; [ids[i], ids[j]] = [ids[j], ids[i]]; host('order', { ids }); },
  config: () => { const config = { sb: num($('#m-sb')), bb: num($('#m-bb')), stack: num($('#m-stack')) }; document.activeElement?.blur?.(); if (Object.values(config).some((v) => !(v > 0))) return toast('Use whole numbers above 0'); host('config', { config }); toast('Saved'); },
  stack: (d) => { const value = num($('#m-val')); if (!(value >= 0)) return toast('Use a whole number'); document.activeElement?.blur?.(); host('stack', { id: d.id, value }); },
  rebuy: (d) => { const value = num($('#m-rebuy')); if (!(value > 0)) return toast('Use a whole number'); document.activeElement?.blur?.(); host('rebuy', { id: d.id, value }); },
  sitout: () => game({ t: 'sitout', value: !P(S.me).sitOut }),
  'seatlink-me': () => share(`${location.origin}/${S.code}#${seat.token}`, 'My seat link (private)'),
  'p-sitout': (d) => host('sitout', { id: d.id, value: !P(d.id).sitOut }),
  'p-button': (d) => host('button', { id: d.id }),
  'p-link': (d) => transmit({ t: 'seatlink', id: d.id }),
  'p-host': (d) => confirmTap('host', () => host('host', { id: d.id })),
  'p-remove': (d) => confirmTap('remove', () => { host('remove', { id: d.id }); mainMenu(); }),
};
document.addEventListener('click', (e) => {
  if (e.target === sheet) return closeSheet();
  const b = e.target.closest('[data-do]');
  if (b && !b.disabled) actions[b.dataset.do]?.(b.dataset);
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'range') setRaise(Number(e.target.value), 'range');
  if (e.target.id === 'amount') setRaise(num(e.target), 'amount');
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sheet.hidden) closeSheet();
  if (e.key === 'Enter' && e.target.id === 'amount') actions.raise();
});

// ---------- start ----------
{
  const code = urlCode(), t = location.hash.slice(1);
  if (code && /^[a-f0-9]{32}$/.test(t)) { store.set('seat:' + code, t); history.replaceState(null, '', '/' + code); }
  const token = code && store.get('seat:' + code);
  if (token) { seat = { code, token }; app.innerHTML = '<div class="home"><p class="dim">Getting your seat…</p></div>'; } else render();
  connect();
}
