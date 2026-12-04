/**
 * parity_test — MCP ↔ J (agent-chat) parity, driven through the REAL index.ts
 * handler (Deno.serve captured, only fetch stubbed) plus the pure helpers:
 *
 *   - registry: every chat propose_/navigate_ tool and every chat server read
 *     has an MCP tool (or is in the documented chat-only set); each card's
 *     schema IS the chat object (JEV cards: + required jev_verdict); every card
 *     is in the app's NEVER_AUTO_EXECUTE set;
 *   - allowlists derive from the shared registries (CEX_VENUES, perps-market
 *     aliases, agentPredictionVenueIds, chain-table);
 *   - read_live_datum market on hyperliquid/dydx/aster/pacifica (+ aliases,
 *     default hyperliquid), positions/balances narrowed to a perps venue,
 *     predictions on HIP-4; analyze_market prediction server grounding;
 *     read_launchpads; propose_trade / propose_predict_market venue widening;
 *   - every parity card: chat validator + strict refs, one proposed row with
 *     the chat's action_type, the app's routeFor landing, never an executor.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/parity_test.ts
 */
import { strict as assert } from "node:assert";
import { actionTools } from "../agent-chat/tools.ts";
import { agentPredictionVenueIds } from "../agent-chat/predictions.ts";
import { READ_LAUNCHPADS_PARAMETERS } from "../agent-chat/launchpads.ts";
import { AUTO_EXECUTE_ELIGIBLE, NEVER_AUTO_EXECUTE } from "../_shared/auto-eligibility.ts";
import { CEX_VENUES, PERPS_VENUES } from "../_shared/venues.ts";
import { PERPS_MARKET_VENUES } from "../_shared/perps-market.ts";
import { launchpadDeepLink, PINNED_TOKEN_IDS } from "../_shared/launchpads-contract.ts";
import {
  CHAT_CARD_ACTION_TYPE,
  CHAT_CARD_NAMES,
  cardRefError,
  JEV_REQUIRED_CARDS,
  MCP_CARD_CHAINS,
  MCP_CEX_VENUES,
  onlyOnchainPerpsVenue,
  TOOLS,
  validateArgsAgainstSchema,
  validateMarketVenue,
  validatePredictionVenue,
  validateTradeVenue,
} from "./tools.ts";
import { parityCardPath } from "./card-links.ts";

type Handler = (req: Request) => Promise<Response>;
let handler: Handler | null = null;
const realServe = Deno.serve;
Object.defineProperty(Deno, "serve", {
  configurable: true,
  writable: true,
  value: (h: Handler) => {
    handler = h;
    return { finished: Promise.resolve(), shutdown: () => Promise.resolve(), ref() {}, unref() {} };
  },
});
Deno.env.set("SUPABASE_URL", "https://stub.supabase.co");
Deno.env.set("SUPABASE_ANON_KEY", "anon-test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-test");
await import("./index.ts");

