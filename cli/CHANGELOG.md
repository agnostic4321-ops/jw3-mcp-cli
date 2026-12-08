# Changelog — @jw3/cli

## 0.3.0 — 2026-12-08

Requires the matching `mcp-server` deploy (`read_ton_defi`, `propose_ton_liquidity`, `propose_ton_farm`).

- `jw3 ton positions|pools|pool`: STON.fi liquidity on TON (MCP `read_ton_defi`): your LP / farm / stake positions on linked TON wallets, popular pools that take liquidity (or one pair's pools with `--tokens TON,USDT`), one pool with its farms. Read-only.
- `jw3 ton add|withdraw <pool>` and `jw3 ton stake|unstake|claim <pool>`: approval cards (MCP `propose_ton_liquidity` / `propose_ton_farm`). The server checks the pool live on STON.fi and records the card; you review the live quote and sign in your own TON wallet in-app (Portfolio → TON DeFi). Nothing is signed or moved by the CLI. Cards are sent once (never auto-retried) and need the `trade:propose` scope.

## 0.2.1 — 2026-12-08

- Fix: `jw3 auth login --browser` no longer crashes when no browser opener exists (Windows always: `start` is a cmd builtin; headless Linux without `xdg-open`). It prints the URL to open by hand and keeps waiting for the approval. Windows now opens through `rundll32 url.dll,FileProtocolHandler` (no shell, so `&` in the URL is safe).
- Fix: approval cards (`jw3 propose-card …`, all 19 tools) and `jw3 watch create|cancel` are sent once. A 5xx or timeout is no longer retried, because the server may already have saved the card or watch and a retry made a duplicate. Reads still retry.

## 0.2.0 — 2026-12-05

Parity with the in-app agent (J). Requires the matching `mcp-server` deploy.

- `jw3 watch create|list|cancel`: one-shot Hyperliquid market watches (price above / below, funding flip) through MCP `create_watch` / `list_watches` / `cancel_watch`. Notify-only, never trades; same rules as the in-app watch card (coin must be listed on Hyperliquid, k-markets ×1000, an already-met condition is stored unarmed, plan caps active watches). Create/cancel need the `trade:propose` scope.
- `jw3 propose-card` covers every approval card J proposes: `swap`, `bridge`, `cex`, `perps`, `limit`, `cancel`, `transfer`, `close`, `reduce`, `stop-be`, `exits`, `connect`, `launchpad`, `chart` (plus `rwa`, `twap`, `dca`, `schedule`, `plan`). Cards only: the user opens the deep link, reviews and signs in-app. `cex` / `perps` need a cited `jev_verdict`.
- `jw3 launchpads [briefing|board|token|calls|<venue:address>]` (MCP `read_launchpads`).
- `jw3 market`: `--exchange` accepts on-chain perps venues (hyperliquid / hl, dydx, aster, pacifica) and is optional (default hyperliquid).
- `jw3 positions` / `jw3 balances`: `--exchange` accepts a perps venue (reads that venue from your linked wallets, no CEX connection needed).
- `jw3 propose-predict --venue` accepts polymarket, opinion, hl-hip4, predictfun (the server offers the venues live right now).
- Fix: `jw3 propose-card toString` (any prototype name) is refused instead of calling a bogus tool.

## 0.1.0

First public release.
