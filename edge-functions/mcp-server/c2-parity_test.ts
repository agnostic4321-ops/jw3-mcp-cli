/**
 * c2-parity_test — cycle-2 MCP parity, driven through the REAL index.ts
 * handler (Deno.serve captured, only fetch stubbed):
 *
 *   - read_rwa / read_user_profile / compare_execution serve the shared chat
 *     readers (same args, same payload, labelled refusals);
 *   - unfiltered positions carry onchainPerps (withOnchainPerps), filtered
 *     reads do not;
 *   - propose_rwa_trade / propose_twap / propose_dca / propose_schedule /
 *     propose_strategy_plan validate with the chat's validateToolArgs, write
 *     ONE proposed agent_action_log row with the chat's action_type, return a
 *     deep link, and never reach an executor (cex-proxy, swap, hyperliquid);
 *   - the plan gate on advanced cards and the mcpRateX multiplier only bite
 *     when PLANS_MODE=enforce.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/c2-parity_test.ts
 */
import { strict as assert } from "node:assert";
import { RWA_ASSETS } from "../_shared/rwa-contract.ts";
import { COMPARE_EXECUTION_PARAMETERS } from "../agent-chat/compare-execution.ts";
import { proposeRwaTradeTool, READ_RWA_PARAMETERS } from "../agent-chat/rwa.ts";
import { proposeDcaTool, proposeScheduleTool, proposeTwapTool } from "../agent-chat/advanced-orders.ts";
import { proposeStrategyPlanTool } from "../agent-chat/strategy-plan.ts";
import { READ_USER_PROFILE_PARAMETERS } from "../agent-chat/user-profile.ts";
import { NEVER_AUTO_EXECUTE } from "../_shared/auto-eligibility.ts";
import {
  CHAT_CARD_NAMES,
  DEFAULT_TOOL_RATE_LIMIT,
  scaleRateLimit,
  toolRateLimitFor,
  TOOLS,
  twapDeepLink,
} from "./tools.ts";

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
type Posture = { scopes?: string[]; tier?: string; rwaStatus?: number };

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let userSeq = 0;
const TSLA = RWA_ASSETS.find((a) => a.id === "TSLA")!;

function snapshot() {
  return {
    v: 1,
    t: Date.now(),
    rv: "test",
    live: RWA_ASSETS.map((a) => ({
      id: a.id,
      refPx: a.id === "TSLA" ? 400 : null,
      chg24: a.id === "TSLA" ? 1.5 : null,
      refSource: null,
      spot: a.routes.map(() => (a.id === "TSLA" ? { px: 402, liqUsd: 1e6, vol24Usd: 5e6, mult: 1 } : { px: null, liqUsd: null, vol24Usd: null, mult: null })),
      perps: [],
      spark: null,
    })),
  };
}

function stub(p: Posture) {
  const calls: Call[] = [];
  const userId = `c2u-${++userSeq}`;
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
    if (path.endsWith("/rest/v1/rpc/plan_current")) return jsonRes({ tier: p.tier ?? "free" });
    if (path.includes("/rest/v1/mcp_tokens")) {
      if (method === "PATCH") return new Response(null, { status: 204 });
      const row = { user_id: userId, scopes: p.scopes ?? ["mcp:read", "trade:propose"], expires_at: null };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.includes("/rest/v1/exchange_connections")) {
      return jsonRes([{ id: "c1", exchange: "kucoin", label: "main", status: "active", markets: "spot,futures" }]);
    }
    if (path.includes("/rest/v1/agent_action_log") || path.includes("/rest/v1/agent_analyses")) {
      if (method === "POST") return representation ? jsonRes({ id: "row-1" }, 201) : new Response(null, { status: 201 });
      return jsonRes([]);
    }
    if (path.endsWith("/functions/v1/rwa")) return p.rwaStatus ? jsonRes({ error: "down" }, p.rwaStatus) : jsonRes(snapshot());
    if (path.endsWith("/functions/v1/cex-proxy")) {
      const action = String((JSON.parse(body || "{}") as { action?: unknown }).action ?? "");
      if (action === "positions") return jsonRes({ positions: [] });
      return jsonRes({ ok: true });
    }
    if (path.includes("/rest/v1/")) return wantsObject ? jsonRes(null) : jsonRes([]);
    return jsonRes({});
  };
  const fn = (input: unknown, init?: RequestInit) => Promise.resolve(answer(input, init));
  return { calls, fetch: fn as typeof fetch };
}

