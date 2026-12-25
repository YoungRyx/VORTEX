# VORTEX — live market data version

Shows REAL prices: crypto from Binance (no key needed) and gold / silver / forex from Twelve Data (free key).

## Run it (5 minutes)
1. Install Node.js 18 or newer: https://nodejs.org
2. (Recommended) Get a free API key at https://twelvedata.com and put it in a file named `.env`:
       MARKET_DATA_API_KEY=your_key_here
   (copy `.env.example` to `.env`). Without a key you still get live BTC and ETH.
3. In this folder run:  node server.js
4. Open http://localhost:3000

Check the pill at the bottom-left of the page:
- green "LIVE · Binance + Twelve Data" = real data
- amber "DEMO DATA" = simulated. It also shows why the live feed failed.

## Signals, history and Telegram (new)
- The server scans every pair itself, 24/7, every 60 seconds. It no longer depends on the browser being open or on you clicking a pair.
- Each signal is sent to Telegram **once**. Clicking pairs or reloading the page never sends anything. A pair has at most one open signal, and after it closes there is a cooldown (default 2 hours) before the next one.
- Every signal is saved in `signals.json` with its entry, SL, TP, score and result (TP hit, SL hit or expired, in R). Nothing is deleted. You mark whether you traded it on the **Signals** page.
- Telegram needs `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`. The Signals page shows whether Telegram is working and has a "Send Telegram test" button.
- Signals are Malaysian SNR: 4H storyline, fresh 1H A/V level, 15m tap + structure shift in a kill zone, stop beyond the wick, 1.5R target. No moving averages or oscillators. Rules-based, not a guarantee of profit; judge it by the signal history.
- Chart: scroll wheel zooms, drag the price axis (right) or time axis (bottom) to stretch, drag the chart to pan both ways, double-click to reset, the gear button changes candle / background / grid colours.

## Trading styles, instant scan and history (new)
- **Three styles** (switch on the chart page, each has its own analysis): **Scalp** (1H trend, 15m structure, 5m entry, 1.5R target, needs a fresh 5m trigger and London/New York hours for forex), **Day** (4H trend, 1H structure, 15m entry, 2R target) and **Swing** (1D trend, 4H structure, 1H entry, 2.5R target, no session limit). The server scans Day by default (the only style that has been backtested).
- **Scan button** on the chart: scans the current pair for all three styles right now. A valid setup is saved to history immediately and sent to Telegram once. "Scan all pairs" does the same for every pair.
- **History is permanent.** Every signal is saved the moment it is created and is never deleted. An open signal stays drawn on the chart (entry, SL, TP) until TP or SL is hit; after that the chart keeps a result marker (TP +2R / SL -1R).
- Open signals also have a long safety expiry (Scalp 24h, Day 72h, Swing 14 days) so one stuck trade cannot block a pair forever. Set `SIGNAL_TTL_HOURS=0` to turn expiry off completely.
- Env: `SIGNAL_STYLES=day` (which styles the server scans; only `day` has been backtested), `SIGNAL_MODE=strict|balanced|active`.

## Good to know
- Free plans are limited (Twelve Data free = 8 requests/minute). The server caches, so the first load of gold/forex takes a while. On the free plan, forex/gold refresh every few minutes, not tick by tick. For faster data use a paid plan and set TWELVEDATA_RPM.
- Indices (NAS100, US30, SPX500) and oil usually need a paid Twelve Data plan. Instruments your plan can't serve are hidden, never faked.
- BTC/ETH are USDT pairs on Binance (about equal to USD, not identical).
- US users: set BINANCE_BASE=https://api.binance.us
- Market-data licences restrict redistribution. Fine for personal use; check your provider's terms before running it publicly.
- Always verify a price against your broker before trading. VORTEX never places orders.
- Accounts, journal and alerts still live in the browser (demo). Don't expose this as a multi-user product until the database/auth backend (schema.prisma) is built.
- Deploy: any Node host (Render, Railway, Fly.io). Start command: node server.js. Set the env vars above, plus `SATURN_PASS` (required: without it the server only listens on 127.0.0.1). The browser asks for a login once; any username, that password.

## Member accounts (optional)
1. Create a free project at supabase.com and run `accounts.sql` in its SQL Editor.
2. On Render add `SUPABASE_URL` (project URL) and `SUPABASE_KEY` (secret / service_role key).
3. Add `TELEGRAM_INVITE` and `DISCORD_INVITE`: shown only to active Pro members.

Without the first two, the site keeps its browser-only demo accounts.
