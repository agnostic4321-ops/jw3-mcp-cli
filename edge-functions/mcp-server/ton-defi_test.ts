/**
 * ton-defi_test — STON.fi (TON) liquidity + farms over MCP, driven through the
 * REAL index.ts handler (Deno.serve captured, only fetch stubbed):
 *
 *   - read_ton_defi pools / pool read the public STON.fi API, label pools the
 *     in-app sheet would refuse, and keep units honest (fee and apr in %);
 *   - read_ton_defi positions goes through the chat's onchain reader and says
 *     so when no TON wallet is linked;
 *   - propose_ton_liquidity / propose_ton_farm check the pool live, write ONE
 *     proposed agent_action_log row (invest / exit_invest) + a feed row, return
 *     the Portfolio deep link, and never reach the ton-defi builder or any
 *     executor; refusals write nothing.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/ton-defi_test.ts
 */
import { strict as assert } from "node:assert";
import { TON_NATIVE_ADDRESS } from "../_shared/stonfi-api.ts";
import { QUOTE_TOKEN_ADDRESSES } from "../_shared/chains.ts";
import { poolRefusal, tonCardShapeError, tonTokenAddress } from "./ton-defi.ts";
import { TOOLS } from "./tools.ts";

type Handler = (req: Request) => Promise<Response>;
let handler: Handler | null = null;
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

const USDT = QUOTE_TOKEN_ADDRESSES["ton"]!["USDT"]!;
const STON = QUOTE_TOKEN_ADDRESSES["ton"]!["STON"]!;
const POOL = "EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4";
const POOL_BAD = "EQAFtMZmka_ki1em2CeWcYKZiia5IHeHzs2c9ll4cmSAePdX";
const FARM = "EQCrq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq8Uk";
const GOOD_TAGS = ["pool:type:constant_product", "pool:liquidity:very_high", "pool:dex_major_version:2"];

const rawPool = (addr: string, over: Record<string, unknown> = {}) => ({
  address: addr, router_address: "EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3",
  token0_address: USDT, token1_address: TON_NATIVE_ADDRESS, lp_fee: "7", protocol_fee: "3",
  lp_total_supply_usd: "3784217.9", apy_7d: "0.184141247", volume_24h_usd: "1161755.5", lp_price_usd: "68.92",
  deprecated: false, tags: GOOD_TAGS, ...over,
});
const asset = (addr: string, symbol: string, decimals: number) => ({ contract_address: addr, symbol, decimals, kind: "Jetton", tags: ["asset:liquidity:very_high"], dex_price_usd: "1" });

type Call = { url: string; method: string; body: string };
type Posture = { scopes?: string[]; stonDown?: boolean; farms?: unknown[]; badPoolDeprecated?: boolean };
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let seq = 0;

function stub(p: Posture) {
  const calls: Call[] = [];
  const userId = `ton-u-${++seq}`;
  const answer = (input: unknown, init?: RequestInit): Response => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const url = new URL(raw);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: url.href, method, body });
    const path = url.pathname;
    if (url.host === "api.ston.fi") {
      if (p.stonDown) return jsonRes({ error: "down" }, 503);
      if (path === "/v1/pools/query") return jsonRes({ pool_list: [rawPool(POOL), rawPool(POOL_BAD, { tags: ["pool:dex_major_version:2", "pool:liquidity:low"] })] });
      if (path.startsWith("/v1/pools/by_market/")) return jsonRes({ pool_list: [rawPool(POOL)] });
      if (path === `/v1/pools/${POOL}`) return jsonRes({ pool: rawPool(POOL) });
      if (path === `/v1/pools/${POOL_BAD}`) return jsonRes({ pool: rawPool(POOL_BAD, { deprecated: true }) });
      if (path.startsWith("/v1/pools/")) return new Response("1010: Could not find pool state", { status: 400 });
      if (path.startsWith("/v1/farms/by_pool/")) return jsonRes({ farm_list: p.farms ?? [{ minter_address: FARM, pool_address: POOL, status: "operational", apy: "0.25", version: "v3", rewards: [{ address: STON }] }] });
      if (path === `/v1/assets/${USDT}`) return jsonRes({ asset: asset(USDT, "USD₮", 6) });
      if (path === `/v1/assets/${TON_NATIVE_ADDRESS}`) return jsonRes({ asset: { ...asset(TON_NATIVE_ADDRESS, "GRAM", 9), kind: "Ton" } });
      if (path === `/v1/assets/${STON}`) return jsonRes({ asset: asset(STON, "STON", 9) });
      return jsonRes({}, 404);
    }
    const headers = new Headers((init?.headers ?? {}) as HeadersInit);
    const wantsObject = (headers.get("accept") ?? "").includes("pgrst.object");
    const representation = (headers.get("prefer") ?? "").includes("return=representation");
    if (path.endsWith("/rest/v1/rpc/check_and_log_rate_limit")) return jsonRes({ ok: true, remaining: 60 });
    if (path.endsWith("/rest/v1/rpc/plan_current")) return jsonRes({ tier: "free" });
    if (path.includes("/rest/v1/mcp_tokens")) {
      if (method === "PATCH") return new Response(null, { status: 204 });
      const row = { user_id: userId, scopes: p.scopes ?? ["mcp:read", "trade:propose"], expires_at: null };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.includes("/rest/v1/agent_action_log") || path.includes("/rest/v1/agent_analyses")) {
      if (method === "POST") return representation ? jsonRes({ id: "row-1" }, 201) : new Response(null, { status: 201 });
      return jsonRes([]);
    }
    if (path.includes("/rest/v1/")) return wantsObject ? jsonRes(null) : jsonRes([]);
    return jsonRes({});
  };
  return { calls, fetch: ((input: unknown, init?: RequestInit) => Promise.resolve(answer(input, init))) as typeof fetch };
}