type Cell = { text: string; isError: boolean; rpcError: string; payload: Record<string, unknown>; calls: Call[] };

async function call(p: Posture, tool: string, args: Record<string, unknown>): Promise<Cell> {
  if (!handler) throw new Error("index.ts did not call Deno.serve");
  const s = stub(p);
  const orig = globalThis.fetch;
  globalThis.fetch = s.fetch;
  try {
    const res = await handler(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer jw3_mcp_c2_test", "x-forwarded-for": "203.0.113.9" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }));
    const json = (await res.json()) as Record<string, unknown>;
    const result = (json.result ?? {}) as { content?: Array<{ text?: unknown }>; isError?: unknown };
    const text = String(result.content?.[0]?.text ?? "");
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(text); } catch { /* error text */ }
    return {
      text,
      isError: result.isError === true,
      rpcError: String((json.error as { message?: unknown } | undefined)?.message ?? ""),
      payload,
      calls: s.calls,
    };
  } finally {
    globalThis.fetch = orig;
  }
}

const actionWrites = (c: Cell) =>
  c.calls.filter((x) => x.method === "POST" && x.url.includes("/rest/v1/agent_action_log")).map((x) => JSON.parse(x.body));
const EXECUTORS = ["/functions/v1/cex-proxy", "/functions/v1/swap", "/functions/v1/hyperliquid", "/functions/v1/agent-jobs"];
const executorHits = (c: Cell) => c.calls.filter((x) => EXECUTORS.some((e) => x.url.includes(e)));
const withPlans = async <T>(mode: string | null, fn: () => Promise<T>): Promise<T> => {
  if (mode == null) Deno.env.delete("PLANS_MODE");
  else Deno.env.set("PLANS_MODE", mode);
  try { return await fn(); } finally { Deno.env.delete("PLANS_MODE"); }
};

const TWAP = { venue: "hyperliquid", market: "ETH-USD", side: "long", size: "0.5", duration_minutes: 60, rationale: "spread the entry" };
const DCA = { input_token: "USDC", output_token: "SOL", total_amount: "500", orders: 5, interval: "week", rationale: "accumulate" };
const RWA = { asset: "TSLA", side: "buy", amount_usd: 100, rationale: "earnings drift" };

/* ── registry: same schemas as the chat, by reference ───────────────────── */

Deno.test("c2: new tools reuse the chat schemas by reference", () => {
  const byName = (n: string) => (TOOLS as Array<{ name: string; inputSchema: unknown; description: string; annotations: Record<string, unknown> }>).find((t) => t.name === n)!;
  assert.equal(byName("read_rwa").inputSchema, READ_RWA_PARAMETERS);
  assert.equal(byName("read_user_profile").inputSchema, READ_USER_PROFILE_PARAMETERS);
  assert.equal(byName("compare_execution").inputSchema, COMPARE_EXECUTION_PARAMETERS);
  const cards = [proposeRwaTradeTool, proposeTwapTool, proposeDcaTool, proposeScheduleTool, proposeStrategyPlanTool];
  // The cycle-2 subset of the card registry (parity cards: parity_test.ts).
  for (const c of cards) assert.ok((CHAT_CARD_NAMES as string[]).includes(c.function.name), c.function.name);
  for (const c of cards) {
    const t = byName(c.function.name);
    assert.equal(t.inputSchema, c.function.parameters, `${c.function.name} schema must be the chat object`);
    assert.ok(t.description.includes("APPROVAL CARD ONLY"), c.function.name);
    assert.ok(t.description.includes("trade:propose"), c.function.name);
    assert.equal(t.annotations.readOnlyHint, false);
    assert.equal(t.annotations.destructiveHint, false);
    // The app's never-auto list must cover every card MCP can propose.
    assert.ok(NEVER_AUTO_EXECUTE.has(c.function.name), `${c.function.name} must be NEVER_AUTO_EXECUTE in the app`);
  }
});