type Call = { url: string; method: string; body: string };
type ToolDef = { name: string; inputSchema: Record<string, unknown>; description: string; annotations: Record<string, unknown> };
const byName = (n: string) => (TOOLS as unknown as ToolDef[]).find((t) => t.name === n);
const chatDefs = actionTools as unknown as Array<{ function: { name: string; parameters: Record<string, unknown> } }>;

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let userSeq = 0;
function stub(scopes: string[] = ["mcp:read", "trade:propose"]) {
  const calls: Call[] = [];
  const userId = `parity-${++userSeq}`;
  const answer = (input: unknown, init?: RequestInit): Response => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const url = new URL(raw);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: url.href, method, body });
    const path = url.pathname;
    const headers = new Headers((init?.headers ?? {}) as HeadersInit);
    const wantsObject = (headers.get("accept") ?? "").includes("pgrst.object");
    const representation = (headers.get("prefer") ?? "").includes("return=representation");
    if (path.endsWith("/rest/v1/rpc/check_and_log_rate_limit")) return jsonRes({ ok: true, remaining: 60 });
    if (path.endsWith("/rest/v1/rpc/plan_current")) return jsonRes({ tier: "pro" });
    if (path.includes("/rest/v1/mcp_tokens")) {
      if (method === "PATCH") return new Response(null, { status: 204 });
      const row = { user_id: userId, scopes, expires_at: null };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.includes("/rest/v1/exchange_connections")) {
      return jsonRes([{ id: "conn-kucoin-1", exchange: "kucoin", label: "main", status: "active", markets: "spot,futures" }]);
    }
    if (path.includes("/rest/v1/agent_action_log") || path.includes("/rest/v1/agent_analyses")) {
      if (method === "POST") return representation ? jsonRes({ id: "row-1" }, 201) : new Response(null, { status: 201 });
      return jsonRes([]);
    }
    if (path.endsWith("/functions/v1/hyperliquid-market")) {
      const action = String((JSON.parse(body || "{}") as { action?: unknown }).action ?? "");
      if (action === "markets") {
        return jsonRes({ markets: [{ coin: "BTC", markPx: 100000, midPx: 100001, change24hPct: 1.2, volume24hUsd: 5e9, openInterest: 30000, openInterestUsd: 3e9, funding8hPct: 0.08, maxLeverage: 40 }] });
      }
      return jsonRes({ markets: [] });
    }
    if (path.endsWith("/functions/v1/dydx-perps")) {
      return jsonRes({ markets: [{ ticker: "ETH-USD", oraclePrice: 3000, priceChange24H: -1, volume24H: 1e8, openInterest: 1000, openInterestUsd: 3e6, nextFundingRate: 0.0000125, maxLeverage: 20 }] });
    }
    if (path.endsWith("/functions/v1/launchpads")) return jsonRes({ ok: true, data: { tokens: [], v: 1 } });
    if (path.endsWith("/functions/v1/cex-proxy")) return jsonRes({ ok: true, positions: [] });
    if (path.includes("/rest/v1/")) return wantsObject ? jsonRes(null) : jsonRes([]);
    return jsonRes({});
  };
  const fn = (input: unknown, init?: RequestInit) => Promise.resolve(answer(input, init));
  return { calls, fetch: fn as typeof fetch };
}

type Cell = { text: string; isError: boolean; rpcError: string; payload: Record<string, unknown>; calls: Call[] };

async function call(tool: string, args: Record<string, unknown>, scopes?: string[]): Promise<Cell> {
  if (!handler) throw new Error("index.ts did not call Deno.serve");
  const s = stub(scopes);
  const orig = globalThis.fetch;
  globalThis.fetch = s.fetch;
  try {
    const res = await handler(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer jw3_mcp_parity_test", "x-forwarded-for": "203.0.113.7" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }));
    const json = (await res.json()) as Record<string, unknown>;
    const result = (json.result ?? {}) as { content?: Array<{ text?: unknown }>; isError?: unknown };
    const text = String(result.content?.[0]?.text ?? "");
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(text); } catch { /* error text */ }
    return { text, isError: result.isError === true, rpcError: String((json.error as { message?: unknown } | undefined)?.message ?? ""), payload, calls: s.calls };
  } finally {
    globalThis.fetch = orig;
  }
}

const actionWrites = (c: Cell) =>
  c.calls.filter((x) => x.method === "POST" && x.url.includes("/rest/v1/agent_action_log")).map((x) => JSON.parse(x.body));
const analysisWrites = (c: Cell) =>
  c.calls.filter((x) => x.method === "POST" && x.url.includes("/rest/v1/agent_analyses")).map((x) => JSON.parse(x.body));
const EXECUTORS = ["/functions/v1/cex-proxy", "/functions/v1/swap", "/functions/v1/hyperliquid", "/functions/v1/agent-jobs", "/functions/v1/pacifica", "/functions/v1/polymarket-proxy", "/functions/v1/launchpads"];
const executorHits = (c: Cell) => c.calls.filter((x) => EXECUTORS.some((e) => x.url.includes(e) && !x.url.includes("-market")));
const APP = "https://www.jw3.ai";

/* ── registry parity ────────────────────────────────────────────────────── */

/** Chat tools with no MCP surface, on purpose (see tools.ts PROPOSE SURFACE MAP). */
const CHAT_ONLY = new Set(["propose_trade_setup"]);
/** Chat tool → its MCP name where they differ (propose_watch: MCP saves the watch directly, notify-only). */
const MCP_NAME: Record<string, string> = { consult_jev: "analyze_market", propose_watch: "create_watch" };
/** agent-chat/index.ts SERVER_TOOLS (server-executed reads). */
const CHAT_SERVER_READS = ["read_live_datum", "list_connections", "read_venue_balances", "consult_jev", "read_diary_day", "read_risk_limits", "read_news_brief", "get_insights", "read_launchpads", "read_rwa", "read_user_profile", "compare_execution", "read_closed_pnl", "list_fills"];