type Cell = { text: string; isError: boolean; payload: Record<string, unknown>; calls: Call[] };
async function call(p: Posture, tool: string, args: Record<string, unknown>): Promise<Cell> {
  if (!handler) throw new Error("index.ts did not call Deno.serve");
  const s = stub(p);
  const orig = globalThis.fetch;
  globalThis.fetch = s.fetch;
  try {
    const res = await handler(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer jw3_mcp_ton_test", "x-forwarded-for": "203.0.113.7" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }));
    const json = (await res.json()) as Record<string, unknown>;
    const result = (json.result ?? {}) as { content?: Array<{ text?: unknown }>; isError?: unknown };
    const text = String(result.content?.[0]?.text ?? (json.error as { message?: unknown } | undefined)?.message ?? "");
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(text); } catch { /* error text */ }
    return { text, isError: result.isError === true || !!json.error, payload, calls: s.calls };
  } finally {
    globalThis.fetch = orig;
  }
}
const actionWrites = (c: Cell) => c.calls.filter((x) => x.method === "POST" && x.url.includes("/rest/v1/agent_action_log")).map((x) => JSON.parse(x.body));
const EXEC = ["/functions/v1/ton-defi", "/functions/v1/swap", "/functions/v1/cex-proxy", "/functions/v1/hyperliquid"];
const executorHits = (c: Cell) => c.calls.filter((x) => EXEC.some((e) => x.url.includes(e)));

/* ── registry ── */

Deno.test("ton: the three tools are listed; cards are approval-only writes, the read is read-only", () => {
  const by = (n: string) => (TOOLS as Array<{ name: string; description: string; annotations: { readOnlyHint?: boolean } }>).find((t) => t.name === n);
  assert.equal(by("read_ton_defi")?.annotations.readOnlyHint, true);
  for (const n of ["propose_ton_liquidity", "propose_ton_farm"]) {
    assert.equal(by(n)?.annotations.readOnlyHint, false, n);
    assert.ok(by(n)!.description.startsWith("APPROVAL CARD ONLY"), n);
    assert.ok(by(n)!.description.includes("trade:propose"), n);
  }
});

/* ── pure helpers ── */

Deno.test("ton: token symbols resolve from the TON registry (GRAM = TON); unknown words do not", () => {
  assert.equal(tonTokenAddress("TON"), TON_NATIVE_ADDRESS);
  assert.equal(tonTokenAddress("gram"), TON_NATIVE_ADDRESS);
  assert.equal(tonTokenAddress("usdt"), USDT);
  assert.equal(tonTokenAddress(POOL), POOL);
  assert.equal(tonTokenAddress("PEPE"), null);
  assert.equal(tonTokenAddress(""), null);
});

Deno.test("ton: poolRefusal mirrors the in-app sheet's tag rules", () => {
  const a = { address: USDT, symbol: "USD₮", decimals: 6, priceUsd: 1, unsafe: false };
  const b = { address: TON_NATIVE_ADDRESS, symbol: "TON", decimals: 9, priceUsd: 3, unsafe: false };
  assert.equal(poolRefusal(rawPool(POOL), a, b), null);
  assert.match(poolRefusal(rawPool(POOL, { deprecated: true }), a, b)!, /deprecated/);
  assert.match(poolRefusal(rawPool(POOL, { tags: ["pool:dex_major_version:1", "pool:liquidity:high"] }), a, b)!, /v2/);
  assert.match(poolRefusal(rawPool(POOL, { tags: ["pool:dex_major_version:2", "pool:liquidity:low"] }), a, b)!, /too low/);
  assert.match(poolRefusal(rawPool(POOL, { lp_fee: "200", protocol_fee: "100" }), a, b)!, /fee 3%/);
  assert.match(poolRefusal(rawPool(POOL), { ...a, unsafe: true }, b)!, /unsafe/);
});