Deno.test("c2: heavy fan-outs get their own bucket; scaleRateLimit only ever raises", () => {
  for (const n of ["compare_execution", "read_user_profile"]) {
    const b = toolRateLimitFor(n, false);
    assert.notEqual(b.bucket, DEFAULT_TOOL_RATE_LIMIT.bucket);
    assert.ok(b.limit <= DEFAULT_TOOL_RATE_LIMIT.limit);
  }
  assert.equal(scaleRateLimit(DEFAULT_TOOL_RATE_LIMIT, 1), DEFAULT_TOOL_RATE_LIMIT);
  assert.equal(scaleRateLimit(DEFAULT_TOOL_RATE_LIMIT, 4).limit, 240);
  for (const bad of [0, 0.5, NaN, -2]) assert.equal(scaleRateLimit(DEFAULT_TOOL_RATE_LIMIT, bad).limit, 60);
});

Deno.test("c2: twapDeepLink matches the app's twapRoute landing", () => {
  assert.equal(
    twapDeepLink({ ...TWAP, randomize: true, reduce_only: true }),
    "/dashboard/trading?mode=dex&venue=hyperliquid&market=ETH-USD&symbol=ETH-USD&side=long&size=0.5&orderType=market&twap=60&twapRandom=1&reduceOnly=1",
  );
});

/* ── reads ──────────────────────────────────────────────────────────────── */

Deno.test("c2: read_rwa serves the shared board read", async () => {
  const c = await call({}, "read_rwa", { ids: ["TSLA"] });
  assert.equal(c.isError, false, c.text);
  const assets = c.payload.assets as Array<Record<string, unknown>>;
  assert.equal(assets[0]!.id, "TSLA");
  assert.equal(assets[0]!.refPx, 400);
  assert.equal((assets[0]!.best as Record<string, unknown>).px, 402);
  assert.ok(String(c.payload.disclaimer).includes("not shares"));
  assert.ok(c.calls.some((x) => x.url.includes("/functions/v1/rwa?rv=")), "reads the public rwa snapshot");
});

Deno.test("c2: read_rwa refusals are labelled (validation / upstream), never invented rows", async () => {
  const bad = await call({}, "read_rwa", { cls: "bond" });
  assert.ok(bad.rpcError || bad.text.startsWith("validation:"), bad.text || bad.rpcError);
  const unknown = await call({}, "read_rwa", { ids: ["NOPE"] });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /^validation: unknown RWA ids NOPE/);
  const down = await call({ rwaStatus: 503 }, "read_rwa", {});
  assert.equal(down.isError, true);
  assert.match(down.text, /^upstream: rwa data unavailable/);
});

Deno.test("c2: compare_execution validation passes through labelled", async () => {
  const c = await call({}, "compare_execution", { side: "buy", base: "ETH", size_usd: -5 });
  assert.equal(c.isError, true);
  assert.match(c.text, /^validation: compare_execution:/);
  assert.equal(executorHits(c).length, 0);
});

Deno.test("c2: read_user_profile answers the shared profile shape", async () => {
  const c = await call({}, "read_user_profile", {});
  assert.equal(c.isError, false, c.text);
  for (const k of ["observedAt", "risk", "connections", "equity", "exposure", "decisions", "flags", "gaps"]) {
    assert.ok(k in c.payload, `profile lacks ${k}`);
  }
});

Deno.test("c2: unfiltered positions carry onchainPerps; a filtered read does not", async () => {
  const all = await call({}, "read_live_datum", { kind: "positions" });
  assert.equal(all.isError, false, all.text);
  assert.ok("onchainPerps" in all.payload, `unfiltered positions must attach onchainPerps: ${all.text.slice(0, 200)}`);
  const one = await call({}, "read_live_datum", { kind: "positions", exchange: "kucoin" });
  assert.equal(one.isError, false, one.text);
  assert.ok(!("onchainPerps" in one.payload), "an exchange-filtered read stays CEX-only");
});

/* ── approval cards ─────────────────────────────────────────────────────── */

