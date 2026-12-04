/**
 * watches_test — MCP create_watch / list_watches / cancel_watch through the
 * REAL index.ts handler (Deno.serve captured, only fetch stubbed), served by
 * agent-jobs' own handleWatchAction: same validation, Hyperliquid coin
 * resolution (k-markets ×1000), already-met notice (stored unarmed), plan cap,
 * locale, idempotency; trade:propose scope on PATs; never an executor.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/watches_test.ts
 */
import { strict as assert } from "node:assert";
import { __resetHlMidsCache } from "../_shared/hl-mids.ts";
import { WATCH_HARD_MAX_ACTIVE } from "../_shared/agent-watch-contract.ts";
import { TOOLS } from "./tools.ts";
import { watchActionBody } from "./watches.ts";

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
type Posture = { scopes?: string[]; active?: number; mids?: Record<string, string>; cancelHits?: number };
const jsonRes = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const WID = "11111111-2222-4333-8444-555555555555";

let userSeq = 0;
function stub(p: Posture) {
  const calls: Call[] = [];
  const userId = `watch-${++userSeq}`;
  const answer = (input: unknown, init?: RequestInit): Response => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const url = new URL(raw);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: url.href, method, body });
    const path = url.pathname;
    const headers = new Headers((init?.headers ?? {}) as HeadersInit);
    const wantsObject = (headers.get("accept") ?? "").includes("pgrst.object");
    if (url.host === "api.hyperliquid.xyz") return jsonRes(p.mids ?? { ETH: "3000", kPEPE: "0.012", BTC: "100000" });
    if (path.endsWith("/rest/v1/rpc/check_and_log_rate_limit")) return jsonRes({ ok: true, remaining: 60 });
    if (path.includes("/rest/v1/mcp_tokens")) {
      if (method === "PATCH") return new Response(null, { status: 204 });
      const row = { user_id: userId, scopes: p.scopes ?? ["mcp:read", "trade:propose"], expires_at: null };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.endsWith("/rest/v1/agent_watches")) {
      if (method === "HEAD") return new Response(null, { status: 200, headers: { "content-range": `*/${p.active ?? 0}` } });
      if (method === "POST") {
        const ins = JSON.parse(body || "{}");
        const row = { id: WID, state: "active", created_at: "t", fired_at: null, fired_value: null, ...(Array.isArray(ins) ? ins[0] : ins) };
        return wantsObject ? jsonRes(row, 201) : jsonRes([row], 201);
      }
      if (method === "PATCH") return jsonRes(Array.from({ length: p.cancelHits ?? 1 }, () => ({ id: WID })));
      if (url.searchParams.has("created_from")) return wantsObject ? jsonRes(null) : jsonRes([]);
      return wantsObject ? jsonRes(null) : jsonRes([{ id: WID, kind: "price_above", coin: "ETH", threshold: 3500, state: "active" }]);
    }
    if (path.endsWith("/rest/v1/agent_watch_prefs")) return new Response(null, { status: 201 });
    if (path.includes("/rest/v1/")) return wantsObject ? jsonRes(null) : jsonRes([]);
    return jsonRes({});
  };
  return { calls, fetch: ((input: unknown, init?: RequestInit) => Promise.resolve(answer(input, init))) as typeof fetch };
}

type Cell = { text: string; isError: boolean; rpcError: string; payload: Record<string, unknown>; calls: Call[] };

