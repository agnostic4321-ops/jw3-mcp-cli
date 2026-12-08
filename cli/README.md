# @jw3/cli — JW3.ai command line (v0.3.0)

Thin wrapper over the `mcp-server` JSON-RPC surface. Read-only by
default; `propose` queues Diary setups for in-app approve-and-sign,
while `execute` / `close` / `exits` / `cancel` / `grid start` move real
money behind `--yes` plus server-side gates. Never touches keys.

Zero dependencies — Node 20+ builtins only (`fetch`, `node:util`,
`node:fs`). Isolated from the app bundle: own `tsconfig.json`,
excluded from `tsconfig.app.json` typecheck and the root vitest run
(`src/**` only); covered by root eslint like everything else.

## Run without installing

```bash
node cli/dist/index.js --help
# after `tsc -p cli/tsconfig.json`
```

## Commands

Common commands — complete list is `jw3 --help` (source of truth).

```bash
jw3 auth login|logout|status [--pat …] [--url …] [--browser] [--scope "mcp:read trade:propose"] [--timeout 300]
jw3 markets ending [--days 14] [--min-liq 10000] [--limit 25] [--json]
jw3 analyze prediction <slug|conditionId|id> [--json]
jw3 analyze trend --exchange kucoin --pair BTC/USDT [--json]
jw3 scan fade [--exchange kucoin] [--min-chg 3] [--limit 12] [--json]
jw3 forecast --pair ETH/USDT [--horizon 12] [--json]
jw3 intel <topic> [--limit 10] [--no-cache] [--json]
jw3 spikes --exchange kucoin [--pairs GRAM,SOL,ETH,XBT,SUI,DOT,DOGE,PEPE,UNI] [--cycles 1] [--json]
jw3 scalp plan --pair SOL/USDT --long|--short [--size 15] [--steps 3] [--json]
jw3 degen [--pair SOL/USDT] [--exchange kucoin] [--size 15] [--lev 2] [--max-heat 6] [--max-concurrent 2] [--activation-pct 0.25] [--bounceback-pct 0.08] [--polls 600] [--horizon 12] [--trail] [--live] [--yes] [--paper] [--json]
jw3 degen record --pair SOL/USDT --outcome win|loss|stop|scratch [--pnl …] [--paper] [--json]
jw3 degen paper-stats [--json]
jw3 ttm --pair SOL/USDT --side long|short --equity 10 --base 5 --entry … --atr-pct 0.8 [--lev 25] [--sleeve momentum] [--activation-pct 0.25] [--bounceback-pct 0.08] [--json]
jw3 trail --pair SOL/USDT --side long|short --size 1 [--exchange kucoin] [--activation-pct 0.25] [--bounceback-pct|--backoff-pct 0.08] [--polls 600] [--live] [--yes] [--json]
jw3 tick --pair SOL/USDT [--seconds 15] [--json]
jw3 grid plan|start --pair SEI/USDT [--bias long|short|neutral] [--step-pct 0.25] [--levels 25] [--size 15] [--lev 2] [--yes]
jw3 grid backtest --pair SEI/USDT [--step-pct 0.25] [--levels 25] [--contracts 19] [--lev 2] [--days 30] [--json]
jw3 backtest scalp --pair SOL/USDT [--days 30] [--tp 0.3] [--fee maker|taker] [--size 60] [--json]
jw3 poly scan [--json]
jw3 connections [--json]
jw3 diary [--day YYYY-MM-DD | --start-day YYYY-MM-DD --end-day YYYY-MM-DD] [--json]
jw3 daily-prep [--dry] [--day YYYY-MM-DD] [--json]
jw3 risk [--state] [--json]
jw3 propose --pair BTC/USDT --side long --entry … --stop … [--asset BTC] [--venue kucoin] [--size-usd …] [--thesis …] [--timeframe 4h] [--json]
jw3 propose-card <word> --args '<card json>' [--json]   # approval card + in-app deep_link, never executes
                            word = rwa|twap|dca|schedule|plan|swap|bridge|cex|perps|limit|cancel|transfer|
                            close|reduce|stop-be|exits|connect|launchpad|chart — the in-app agent's own
                            card (same schema, same validator); cex|perps also need "jev_verdict" (cite
                            an analyze_market verdict). The user opens deep_link, reviews and signs.
jw3 profile [--json]
jw3 compare <buy|sell> <asset> <usd> [--scope cex,perps,swap,rwa] [--hold-days 1] [--connected-only] [--json]
jw3 rwa [query…] [--cls stock|etf|metal|preipo] [--ids TSLA,NVDA] [--sort vol|chg|prem] [--json]
jw3 watch create --coin ETH (--above PRICE | --below PRICE | --funding-flip) [--days 7] [--note "…"] [--locale en] [--key RETRY_KEY] [--json]
                            # one-shot Hyperliquid watch, NOTIFY-ONLY (never trades); same rules as the
                            # in-app agent's watch (coin must be on HL, already-met = unarmed, plan cap)
jw3 watch list [--json]
jw3 watch cancel <watch-id> [--json]
jw3 launchpads [briefing|board|token|calls|<venue:address>] [--stage new|graduating|graduated] [--venue pumpfun] [--min-score 60] [--query "…"] [--limit 10] [--show-risky] [--token <venue:address>] [--json]
jw3 ton positions|pools [--tokens TON,USDT]|pool <address> [--json]   # STON.fi liquidity on TON (read-only)
jw3 ton add|withdraw|stake|unstake|claim <pool> [--amount …] [--token TON] --rationale "…"
                            # approval card only: you review and sign in-app (Portfolio → TON DeFi)
jw3 market [--exchange binance|hyperliquid|dydx|aster|pacifica] --pair BTC/USDT [--json]   # no --exchange = hyperliquid (perps: mark, funding, OI)
jw3 screener [--exchange binance] [--json]
jw3 positions [--exchange kucoin|hyperliquid|dydx|aster|pacifica] [--pair BTC/USDT] [--watch SEC] [--polls N] [--json] [--json-lines]
jw3 balances [--exchange kucoin] [--venue hyperliquid|aster|dydx|pacifica|polymarket|all] [--json]
jw3 orders [--exchange kucoin] [--pair BTC/USDT] [--json]
jw3 order --exchange kucoin --order-id … [--pair …] [--market spot|futures] [--json]
jw3 fills --exchange kucoin [--pair BTC/USDT] [--market spot|futures|all] [--days 30] [--limit 50] [--json]
jw3 pnl --exchange kucoin [--pair BTC/USDT] [--days 30] [--limit 100] [--json]
jw3 onchain [--chains ethereum,solana] [--json]
jw3 execute --exchange kucoin --pair BTC/USDT --side buy (--amount … | --risk-usd …) [--price …] [--market futures] [--leverage …] [--margin-mode cross|isolated] [--stop …] [--tp … | --tp-legs P1:S1,P2:S2] [--chase SECS [--chase-poll S] [--chase-max N] [--chase-take]] [--idempotency-key …] [--actor …] --yes [--json]
jw3 close --exchange kucoin --pair BTC/USDT --side long|short [--size QTY] --yes [--json]
                            QTY = the size the positions tool reported for this venue
                            (contracts on OKX swaps, the contract's own size on Kraken,
                            base units elsewhere); omit it to close the whole leg on the
                            named side — okx, binance, bybit, bitget, gateio, kucoin, bingx
                            and kraken close it, mexc and coinbase refuse (no close path)
jw3 exits --exchange kucoin --pair BTC/USDT [--sl …] [--tp …] [--market spot|futures] [--quantity …] --yes [--json]
jw3 cancel --exchange kucoin --order-id … [--pair …] [--market spot|futures] --yes [--json]
jw3 cancel-all --exchange kucoin --pair BTC/USDT [--market spot|futures] --yes [--json]
jw3 reconcile --exchange kucoin --pair BTC/USDT [--json]
```