Deno.test("c2: propose_rwa_trade records a swap card and returns the rwaDeepLink URL", async () => {
  const c = await call({}, "propose_rwa_trade", RWA);
  assert.equal(c.isError, false, c.text);
  assert.equal(c.payload.deep_link, "https://www.jw3.ai/dashboard/rwa?a=TSLA&side=buy&amount=100");
  assert.equal(c.payload.status, "proposed");
  const rows = actionWrites(c);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action_type, "swap");
  assert.equal(rows[0].status, "proposed");
  assert.equal(rows[0].params.tool, "propose_rwa_trade");
  assert.equal(executorHits(c).length, 0, "a card never reaches an executor");
});

Deno.test("c2: propose_rwa_trade refuses what the chat refuses (rwaTradeError), writing nothing", async () => {
  for (const args of [{ ...RWA, asset: "NOPE" }, { ...RWA, amount: 1 }, { ...RWA, route: "bogus" }]) {
    const c = await call({}, "propose_rwa_trade", args);
    assert.equal(c.isError, true, JSON.stringify(args));
    assert.match(c.text, /^validation: /);
    assert.equal(actionWrites(c).length, 0);
  }
  assert.ok(TSLA.routes.length > 0);
});

Deno.test("c2: cards need trade:propose on a PAT", async () => {
  const c = await call({ scopes: ["mcp:read"] }, "propose_twap", TWAP);
  assert.equal(c.isError, true);
  assert.match(c.text, /^auth: propose_twap needs the trade:propose scope/);
  assert.equal(actionWrites(c).length, 0);
});

Deno.test("c2: propose_twap / propose_dca record the chat action types with their landings", async () => {
  const twap = await call({}, "propose_twap", TWAP);
  assert.equal(twap.isError, false, twap.text);
  assert.equal(actionWrites(twap)[0].action_type, "twap_bot");
  assert.ok(String(twap.payload.deep_link).startsWith("https://www.jw3.ai/dashboard/trading?mode=dex&venue=hyperliquid"));
  assert.ok(String(twap.payload.deep_link).includes("twap=60"));
  const dca = await call({}, "propose_dca", DCA);
  assert.equal(dca.isError, false, dca.text);
  assert.equal(actionWrites(dca)[0].action_type, "dca_bot");
  assert.equal(dca.payload.deep_link, "https://www.jw3.ai/dashboard/swaps?tab=swap&chain=solana&from=USDC&to=SOL&amount=100");
  for (const c of [twap, dca]) assert.equal(executorHits(c).length, 0);
});

Deno.test("c2: twap/dca venue rules come from advanced-orders.ts", async () => {
  const shortTwap = await call({}, "propose_twap", { ...TWAP, duration_minutes: 1 });
  assert.match(shortTwap.text, /^validation: .*duration_minutes/);
  const oneOrder = await call({}, "propose_dca", { ...DCA, orders: 1 });
  assert.match(oneOrder.text, /^validation: .*orders/);
  assert.equal(actionWrites(shortTwap).length + actionWrites(oneOrder).length, 0);
});

Deno.test("c2: propose_schedule validates its leg as a card and links it", async () => {
  const ok = await call({}, "propose_schedule", {
    title: "Weekly TSLA", kind: "dca", every_hours: 168, runs: 4, leg: { tool: "propose_rwa_trade", args: RWA }, rationale: "drip",
  });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(actionWrites(ok)[0].action_type, "advanced_order");
  assert.equal((ok.payload.legs as Array<{ deep_link: string }>)[0]!.deep_link, "https://www.jw3.ai/dashboard/rwa?a=TSLA&side=buy&amount=100");
  const bad = await call({}, "propose_schedule", {
    title: "x", every_hours: 24, runs: 2, leg: { tool: "propose_twap", args: { ...TWAP, duration_minutes: 1 } }, rationale: "r",
  });
  assert.match(bad.text, /^validation: .*leg/);
  assert.equal(actionWrites(bad).length, 0);
});