Deno.test("ton: card shape checks refuse before any network call", () => {
  const base = { pool: POOL, rationale: "r" };
  assert.equal(tonCardShapeError("propose_ton_liquidity", { ...base, action: "add", amount: "1.5", token: "TON" }), null);
  assert.match(tonCardShapeError("propose_ton_liquidity", { ...base, action: "add", amount: "0", token: "TON" })!, /positive/);
  assert.match(tonCardShapeError("propose_ton_liquidity", { ...base, action: "add", amount: "1e3", token: "TON" })!, /positive/);
  assert.match(tonCardShapeError("propose_ton_liquidity", { ...base, action: "add", amount: "1" })!, /token/);
  assert.equal(tonCardShapeError("propose_ton_liquidity", { ...base, action: "withdraw", amount: "max" }), null);
  assert.match(tonCardShapeError("propose_ton_liquidity", { ...base, action: "withdraw", amount: "max", token: "TON" })!, /no token/);
  assert.match(tonCardShapeError("propose_ton_liquidity", { ...base, pool: "not-an-address", action: "withdraw", amount: "1" })!, /pool/);
  assert.match(tonCardShapeError("propose_ton_liquidity", { pool: POOL, action: "withdraw", amount: "1", rationale: " " })!, /rationale/);
  assert.equal(tonCardShapeError("propose_ton_farm", { ...base, action: "stake" }), null);
  assert.match(tonCardShapeError("propose_ton_farm", { ...base, action: "claim", amount: "1" })!, /no amount/);
  assert.match(tonCardShapeError("propose_ton_farm", { ...base, action: "harvest" })!, /stake, unstake or claim/);
  assert.match(tonCardShapeError("propose_ton_farm", { ...base, action: "claim", farm: "x" })!, /farm/);
});

/* ── reads ── */

Deno.test("read_ton_defi pools: popular pools that take liquidity, units in %, GRAM shown as TON", async () => {
  const c = await call({}, "read_ton_defi", { mode: "pools", limit: 5 });
  assert.equal(c.isError, false, c.text);
  const pools = c.payload.pools as Array<Record<string, unknown>>;
  assert.equal(pools.length, 1, "the low-liquidity pool is not offered");
  assert.equal(pools[0].pair, "USD₮/TON");
  assert.equal(pools[0].feePct, 0.1);
  assert.equal(pools[0].apr, 18.4141);
  assert.equal(pools[0].takesLiquidity, true);
  assert.equal(executorHits(c).length, 0);
});

Deno.test("read_ton_defi pools by pair: symbols resolve to addresses for STON.fi's by_market read", async () => {
  const c = await call({}, "read_ton_defi", { mode: "pools", tokens: ["GRAM", "USDT"] });
  assert.equal(c.isError, false, c.text);
  const hit = c.calls.find((x) => x.url.includes("/v1/pools/by_market/"));
  assert.ok(hit && hit.url.includes(encodeURIComponent(TON_NATIVE_ADDRESS)) && hit.url.includes(encodeURIComponent(USDT)), hit?.url);
  const bad = await call({}, "read_ton_defi", { mode: "pools", tokens: ["TON", "NOPE"] });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /^validation:/);
});

Deno.test("read_ton_defi pool: one pool plus its operational farms; an unknown address is not_found", async () => {
  const c = await call({}, "read_ton_defi", { mode: "pool", pool: POOL });
  assert.equal(c.isError, false, c.text);
  const farms = c.payload.farms as Array<Record<string, unknown>>;
  assert.equal(farms.length, 1);
  assert.equal(farms[0].farm, FARM);
  assert.equal(farms[0].apr, 25);
  assert.deepEqual(farms[0].rewardSymbols, ["STON"]);
  const nf = await call({}, "read_ton_defi", { mode: "pool", pool: FARM });
  assert.match(nf.text, /^not_found:/);
});

Deno.test("read_ton_defi positions with no linked TON wallet says so (never an invented empty portfolio)", async () => {
  const c = await call({}, "read_ton_defi", {});
  assert.equal(c.isError, false, c.text);
  assert.deepEqual(c.payload.positions, []);
  assert.match(String(c.payload.note), /No TON wallet is linked/);
});