- `markets ending` is unauthenticated (public Gamma read, same
  upstream `polymarket-proxy` fronts). Payouts shown are arithmetic
  `(1-p)/p`, not model edge.
- `analyze` needs a PAT and posts the same market+brief snapshot the
  in-app `JevPolymarketSection` sends to `analyze_market`
  (family `prediction`). Fail-closed: no PAT, no call, no verdict.
- `analyze trend` runs the JEV 7-timeframe verdict on a CEX pair via
  `analyze_market` with a server-built snapshot (family `cex`).
- `scan fade` crosses the MCP screener (gainers) with the public KuCoin
  futures tape (60×1h volumes + funding) and ranks exhaustion setups both
  ways: shorts (`fade-short` faded + near high / `strong` expanding /
  `late` >15% off high) and longs (`dip-long` sell-vol faded + near low /
  `capitulation` expanding dump / `extended` already bounced >15%).
  Columns include ATR% — the volatility all sizing derives from.
- `scalp plan` derives the whole mechanic from measured klines instead of
  fixed numbers: TP% = ATR×0.4 clamped 0.3–0.5, step spacing = ATR×0.9
  clamped 0.6–1.5%, sizes 1/1/2, averaged entry, moving TP, kill line one
  step past the last fill with its dollar cost. Plan only — never sends.