Deno.test("parity: every chat proposal / navigate tool and every chat read has an MCP tool", () => {
  const missing: string[] = [];
  for (const d of chatDefs) {
    const n = d.function.name;
    if (CHAT_ONLY.has(n)) continue;
    if (!byName(MCP_NAME[n] ?? n)) missing.push(n);
  }
  for (const n of CHAT_SERVER_READS) if (!byName(MCP_NAME[n] ?? n)) missing.push(n);
  assert.deepEqual(missing, [], `chat tools with no MCP surface: ${missing.join(", ")}`);
});

Deno.test("parity: card schemas ARE the chat objects (JEV cards add a required jev_verdict); all never-auto", () => {
  for (const name of CHAT_CARD_NAMES) {
    const t = byName(name)!;
    assert.ok(t, name);
    // MCP never auto-executes a card (the harness's live path is execute_trade
    // behind trade:execute + YOLO). In the app every card is never-auto except
    // propose_trade_cex, J's one bounded auto-execute card (same caps).
    assert.ok(
      NEVER_AUTO_EXECUTE.has(name) || (name === "propose_trade_cex" && AUTO_EXECUTE_ELIGIBLE.has(name)),
      `${name} must be classified in the app's auto-eligibility sets`,
    );
    assert.ok(t.description.startsWith("APPROVAL CARD ONLY"), name);
    assert.equal(t.annotations.readOnlyHint, false);
    assert.equal(t.annotations.destructiveHint, false);
    const chat = chatDefs.find((d) => d.function.name === name);
    if (!chat) continue; // cycle-2 cards live outside actionTools' first block; c2-parity_test pins them
    if (JEV_REQUIRED_CARDS.has(name)) {
      const props = t.inputSchema.properties as Record<string, unknown>;
      for (const [k, v] of Object.entries(chat.function.parameters.properties as Record<string, unknown>)) assert.equal(props[k], v, `${name}.${k}`);
      assert.ok("jev_verdict" in props);
      assert.ok((t.inputSchema.required as string[]).includes("jev_verdict"));
    } else {
      assert.equal(t.inputSchema, chat.function.parameters, `${name} schema must be the chat object`);
    }
  }
  assert.equal(byName("read_launchpads")!.inputSchema, READ_LAUNCHPADS_PARAMETERS);
});

Deno.test("parity: allowlists derive from the shared registries", () => {
  assert.equal(MCP_CEX_VENUES, CEX_VENUES, "CEX allowlist IS _shared/venues.ts CEX_VENUES");
  for (const v of PERPS_MARKET_VENUES) assert.deepEqual(validateMarketVenue(v), { ok: true, venue: v, perps: true });
  for (const v of CEX_VENUES) assert.deepEqual(validateMarketVenue(v), { ok: true, venue: v, perps: false });
  for (const [alias, venue] of [["hl", "hyperliquid"], ["HL", "hyperliquid"], ["dydx-v4", "dydx"], ["asterdex", "aster"], ["Pacifica", "pacifica"]]) {
    assert.deepEqual(validateMarketVenue(alias), { ok: true, venue, perps: true }, alias);
  }
  assert.deepEqual(validateMarketVenue(undefined), { ok: true, venue: "hyperliquid", perps: true }, "omitted = hyperliquid (agent-chat default)");
  for (const bad of ["ftx", "polymarket", "x".repeat(40), "binance;drop"]) assert.equal(validateMarketVenue(bad).ok, false, bad);
  for (const v of [...CEX_VENUES, ...PERPS_VENUES]) assert.equal(validateTradeVenue(v).ok, true, v);
  assert.deepEqual(validateTradeVenue("hl"), { ok: true, venue: "hyperliquid" });
  assert.equal(validateTradeVenue("ftx").ok, false);
  for (const v of agentPredictionVenueIds()) assert.equal(validatePredictionVenue(v).ok, true, v);
  assert.equal(validatePredictionVenue("all").ok, false, "all is a read scope, not a proposal venue");
  assert.equal(validatePredictionVenue("all", { allowAll: true }).ok, true);
  assert.equal(validatePredictionVenue("kalshi", { allowAll: true }).ok, false);
  for (const c of ["ethereum", "base", "monad", "megaeth", "solana", "ton", "tron", "btc"]) assert.ok(MCP_CARD_CHAINS.includes(c), c);
});

