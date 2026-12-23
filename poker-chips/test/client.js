'use strict';
// Tiny scripted player for tests and the live simulation.
const WebSocket = require('ws');
const crypto = require('node:crypto');

class Client {
  constructor(base, name, agent) {
    this.url = base.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';
    this.name = name; this.agent = agent; this.token = crypto.randomBytes(16).toString('hex');
    this.state = null; this.errors = []; this.waiters = [];
  }
  open() {
    return new Promise((ok, bad) => {
      const ws = this.ws = new WebSocket(this.url, { agent: this.agent });
      ws.on('open', ok); ws.on('error', bad);
      ws.on('message', (d) => {
        const m = JSON.parse(d);
        if (m.t === 'state') this.state = m;
        if (m.t === 'seat') this.code = m.code;
        if (m.t === 'error') this.errors.push(m.text);
        if (m.t === 'gone') this.gone = m;
        this.waiters = this.waiters.filter((w) => !w());
      });
    });
  }
  send(m) { this.ws.send(JSON.stringify(m)); }
  game(m) { this.send({ ...m, rev: this.state.rev }); }
  until(test, what = 'state', ms = 15000) {
    if (test(this)) return Promise.resolve(this.state);
    return new Promise((ok, bad) => {
      const t = setTimeout(() => bad(new Error(`${this.name}: timed out waiting for ${what}`)), ms);
      this.waiters.push(() => { if (!test(this)) return false; clearTimeout(t); ok(this.state); return true; });
    });
  }
  async create(config) { await this.open(); this.send({ t: 'create', name: this.name, token: this.token, config }); await this.until((c) => c.state, 'create'); return this.code; }
  async join(code) { await this.open(); this.send({ t: 'join', code, name: this.name, token: this.token }); await this.until((c) => c.state, 'join'); }
  async resume(code = this.code) { this.state = null; this.gone = null; await this.open(); this.send({ t: 'resume', code, token: this.token }); await this.until((c) => c.state || c.gone, 'resume'); }
  drop() { this.ws.terminate(); }
  me() { return this.state.players.find((p) => p.id === this.state.me); }
}
module.exports = { Client };