- `degen` unifies the aggressive-scalp loop in one command (dry-run
  default): volatility screen (fade-short/dip-long + measured ATR) →
  oracle confirm (Kronos+Laya ballot, flat = no trade) → heat-cap
  governor ($6 cap, max 2 concurrent, halve after one stop, flat after
  two, 1h cooldown) → 2-step scalp plan → step-2 resting average level
  with TP recalculated on the averaged entry → trail-entry ticket
  (`--trail` runs the supervisor inline) → JSONL learning-log
  (FINETUNE-READY at 100/200 windows). `--yes` fires step-1 + stages
  step-2 + arms TP-only exits; `degen record` closes the loop into
  heat + log. Shorts never arm an SL leg (TP-only + kill watch).
  `--paper` runs the same loop against the paper.ts ledger (the
  `degen` account in `paper-accounts.json` — positions + fills, same
  halve/flat/cooldown doctrine): a paper position at plan prices, zero
  venue contact, Diary mirror via `propose_trade` ([PAPER] setup,
  propose scope only — never executes). Refuses `--yes`/`--live`/
  `--trail`. `degen record --paper` closes the paper position (exit
  from the recorded `--pnl`, entry when none);
  `degen paper-stats` scores the ledger. Full spec:
  `cli/PAPER_MODE.md`.
- `trail` guards an open futures position with a ratcheting close-stop
  (public KuCoin futures ticker only — one GET per 3s poll, max 3600
  polls, no auth reads): entry is the first good mark, the stop arms on
  a +0.25% favorable move (default), tracks the peak, and market-closes
  on a 0.08% bounceback off the peak (defaults overridable). Dry-run
  default — a trigger logs WOULD-CLOSE and keeps state; `--yes` fires a
  real `close_position` (needs the `trade:execute` scope) and clears the
  per-base state file in `os.tmpdir()` on success. `--live` swaps the 3s
  REST marks for one public tickerV2 WS push (sub-second intra-poll stop
  trips, REST fallback when the feed goes stale); `tick` streams that
  same push for N seconds and reports push-rate vs one REST round trip.
- `spikes` is the spike monitor promoted into the CLI (public KuCoin
  futures REST only — ticker + depth20 + 1m klines, no auth, no trades):
  per-symbol baselines (120× 1m lots, trigger = max(3×med, p90, floor))
  then N snapshot cycles firing VOL_SPIKE, PRICE_THRUST, BOOK_IMBALANCE
  (|I| ≥ 0.40 top-5), SPREAD_WIDE (5bps majors / 10bps GRAM) and WALL
  (level ≥ 6× side median + min). Gaps record as GAP, never interpolated.
- `forecast` runs the public 15m KuCoin futures tape (400 bars, auto-paged)
  through the pretrained Kronos-small K-line foundation model on local CPU
  (~/kronos venv, no finetuning): direction + expected move % over the
  horizon (default 12 bars). No auth, no trades — oracle output only, and
  a single-window direction check is noise, not edge.
- `intel <topic>` is the web/social research brief (agent-reach incarnation,
  keyless, cached 15m per topic): topic-matched headlines off crypto RSS
  (Cointelegraph, CoinDesk, Decrypt) + social sentiment (StockTwits open
  tape + heuristic headline gauge — X search is login-gated, output says
  so) + funding/news catalysts (keyword-classified) with CoinGecko market
  context and a Fear & Greed gauge. Read-only, never trades.