Deno.test("parity: central schema check accepts nullable required fields, still rejects bad types", () => {
  const schema = byName("propose_trade_cex")!.inputSchema;
  const args = { exchange: "binance", pair: "BTC/USDT", side: "buy", order_type: "market", amount: "0.01", price: null, market: "spot", rationale: "r", jev_verdict: "v" };
  assert.equal(validateArgsAgainstSchema(schema, args), null);
  assert.equal(validateArgsAgainstSchema(schema, { ...args, price: 5 }), "price must be a string");
  assert.equal(validateArgsAgainstSchema(schema, { ...args, side: "hold" }), "side has an unsupported value");
  assert.equal(validateArgsAgainstSchema(byName("propose_bracket")!.inputSchema, { exchange: null }), "missing required field: exchange");
});

Deno.test("parity: cardRefError refuses unknown venues / chains / malformed tokens", () => {
  assert.match(cardRefError("propose_trade_cex", { exchange: "ftx" })!, /exchange: unknown venue: ftx/);
  assert.match(cardRefError("propose_transfer", { dest_exchange: "ftx" })!, /dest_exchange/);
  assert.match(cardRefError("propose_swap", { chain: "fakechain" })!, /unknown chain fakechain/);
  assert.match(cardRefError("propose_bridge", { from_chain: "base", to_chain: "nope" })!, /to_chain/);
  assert.match(cardRefError("propose_swap", { chain: "base", to_token: "<script>" })!, /to_token has bad shape/);
  assert.match(cardRefError("propose_trade_perps", { market: "ETH USD!" })!, /market/);
  assert.equal(cardRefError("propose_swap", { chain: "Bitcoin", to_chain: "solana", from_token: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", to_token: "SOL" }), null);
  assert.equal(cardRefError("propose_close_position", { venue: "perps", exchange: null, pair: "BTC-USD" }), null);
});

Deno.test("parity: onlyOnchainPerpsVenue keeps one venue's rows, legs and gaps (errors stay unknown)", () => {
  const read = {
    kind: "positions", venues: [],
    onchainPerps: {
      positions: [{ venue: "hyperliquid", coin: "BTC" }, { venue: "dydx", coin: "ETH" }],
      venues: [{ venue: "hyperliquid", state: "ok" }, { venue: "dydx", state: "ok" }],
      gaps: ["dydx 0xabc: timeout", "hyperliquid 0xdef: 500"],
      observedAt: "t",
    },
  };
  const out = onlyOnchainPerpsVenue(read, "dydx") as { venue: string; onchainPerps: { positions: unknown[]; venues: unknown[]; gaps: string[] } };
  assert.equal(out.venue, "dydx");
  assert.deepEqual(out.onchainPerps.positions, [{ venue: "dydx", coin: "ETH" }]);
  assert.deepEqual(out.onchainPerps.gaps, ["dydx 0xabc: timeout"]);
  const failed = onlyOnchainPerpsVenue({ kind: "positions", onchainPerps: { error: "down" } }, "hyperliquid");
  assert.deepEqual((failed as { onchainPerps: unknown }).onchainPerps, { error: "down" });
});

/* ── reads through the handler ──────────────────────────────────────────── */

Deno.test("parity: read_live_datum market reads perps venues (aliases, default hyperliquid), never cex-proxy", async () => {
  for (const exchange of ["hyperliquid", "hl", undefined]) {
    const c = await call("read_live_datum", { kind: "market", symbol: "BTC", ...(exchange ? { exchange } : {}) });
    assert.equal(c.isError, false, `${exchange}: ${c.text}`);
    assert.equal(c.payload.exchange, "hyperliquid");
    assert.equal(c.payload.markPx, 100000);
    assert.equal((c.payload.funding as { hourlyPct: number }).hourlyPct, 0.01);
    assert.ok(c.calls.some((x) => x.url.endsWith("/functions/v1/hyperliquid-market")));
    assert.equal(c.calls.filter((x) => x.url.includes("/functions/v1/cex-proxy")).length, 0);
  }
  const dydx = await call("read_live_datum", { kind: "market", exchange: "dydx-v4", symbol: "ETH-USD" });
  assert.equal(dydx.isError, false, dydx.text);
  assert.equal(dydx.payload.exchange, "dydx");
  assert.equal(dydx.payload.markPx, 3000);
  const bad = await call("read_live_datum", { kind: "market", exchange: "ftx", symbol: "BTC" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /^validation: read_live_datum market: unknown venue: ftx/);
  assert.equal(bad.calls.filter((x) => x.url.includes("/functions/v1/")).length, 0, "nothing fanned out");
});

Deno.test("parity: positions / balances narrowed to a perps venue read that venue, not a CEX connection", async () => {
  const pos = await call("read_live_datum", { kind: "positions", exchange: "hl" });
  assert.equal(pos.isError, false, pos.text);
  assert.equal(pos.payload.venue, "hyperliquid");
  assert.ok("onchainPerps" in pos.payload);
  assert.equal(pos.calls.filter((x) => x.url.includes("/functions/v1/cex-proxy")).length, 0);
  const bal = await call("read_live_datum", { kind: "balances", exchange: "polymarket" });
  assert.equal(bal.isError, false, bal.text);
  assert.equal(bal.calls.filter((x) => x.url.includes("/functions/v1/cex-proxy")).length, 0);
  const cex = await call("read_live_datum", { kind: "positions", exchange: "kucoin" });
  assert.equal(cex.isError, false, cex.text);
  assert.ok(!("onchainPerps" in cex.payload), "a CEX-filtered read stays CEX-only");
  const bad = await call("read_live_datum", { kind: "positions", exchange: "ftx" });
  assert.match(bad.text, /^validation: read_live_datum positions: unknown venue: ftx/);
});

Deno.test("parity: predictions reads accept every chat venue (HIP-4) and refuse unknown ones", async () => {
  const hip = await call("read_live_datum", { kind: "predictions", venue: "hl-hip4" });
  assert.equal(hip.isError, false, hip.text);
  assert.ok(hip.calls.some((x) => new URL(x.url).pathname.endsWith("/functions/v1/hyperliquid-market") && x.body.includes("outcomes")));
  const bad = await call("read_live_datum", { kind: "predictions", venue: "kalshi" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /^validation: predictions venue must be polymarket\|opinion\|hl-hip4/);
});

Deno.test("parity: analyze_market family=prediction grounds server-side when no snapshot.market", async () => {
  const noSym = await call("analyze_market", { family: "prediction", venue: "hl-hip4" });
  assert.match(noSym.text, /^validation: analyze_market family=prediction needs snapshot\.market\+brief \(prediction\) or venue \+ symbol/);
  const badVenue = await call("analyze_market", { family: "prediction", venue: "kalshi", symbol: "x" });
  assert.match(badVenue.text, /^validation: analyze_market family=prediction venue must be/);
  // Outcome board is empty in the stub: grounding fails closed, labelled.
  const ground = await call("analyze_market", { family: "prediction", venue: "hl-hip4", symbol: "o123" });
  assert.equal(ground.isError, true);
  assert.match(ground.text, /^upstream: prediction grounding failed/);
  assert.ok(ground.calls.some((x) => new URL(x.url).pathname.endsWith("/functions/v1/hyperliquid-market")), "the server fetched the market itself");
});

Deno.test("parity: read_launchpads serves the shared chat reader with its own bucket", async () => {
  const c = await call("read_launchpads", { mode: "briefing" });
  assert.equal(c.isError, false, c.text);
  assert.ok(c.calls.some((x) => x.url.includes("/functions/v1/launchpads?action=feed")));
  const rl = c.calls.filter((x) => x.url.endsWith("/rest/v1/rpc/check_and_log_rate_limit")).map((x) => JSON.parse(x.body)._bucket);
  assert.ok(rl.includes("mcp-server:read_launchpads"), rl.join(","));
  const bad = await call("read_launchpads", { mode: "token", token: "nope" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /^validation: token must be/);
  const badMode = await call("read_launchpads", { mode: "everything" });
  assert.match(badMode.rpcError, /Invalid params/);
});

/* ── proposal venue widening ────────────────────────────────────────────── */

Deno.test("parity: propose_trade accepts a perps venue; propose_predict_market accepts HIP-4", async () => {
  const perps = await call("propose_trade", { pair: "BTC-USD", side: "long", entry: 100000, stop: 95000, venue: "hl" });
  assert.equal(perps.isError, false, perps.text);
  assert.equal(analysisWrites(perps)[0].indicators.venue, "hyperliquid");
  const bad = await call("propose_trade", { pair: "BTC/USDT", side: "buy", entry: 1, stop: 0.5, venue: "ftx" });
  assert.match(bad.text, /^validation: propose_trade: unknown venue: ftx/);
  const hip = await call("propose_predict_market", { market_id: "o123", side: "yes", venue: "hl-hip4", jev_verdict: "edge", rationale: "r" });
  assert.equal(hip.isError, false, hip.text);
  assert.equal(analysisWrites(hip)[0].indicators.venue, "hl-hip4");
  assert.equal(executorHits(hip).length, 0);
  const kalshi = await call("propose_predict_market", { market_id: "o123", side: "yes", venue: "kalshi", jev_verdict: "edge", rationale: "r" });
  assert.ok(kalshi.rpcError || kalshi.isError);
});

/* ── parity approval cards ──────────────────────────────────────────────── */

const LP_TOKEN = PINNED_TOKEN_IDS[0]!;
const q = (s: string) => s; // readability: expected URLs are literal app landings
const CARDS: Array<{ name: string; args: Record<string, unknown>; type: string; link: string }> = [
  {
    name: "propose_swap", type: "swap",
    args: { chain: "base", from_token: "USDC", to_token: "ETH", amount: "100", rationale: "rotate" },
    link: q("/dashboard/swaps?tab=swap&amount=100&from=USDC&to=ETH&chain=base"),
  },
  {
    name: "propose_bridge", type: "bridge",
    args: { from_chain: "arbitrum", to_chain: "base", from_token: "USDC", to_token: "USDC", amount: "50", rationale: "move" },
    link: q("/dashboard/swaps?tab=swap&amount=50&from=USDC&to=USDC&chain=arbitrum&to_chain=base"),
  },
  {
    name: "propose_trade_cex", type: "trade_cex",
    args: { exchange: "binance", pair: "BTC/USDT", side: "buy", order_type: "market", amount: "0.01", price: null, market: "spot", rationale: "r", jev_verdict: "long bias 0.62" },
    link: q("/dashboard/trading?mode=cex&symbol=BTC%2FUSDT&pair=BTC%2FUSDT&venue=binance&side=buy&amount=0.01&orderType=market&market=spot"),
  },
  {
    name: "propose_trade_perps", type: "trade_perps",
    args: { venue: "hyperliquid", market: "ETH-USD", side: "long", order_type: "limit", size: "0.5", price: "3000", leverage: 3, stop_price: 2800, rationale: "r", jev_verdict: "long" },
    link: q("/dashboard/trading?mode=dex&venue=hyperliquid&market=ETH-USD&symbol=ETH-USD&side=long&size=0.5&price=3000&orderType=limit&leverage=3&stop=2800"),
  },
  {
    name: "propose_limit_order", type: "limit_order",
    args: { venue: "aster", pair: "BTC-USD", side: "sell", price: "70000", amount: "0.1", rationale: "r" },
    link: q("/dashboard/trading?mode=dex&venue=aster&market=BTC-USD&symbol=BTC-USD&side=sell&size=0.1&price=70000&orderType=limit"),
  },
  {
    name: "propose_limit_order", type: "limit_order",
    args: { venue: "kucoin", pair: "BTC/USDT", side: "buy", price: "60000", amount: "0.01", rationale: "r" },
    link: q("/dashboard/trading?mode=cex&symbol=BTC%2FUSDT&pair=BTC%2FUSDT&venue=kucoin&side=buy&amount=0.01&price=60000&orderType=limit"),
  },
  {
    name: "propose_cancel_order", type: "cancel_order",
    args: { exchange_order_id: "6512345", connectionId: "conn-kucoin-1", pair: "BTC/USDT", rationale: "stale" },
    link: q("/dashboard/trading?mode=cex&symbol=BTC%2FUSDT&pair=BTC%2FUSDT"),
  },
  {
    name: "propose_transfer", type: "transfer",
    args: { source_wallet_chain: "base", dest_exchange: "binance", asset: "USDC", network: "BASE", amount: "100", rationale: "fund" },
    link: q("/dashboard/portfolio?tab=wallets&transferExchange=binance"),
  },
  {
    name: "propose_close_position", type: "close_position",
    args: { venue: "cex", exchange: "bybit", pair: "ETH/USDT", side: "long", amount: "all", limit_price: null, rationale: "flat" },
    link: q("/dashboard/trading?mode=cex&symbol=ETH%2FUSDT&pair=ETH%2FUSDT&venue=bybit&manage=1"),
  },
  {
    name: "propose_close_position", type: "close_position",
    args: { venue: "perps", exchange: null, pair: "BTC-USD", side: "short", amount: "all", limit_price: null, rationale: "flat" },
    link: q("/dashboard/trading?mode=cex&symbol=BTC-USD&pair=BTC-USD&manage=1"),
  },
  {
    name: "propose_reduce_position", type: "reduce_position",
    args: { venue: "cex", exchange: "okx", pair: "BTC/USDT", side: "long", fraction: 0.25, limit_price: null, rationale: "trim" },
    link: q("/dashboard/trading?mode=cex&symbol=BTC%2FUSDT&pair=BTC%2FUSDT&venue=okx&manage=1"),
  },
  {
    name: "propose_move_stop_be", type: "move_stop_be",
    args: { exchange: "okx", pair: "BTC/USDT", side: "sell", new_trigger_price: 65000, rationale: "lock" },
    link: q("/dashboard/trading?mode=cex&symbol=BTC%2FUSDT&pair=BTC%2FUSDT&venue=okx&manage=1"),
  },
  {
    name: "propose_set_exits", type: "set_exits",
    args: { exchange: "binance", pair: "BTC/USDT", side: "long", slPrice: 60000, rationale: "protect" },
    link: q("/dashboard/trading?mode=cex&symbol=BTC%2FUSDT&pair=BTC%2FUSDT&venue=binance&manage=1&positionSide=long"),
  },
  {
    name: "propose_connect", type: "analytics",
    args: { kind: "exchange", venue: "kraken", reason: "no keys yet" },
    link: q("/dashboard/settings"),
  },
  {
    name: "propose_connect", type: "analytics",
    args: { kind: "wallet", venue: "hyperliquid" },
    link: q("/dashboard/trading?mode=dex&venue=hyperliquid"),
  },
  {
    name: "propose_launchpad_action", type: "launchpad_trade",
    args: { action: "buy", token: LP_TOKEN, amount: 0.5, rationale: "momentum" },
    link: launchpadDeepLink({ token: LP_TOKEN, side: "buy", amount: 0.5 }),
  },
  {
    name: "navigate_trading", type: "navigate",
    args: { mode: "dex", symbol: "BTC-USD" },
    link: q("/dashboard/trading?mode=dex&symbol=BTC-USD"),
  },
];

Deno.test("parity: every parity card records the chat action_type + the app landing, never an executor", async () => {
  const covered = new Set<string>();
  for (const card of CARDS) {
    const c = await call(card.name, card.args);
    assert.equal(c.isError, false, `${card.name}: ${c.text || c.rpcError}`);
    assert.equal(c.payload.status, "proposed", card.name);
    assert.equal(c.payload.action_type, card.type, card.name);
    assert.equal(c.payload.deep_link, APP + card.link, card.name);
    const rows = actionWrites(c);
    assert.equal(rows.length, 1, card.name);
    assert.equal(rows[0].action_type, CHAT_CARD_ACTION_TYPE[card.name as keyof typeof CHAT_CARD_ACTION_TYPE]);
    assert.equal(rows[0].status, "proposed");
    assert.equal(rows[0].params.tool, card.name);
    assert.ok(!("jev_verdict" in rows[0].params.args), `${card.name}: jev_verdict never rides the card args`);
    assert.equal(executorHits(c).length, 0, `${card.name} reached an executor`);
    // The pure builder agrees with the handler.
    const { jev_verdict: _j, ...cardArgs } = card.args;
    assert.equal(parityCardPath(card.name, cardArgs), card.link);
    covered.add(card.name);
  }
  const parity = CHAT_CARD_NAMES.filter((n) => !["propose_rwa_trade", "propose_twap", "propose_dca", "propose_schedule", "propose_strategy_plan"].includes(n));
  assert.deepEqual([...covered].sort(), [...parity].sort(), "every parity card has a fixture here");
});

Deno.test("parity: JEV cards need jev_verdict; it is recorded on the Diary row, not the card", async () => {
  const base = CARDS.find((c) => c.name === "propose_trade_cex")!.args;
  const { jev_verdict: _j, ...noJev } = base;
  const refused = await call("propose_trade_cex", noJev);
  assert.ok(refused.rpcError.includes("missing required field: jev_verdict") || /needs jev_verdict/.test(refused.text), refused.text || refused.rpcError);
  assert.equal(actionWrites(refused).length, 0);
  const blank = await call("propose_trade_cex", { ...noJev, jev_verdict: "   " });
  assert.match(blank.text, /^validation: propose_trade_cex needs jev_verdict/);
  const ok = await call("propose_trade_cex", base);
  assert.equal(analysisWrites(ok)[0].indicators.jev_verdict, "long bias 0.62");
});

Deno.test("parity: cards refuse what the chat refuses + unknown refs, writing nothing", async () => {
  const swap = CARDS[0]!.args;
  const cex = CARDS.find((c) => c.name === "propose_trade_cex")!.args;
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["propose_swap", { ...swap, chain: "fakechain" }, /unknown chain fakechain/],
    ["propose_swap", { ...swap, amount: "-5" }, /^validation: /],
    ["propose_trade_cex", { ...cex, exchange: "ftx" }, /unknown venue: ftx/],
    ["propose_trade_cex", { ...cex, order_type: "limit", price: null }, /order_type=limit requires a positive price/],
    ["propose_trade_perps", { ...CARDS[3]!.args, leverage: 500 }, /^validation: .*leverage/],
    ["propose_transfer", { ...CARDS[7]!.args, dest_exchange: "ftx" }, /dest_exchange/],
    ["propose_set_exits", { exchange: "binance", pair: "BTC/USDT", side: "long", rationale: "r" }, /needs slPrice or tpPrice/],
    ["propose_cancel_order", { exchange_order_id: "none", connectionId: "conn-kucoin-1", pair: "BTC/USDT", rationale: "r" }, /placeholder/],
    ["propose_launchpad_action", { action: "buy", token: "nope", amount: 0.5, rationale: "r" }, /^validation: propose_launchpad_action/],
  ];
  for (const [name, args, re] of cases) {
    const c = await call(name, args);
    assert.ok(c.isError || c.rpcError, `${name} ${JSON.stringify(args)} must be refused`);
    assert.match(c.text || c.rpcError, re, `${name}: ${c.text || c.rpcError}`);
    assert.equal(actionWrites(c).length, 0, `${name} wrote a row on a refusal`);
  }
});

Deno.test("parity: parity cards need trade:propose on a PAT (mcp:read alone writes nothing)", async () => {
  const c = await call("propose_swap", CARDS[0]!.args, ["mcp:read"]);
  assert.equal(c.isError, true);
  assert.match(c.text, /^auth: propose_swap needs the trade:propose scope/);
  assert.equal(actionWrites(c).length, 0);
});

Deno.test("parity: a strategy plan leg on a parity card gets its own landing", async () => {
  const plan = {
    template: "hedge", goal: "Hedge ETH", thesis: "t", risks: "r", exit_plan: "e", rationale: "why",
    legs: [{ tool: "propose_trade_perps", args: { venue: "hyperliquid", market: "ETH-USD", side: "short", order_type: "market", size: "0.5", price: null, rationale: "hedge" } }],
  };
  const c = await call("propose_strategy_plan", plan);
  assert.equal(c.isError, false, c.text);
  const legs = c.payload.legs as Array<{ tool: string; deep_link: string | null }>;
  assert.equal(legs[0]!.deep_link, `${APP}/dashboard/trading?mode=dex&venue=hyperliquid&market=ETH-USD&symbol=ETH-USD&side=short&size=0.5&orderType=market`);
});

Deno.test("parity: restore Deno.serve", () => {
  Object.defineProperty(Deno, "serve", { configurable: true, writable: true, value: realServe });
});