Deno.test("c2: propose_strategy_plan validates every leg and links each", async () => {
  const plan = {
    template: "hedge", goal: "Hedge TSLA", thesis: "t", risks: "r", exit_plan: "e", rationale: "why",
    legs: [{ tool: "propose_rwa_trade", args: RWA }, { tool: "propose_twap", args: { ...TWAP, side: "short" } }],
  };
  const ok = await call({}, "propose_strategy_plan", plan);
  assert.equal(ok.isError, false, ok.text);
  assert.equal(actionWrites(ok)[0].action_type, "save_strategy");
  const legs = ok.payload.legs as Array<{ tool: string; deep_link: string | null }>;
  assert.deepEqual(legs.map((l) => l.tool), ["propose_rwa_trade", "propose_twap"]);
  assert.ok(legs.every((l) => l.deep_link?.startsWith("https://www.jw3.ai/dashboard/")));
  const bad = await call({}, "propose_strategy_plan", { ...plan, legs: [{ tool: "propose_twap", args: { ...TWAP, size: "-1" } }] });
  assert.match(bad.text, /^validation: propose_strategy_plan: legs\[0\] \(propose_twap\)/);
  assert.equal(executorHits(ok).length + actionWrites(bad).length, 0);
});

/* ── plans: only PLANS_MODE=enforce changes anything ────────────────────── */

Deno.test("c2: the advanced-card plan gate bites only under enforce", async () => {
  const off = await withPlans(null, () => call({ tier: "free" }, "propose_twap", TWAP));
  assert.equal(off.isError, false, off.text);
  const shadow = await withPlans("shadow", () => call({ tier: "free" }, "propose_dca", DCA));
  assert.equal(shadow.isError, false, shadow.text);
  const enforcedFree = await withPlans("enforce", () => call({ tier: "free" }, "propose_twap", TWAP));
  assert.equal(enforcedFree.isError, true);
  // The app's pat.ts suspends scopes above the tier at resolve, so on main the
  // scope check refuses first; the plan gate is the second line of defence.
  assert.match(enforcedFree.text, /^(blocked: This card needs a paid JW3 plan|auth: propose_twap needs the trade:propose scope)/);
  assert.equal(actionWrites(enforcedFree).length, 0);
  const enforcedPro = await withPlans("enforce", () => call({ tier: "pro" }, "propose_twap", TWAP));
  assert.equal(enforcedPro.isError, false, enforcedPro.text);
  // Free harness tokens are read-only under enforce (PLAN_LIMITS.free.patScope = mcp:read):
  // even the ungated RWA card is refused by the scope, never written.
  const freePlan = await withPlans("enforce", () => call({ tier: "free" }, "propose_rwa_trade", RWA));
  assert.equal(freePlan.isError, true);
  assert.equal(actionWrites(freePlan).length, 0);
  const proRwa = await withPlans("enforce", () => call({ tier: "pro" }, "propose_rwa_trade", RWA));
  assert.equal(proRwa.isError, false, proRwa.text);
});

Deno.test("c2: mcpRateX multiplies the per-user budget only under enforce", async () => {
  const limitOf = (c: Cell) => {
    const rl = c.calls.filter((x) => x.url.endsWith("/rest/v1/rpc/check_and_log_rate_limit"))
      .map((x) => JSON.parse(x.body) as { _bucket: string; _limit: number })
      .find((b) => b._bucket === "mcp-server");
    return rl?._limit;
  };
  assert.equal(limitOf(await withPlans(null, () => call({ tier: "whale" }, "read_rwa", {}))), 60);
  assert.equal(limitOf(await withPlans("shadow", () => call({ tier: "whale" }, "read_rwa", {}))), 60);
  assert.equal(limitOf(await withPlans("enforce", () => call({ tier: "free" }, "read_rwa", {}))), 60);
  assert.equal(limitOf(await withPlans("enforce", () => call({ tier: "elite" }, "read_rwa", {}))), 120);
  assert.equal(limitOf(await withPlans("enforce", () => call({ tier: "whale" }, "read_rwa", {}))), 240);
  // Off reads no plan at all (no extra round trip on today's path).
  const off = await withPlans(null, () => call({ tier: "whale" }, "read_rwa", {}));
  assert.equal(off.calls.filter((x) => x.url.endsWith("/rpc/plan_current")).length, 0);
});

Deno.test("c2: restore Deno.serve", () => {
  Object.defineProperty(Deno, "serve", { configurable: true, writable: true, value: realServe });
});
