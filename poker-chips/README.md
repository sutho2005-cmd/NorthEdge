# Chip Car

Play-chip tracker for Texas Hold'em with a real deck. No cards, no accounts, no money.

`engine.js` holds the rules (pure, no I/O), `server.js` serves HTTP and WebSockets and saves each table to
`data/CODE.json` before anyone sees a change, `public/` is the phone app. The only runtime dependency is `ws`.

    npm ci
    npm start                 # http://127.0.0.1:8090
    npm test                  # rules, 3000 random hands, crash recovery
    npm run simulate -- URL   # plays a 4-player hand against a running server

Settings: `PORT` (8090), `HOST` (127.0.0.1), `DATA_DIR` (./data). Run one instance only. Tables idle for 7 days are deleted.

## House rules built in

- The button moves to the next player with chips (no dead button). Heads-up, the dealer is the small blind.
- A short all-in does not reopen raising, unless several add up to a full raise.
- Odd chips go one at a time to the winners closest to the left of the button.
- The dealer or host confirms each deal. The next dealer or host starts a hand.
- If the host is offline for 30 seconds, anyone at the table can take over.

## Hosting

- **Docker:** `docker build -t poker-chips . && docker run -d --name poker-chips --restart unless-stopped -p 127.0.0.1:8090:8090 -v poker-chips:/data poker-chips`
- **Public HTTPS without a domain:** `cloudflared tunnel --url http://127.0.0.1:8090`. The URL changes every time it restarts.
- **Render:** `render.yaml` in the repository root. The free plan loses tables when it restarts.