- The OQ-09 verdict seats are retired (owner decision 2026-11-10):
  `vote` / `vote stats` / `vote record`, the read-only `oracle` command,
  `committee`, `score stats` / `score report` / `score record`, and the
  `harness` rig are gone (unknown-command, exit 2). What stays: the oracle
  ballot degen trades on (Kronos + Laya combine over the vote.json tracks
  in `weighting.ts` / `track-store.ts`) and `learning record`, the one
  writer that tunes those tracks from closed trades.
- `decide --pair X` builds one market-state JSON (trailing-24h tape stats
  off 60×1h futures klines, JEV 7-timeframe features, top-5 book imbalance
  + spread) and hands it to the Laya decide bridge (pure-stdlib v0 rules:
  JEV 1.0, tape 0.6, book 0.5, |score| ≥ 0.35 decides, else flat) for a
  long/short/flat choice with calibrated confidence. JEV attaches only
  when authenticated, otherwise the verdict caps at 0.65 confidence and
  says so. Read-only, never trades.
- `grid plan|start --bias long|short|neutral` builds a directional ladder
  (long seeds LONG covering every sell level, short mirrors, neutral runs
  flat) with live margin-vs-free check; `start --yes` fires the seed then
  all 50 limits and writes state for the refill watch.
- `grid backtest` replays 15m klines (200/request venue cap, auto-paged)
  through all three biases: fills, realized, inventory, range breaks,
  max adverse excursion. Closes-only, fee-flat, no spread — evidence, not
  promise.
- `connections`, `diary`, `daily-prep`, `risk` are authenticated MCP
  reads (`list_connections`, `read_diary_day`, `daily_prep`,
  `read_risk_limits`); `daily-prep` writes the diary brief unless
  `--dry`.
- `poly scan` lists the live short-horizon Polymarket windows
  (public Gamma read, no auth).
- `propose` queues a Diary setup via `propose_trade` for in-app
  approve-and-sign — never executes. Needs the `trade:propose` PAT
  scope or the server refuses (surfaced, not hidden). Full MCP
  `propose_*` ↔ chat `propose_*` map: `edge-functions/mcp-server/tools.ts`
  header (PROPOSE SURFACE MAP) — MCP and chat validate separately and
  write the same storage, all approval-card-only.
- `positions` reads open derivatives positions (`read_live_datum` with
  venue exits); `--pair` filters client-side (canonical BTC/USDT form,
  XBT/flat/dashed all match), `--watch SEC` re-polls every SEC seconds
  (`--polls N` bounds it, `--json`/`--json-lines` emit one JSON object
  per line for piping). Read-only — never places, never closes.
- `execute`, `close`, `exits`, `cancel`, `cancel-all` move real money. Each prints a
  preview and sends nothing without `--yes`; the server re-checks
  YOLO eligibility, kill switch, caps and the fee-aware stop gate —
  a CLI yes never overrides a server no. They need the
  `trade:execute` scope:
  `jw3 auth login --browser --scope "mcp:read trade:propose trade:execute"`
  (mint requires kill switch off and autonomy != propose_only).
- `cancel-all` lists the pair's open orders (`--pair` required, never
  book-wide) and fans out one `cancel_order` per id, sequentially,
  re-checking the pair client-side so a venue that ignores the filter
  can't wipe the wrong book. A risk-limits kill-check
  (`checkLoopKill`/`loopKillReason`: kill switch → breaker → daily-loss
  cap → max trades) runs first and is disclosed, never blocking —
  cancels reduce risk. Scope refusal stops the fan-out.
- Spaced forms work for every hyphenated command (`diary note`,
  `daily prep`, `pnl reconcile`,
  `propose idea|bracket|predict|close-all`, `cancel all`); flag
  aliases `--lev|--leverage`, `--tf|--timeframe`,
  `--bounceback-pct|--backoff-pct` are accepted everywhere those options
  exist.
- `reconcile` audits one pair's local state (scalp/grid/trail files)
  against venue truth and reports strays. Read-only, never trades.