Deno.test("read_ton_defi: STON.fi down is an upstream error, never an empty list", async () => {
  const c = await call({ stonDown: true }, "read_ton_defi", { mode: "pools" });
  assert.equal(c.isError, true);
  assert.match(c.text, /^upstream:/);
});

/* ── cards ── */

Deno.test("propose_ton_liquidity add: one invest row with the card args, Portfolio deep link, no builder or executor", async () => {
  const c = await call({}, "propose_ton_liquidity", { action: "add", pool: POOL, amount: "1.5", token: "TON", rationale: "earn fees on a deep pool" });
  assert.equal(c.isError, false, c.text);
  const rows = actionWrites(c);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action_type, "invest");
  assert.equal(rows[0].status, "proposed");
  assert.equal(rows[0].params.tool, "propose_ton_liquidity");
  assert.equal(rows[0].params.args.side, "both");
  assert.equal(rows[0].params.args.pool_label, "USD₮/TON");
  assert.equal(c.payload.deep_link, `https://www.jw3.ai/dashboard/portfolio?ton_pool=${encodeURIComponent((c.payload.pool as { address: string }).address)}&ton_tab=add`);
  assert.match(String(c.payload.approve_in), /TON DeFi → USD₮\/TON → Add/);
  assert.equal(executorHits(c).length, 0);
});

Deno.test("propose_ton_liquidity refusals write nothing: unsafe pool, foreign token, unknown pool, STON.fi down", async () => {
  const cases: Array<[Posture, Record<string, unknown>, RegExp]> = [
    [{}, { action: "add", pool: POOL_BAD, amount: "1", token: "TON", rationale: "r" }, /^blocked: This pool is deprecated/],
    [{}, { action: "add", pool: POOL, amount: "1", token: "STON", rationale: "r" }, /^validation: token must be one of this pool's tokens \(USD₮ or TON\)/],
    [{}, { action: "withdraw", pool: FARM, amount: "max", rationale: "r" }, /^validation: not a STON.fi pool/],
    [{ stonDown: true }, { action: "withdraw", pool: POOL, amount: "max", rationale: "r" }, /^upstream:.*nothing was proposed/],
  ];
  for (const [p, args, re] of cases) {
    const c = await call(p, "propose_ton_liquidity", args);
    assert.equal(c.isError, true, c.text);
    assert.match(c.text, re);
    assert.equal(actionWrites(c).length, 0, c.text);
  }
});

Deno.test("propose_ton_liquidity withdraw from a deprecated pool is still allowed (exits are never blocked)", async () => {
  const c = await call({}, "propose_ton_liquidity", { action: "withdraw", pool: POOL_BAD, amount: "max", rationale: "pool deprecated, take it out" });
  assert.equal(c.isError, false, c.text);
  assert.equal(actionWrites(c)[0].action_type, "exit_invest");
});

Deno.test("propose_ton_farm: stake defaults to max (invest); claim is exit_invest; no farm / foreign farm refused", async () => {
  const stake = await call({}, "propose_ton_farm", { action: "stake", pool: POOL, rationale: "farm the LP" });
  assert.match(String(stake.payload.deep_link), /\/dashboard\/portfolio\?ton_pool=[^&]+&ton_tab=farm$/);
  assert.equal(stake.isError, false, stake.text);
  assert.equal(actionWrites(stake)[0].action_type, "invest");
  assert.equal(actionWrites(stake)[0].params.args.amount, "max");
  const claim = await call({ farms: [] }, "propose_ton_farm", { action: "claim", pool: POOL, rationale: "take rewards" });
  assert.equal(claim.isError, false, claim.text);
  assert.equal(actionWrites(claim)[0].action_type, "exit_invest");
  const none = await call({ farms: [] }, "propose_ton_farm", { action: "stake", pool: POOL, rationale: "r" });
  assert.match(none.text, /^blocked: this pool has no operational farm/);
  assert.equal(actionWrites(none).length, 0);
  const foreign = await call({}, "propose_ton_farm", { action: "unstake", pool: POOL, farm: POOL_BAD, rationale: "r" });
  assert.match(foreign.text, /^validation: that farm is not an operational farm/);
  assert.equal(actionWrites(foreign).length, 0);
});

Deno.test("ton cards need trade:propose on a PAT; the read only needs mcp:read", async () => {
  const card = await call({ scopes: ["mcp:read"] }, "propose_ton_farm", { action: "claim", pool: POOL, rationale: "r" });
  assert.match(card.text, /^auth: propose_ton_farm needs the trade:propose scope/);
  assert.equal(actionWrites(card).length, 0);
  const read = await call({ scopes: ["mcp:read"] }, "read_ton_defi", { mode: "pool", pool: POOL });
  assert.equal(read.isError, false, read.text);
});