async function call(p: Posture, tool: string, args: Record<string, unknown>): Promise<Cell> {
  if (!handler) throw new Error("index.ts did not call Deno.serve");
  __resetHlMidsCache();
  const s = stub(p);
  const orig = globalThis.fetch;
  globalThis.fetch = s.fetch;
  try {
    const res = await handler(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer jw3_mcp_watch_test", "x-forwarded-for": "203.0.113.8" },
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

const inserts = (c: Cell) =>
  c.calls.filter((x) => x.method === "POST" && x.url.includes("/rest/v1/agent_watches")).map((x) => JSON.parse(x.body));
const EXECUTORS = ["/functions/v1/cex-proxy", "/functions/v1/hyperliquid", "/functions/v1/swap", "/functions/v1/pacifica"];
const executorHits = (c: Cell) => c.calls.filter((x) => EXECUTORS.some((e) => x.url.includes(e)));

Deno.test("watch: registry — create/cancel are DB writes, list is read-only, schema from propose_watch", () => {
  const byName = (n: string) => (TOOLS as Array<{ name: string; annotations: Record<string, unknown>; inputSchema: { properties: Record<string, unknown> } }>).find((t) => t.name === n)!;
  assert.equal(byName("create_watch").annotations.readOnlyHint, false);
  assert.equal(byName("cancel_watch").annotations.readOnlyHint, false);
  assert.equal(byName("list_watches").annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(byName("create_watch").inputSchema.properties).sort(), ["coin", "days", "idempotency_key", "kind", "locale", "note", "threshold"]);
});

Deno.test("watch: watchActionBody maps MCP args to agent-jobs actions", () => {
  assert.deepEqual(watchActionBody("list_watches", {}), { action: "watch_list", body: {} });
  assert.deepEqual(watchActionBody("cancel_watch", { id: WID }), { action: "watch_cancel", body: { id: WID } });
  assert.deepEqual(watchActionBody("create_watch", { kind: "price_above", coin: "ETH", threshold: 3500, idempotency_key: " k1 ", locale: "ru" }), {
    action: "watch_create",
    body: { watch: { kind: "price_above", coin: "ETH", threshold: 3500, days: undefined, note: undefined }, locale: "ru", createdFrom: "mcp:k1" },
  });
});

Deno.test("watch: create_watch saves an armed watch and never reaches an executor", async () => {
  const c = await call({}, "create_watch", { kind: "price_above", coin: "eth", threshold: 3500, note: "breakout" });
  assert.equal(c.isError, false, c.text || c.rpcError);
  assert.equal(c.payload.already_met, false);
  assert.ok(String(c.payload.disclaimer).includes("never places an order"));
  const row = inserts(c)[0];
  assert.equal(row.coin, "ETH");
  assert.equal(row.threshold, 3500);
  assert.equal(row.armed, true);
  assert.equal(row.note, "breakout");
  assert.equal(executorHits(c).length, 0);
});

Deno.test("watch: an already-met price condition is stored unarmed with a notice", async () => {
  const c = await call({}, "create_watch", { kind: "price_below", coin: "ETH", threshold: 3500 });
  assert.equal(c.isError, false, c.text);
  assert.equal(c.payload.already_met, true);
  assert.ok(typeof c.payload.notice === "string" && c.payload.notice.length > 0);
  assert.equal(inserts(c)[0].armed, false);
});

Deno.test("watch: PEPE resolves to kPEPE with the threshold ×1000 (notice); locale + idempotency ride along", async () => {
  const c = await call({}, "create_watch", { kind: "price_above", coin: "PEPE", threshold: 0.00002, locale: "ru", idempotency_key: "abc" });
  assert.equal(c.isError, false, c.text);
  const row = inserts(c)[0];
  assert.equal(row.coin, "kPEPE");
  assert.equal(row.threshold, 0.02);
  assert.equal(row.created_from, "mcp:abc");
  assert.ok(String(c.payload.notice).length > 0);
  assert.ok(c.calls.some((x) => x.url.includes("/rest/v1/agent_watch_prefs") && x.body.includes('"locale":"ru"')));
});

Deno.test("watch: refusals are labelled and write nothing", async () => {
  const cases: Array<[Posture, Record<string, unknown>, RegExp]> = [
    [{}, { kind: "price_above", coin: "NOPECOIN", threshold: 1 }, /^validation: NOPECOIN is not a Hyperliquid perps market/],
    [{}, { kind: "price_above", coin: "ETH", threshold: -1 }, /^validation: threshold must be a price > 0/],
    [{}, { kind: "price_above", coin: "ETH", threshold: 1, days: 999 }, /^validation: days must be/],
    [{ active: WATCH_HARD_MAX_ACTIVE }, { kind: "price_above", coin: "ETH", threshold: 3500 }, /^blocked: At most \d+ watches run at once/],
  ];
  for (const [p, args, re] of cases) {
    const c = await call(p, "create_watch", args);
    assert.equal(c.isError, true, JSON.stringify(args));
    assert.match(c.text, re);
    assert.equal(inserts(c).length, 0);
  }
  const badKind = await call({}, "create_watch", { kind: "buy", coin: "ETH" });
  assert.match(badKind.rpcError, /Invalid params/);
});

Deno.test("watch: create/cancel need trade:propose on a PAT; list needs only mcp:read", async () => {
  const create = await call({ scopes: ["mcp:read"] }, "create_watch", { kind: "price_above", coin: "ETH", threshold: 3500 });
  assert.match(create.text, /^auth: create_watch needs the trade:propose scope/);
  assert.equal(inserts(create).length, 0);
  const cancel = await call({ scopes: ["mcp:read"] }, "cancel_watch", { id: WID });
  assert.match(cancel.text, /^auth: cancel_watch needs the trade:propose scope/);
  const list = await call({ scopes: ["mcp:read"] }, "list_watches", {});
  assert.equal(list.isError, false, list.text);
  assert.equal((list.payload.watches as unknown[]).length, 1);
});

Deno.test("watch: cancel_watch cancels one active watch; bad / unknown ids are refused", async () => {
  const ok = await call({}, "cancel_watch", { id: WID });
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(ok.payload, { id: WID, state: "cancelled" });
  const bad = await call({}, "cancel_watch", { id: "nope" });
  assert.match(bad.text, /^validation: id must be a watch id/);
  const gone = await call({ cancelHits: 0 }, "cancel_watch", { id: WID });
  assert.match(gone.text, /^not_found: No active watch with that id/);
});

Deno.test("watch: restore Deno.serve", () => {
  Object.defineProperty(Deno, "serve", { configurable: true, writable: true, value: realServe });
});