- `daemon` (`jw3d daemon`) is the 24/7 trading supervisor and the ONLY
  owner of the margin pool: boot-time stale-order reconcile (read-only,
  offline-safe), one restarted child per loop of the 24/7 design
  (signal / executor / monitor / learning), restart-with-backoff to
  `--max-restarts`, heartbeat file (`~/.config/jw3/daemon-heartbeat.json`
  every `--heartbeat-sec`, default 15s), size-capped log rotation
  (`~/.config/jw3/logs/`, 5 MiB x 5), and a server kill-switch poll that
  drains (never flattens) the moment the switch flips. The old
  `supervise` command (ad-hoc trail/loop supervision) was folded into
  the daemon and deleted: its restart/heartbeat/log-rotation mechanics
  live in `daemon.ts` verbatim, and `jw3 supervise …` now falls through
  to the normal unknown-command help. The watchdog watches the daemon's
  heartbeat (`daemon-heartbeat.json`); a stale `supervise-heartbeat.json`
  from an old install still parses when passed explicitly.
- `heat` is the one heat module: margin-heat guard (`evaluateHeat`) plus
  the degen heat-cap governor (`checkHeat`: $6 cap, max 2 concurrent,
  halve after one stop, flat after two, 1h cooldown) and the blackout
  window matcher. The degen
  heat-cap store lives in `degen-heat.json` (shared json-store helper);
  proving (`--paper`) derives the same governor from the paper ledger
  and never touches the live file.

## Auth

PAT `jw3_mcp_…` (Settings → Harness Access) or SIWX JWT as bearer.
Precedence: `JW3_MCP_PAT` env > `~/.config/jw3/`
`credentials.json` (0600, `JW3_CONFIG_HOME` override). `--pat` is
debug-only: the secret leaks via shell history and the process list, so
the defaults are pipe (`echo "$PAT" | jw3 auth login`), env, or browser
login (`jw3 auth login --browser`). `login` verifies via `initialize`
before storing; `status` never prints the secret.
Endpoint defaults to the prod Supabase project
(`JW3_SUPABASE_URL` override).

Backups: `~/.config/jw3` holds secrets (`credentials.json`), so exclude
it from dotfile sync, Time Machine, and repo backups - or at minimum
exclude `credentials.json` (and any `*.key` / `*.pat` files). On a new
machine re-run `jw3 auth login` instead of copying the file.

## State files

Local ledgers under `~/.config/jw3/` (`JW3_CONFIG_HOME` override),
all through the shared `json-store` helper (atomic write, corrupt →
defaults, never a crash):

- `vote.json` — the LIVE track store (`{version, weights, skills,
  votes}`): per-skill rolling windows, lifetime hits/total, and the ballot
  log. Written only by `learning record`; read by degen's oracle and
  `learning stats`. Path and shape are unchanged — an owner's file keeps
  working.
- `degen-heat.json` — the degen heat-cap governor (`$6` cap, halve/flat
  doctrine, 1h cooldown). The trail guard keeps its own per-base state
  file in `os.tmpdir()`, cleared on success.
- `learning.jsonl` — one JSON line per closed trade (entry context +
  outcome); `learning record` appends, `learning stats` reads.
- `paper-accounts.json` — the paper ledger (`--paper` only, never the
  live file).

Retired, never migrated, never deleted: `score.json` (the retired
`score` command's book) is simply no longer read — an owner's old file
just sits there. Never delete an owner's data files by hand.

## Verify

```bash
cd cli && npm test   # tsc build + node --test dist/
```

## Versions

Two independent artifacts, versioned separately: the CLI client version
lives in `cli/package.json` and `jw3 --help` prints it from there (read
at startup, so the help text cannot drift); the MCP server/registry
version lives in `server.json`. Bump each where it ships — a CLI-only
change never needs a server version bump and vice versa.

## Launch + auth

```bash
cd ~/Desktop/jw3-mcp-cli/cli
npm run build
node dist/index.js --help
node dist/index.js auth login --browser   # opens the app, Approve, done
node dist/index.js auth status            # verifies against prod
```

`--browser` is OAuth 2.1 + PKCE against the existing `mcp-oauth`
server: no paste, the PAT arrives via the code exchange and is stored
0600. Default scope `mcp:read trade:propose` (`--scope` overrides,
`--timeout` defaults 300s). Fallback without a browser:
`node dist/index.js auth login` (PAT at the prompt) or
`echo "$PAT" | node dist/index.js auth login`.

Non-interactive: `echo "$PAT" | node dist/index.js auth login`.
One-shot without storing: `JW3_MCP_PAT=… node dist/index.js risk`.
`--pat` also works one-shot but is debug-only (shell history, `ps`).
Optional global link: `npm link` (needs Node on PATH), then `jw3 …`
directly.
