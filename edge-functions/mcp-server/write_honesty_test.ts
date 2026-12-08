/**
 * write_honesty_test — a 2xx from cex-proxy is not a fill (B4e-F4/F5, VKS15-F5).
 *
 * cex-proxy answers three different things with HTTP 200:
 *   * a real answer ({ok:true, orderId, …});
 *   * its outer-catch envelope {error, code:"upstream", fallback:true} — the
 *     venue call failed and the write may or may not have reached it;
 *   * a Bitget hedge close report {ok:false, reason:"close_shortfall", …} —
 *     the venue ACCEPTED an order and the leg is still open.
 *
 * Before this lane the MCP read only `.error`:
 *   * reserve.ts logged `status:"executed"` unconditionally after both legs;
 *   * every write tool answered `toolOk` for an error/ok:false body, i.e. a
 *     success result carrying a failure payload;
 *   * close_position wrote a Diary `closed` row for an ok:false close.
 *
 * This file drives the REAL index.ts handler (its `Deno.serve` captured, not
 * bound) with ONLY `fetch` stubbed, so every cell is the real tool's real
 * answer. The cells are:
 *
 *   S4a-3  all five venue writes answer isError for a non-empty error or
 *          ok:false, and stay a success result for a real answer;
 *   S4a-2  reserve_sweep: leg 1 failing never sends leg 2, leg 2 failing after
 *          leg 1 says the sweep is PARTIAL and where the funds are, and only a
 *          both-legs-clean sweep logs `executed` / writes the sweeps row;
 *   S4a-4  an ok:false / close_shortfall close is an error and writes no Diary
 *          `closed` row;
 *   S4a-5  a 499 / transport throw on a write says the outcome is UNKNOWN and
 *          sends the caller to check orders and positions — never "the order
 *          failed" / "nothing filled"; a 4xx refusal keeps its own message.
 */
import { strict as assert } from "node:assert";

/* ── the real handler, without binding a port ───────────────────────────── */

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

/* ── the transport seam ─────────────────────────────────────────────────── */

type Call = { url: string; method: string; body: string };
/** One scripted cex-proxy answer: an HTTP status + body, or a rejected fetch. */
type Answer = { status?: number; body?: unknown } | { reject: string };
type Script = Record<string, Answer[]>;

const DEFAULTS: Record<string, unknown> = {
  balancesAll: { accounts: { futures: [{ asset: "USDT", free: 100, total: 100 }] } },
  closePosition: { ok: true, orderId: "close-1" },
  cancelOrder: { ok: true, orderId: "cancel-1" },
  updatePositionExits: { ok: true, sl: true, tp: true },
  placeOrder: { ok: true, orderId: "order-1" },
  transferReserve: { dryRun: false, leg: "futures-to-main", currency: "USDT", amount: 90, venue: {} },
  ticker: { price: 100 },
  ohlcv: { candles: [] },
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubTransport(script: Script) {
  const calls: Call[] = [];
  const queues = new Map<string, Answer[]>();
  for (const [action, answers] of Object.entries(script)) queues.set(action, [...answers]);
  const fn = async (input: unknown, init?: RequestInit): Promise<Response> => {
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
    if (path.includes("/rest/v1/mcp_tokens")) {
      if (method === "PATCH") return new Response(null, { status: 204 });
      const row = { user_id: "u1", scopes: ["mcp:read", "trade:execute"], expires_at: null };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.includes("/rest/v1/risk_limits")) {
      const row = {
        autonomy_level: "full",
        kill_switch_enabled: false,
        circuit_breaker_enabled: false,
        circuit_breaker_tripped_at: null,
      };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.includes("/rest/v1/exchange_connections")) {
      return jsonRes([{ id: "c1", exchange: "kucoin", status: "active" }]);
    }
    if (path.includes("/rest/v1/agent_action_log")) {
      if (method === "POST") return representation ? jsonRes({ id: "log-1" }, 201) : new Response(null, { status: 201 });
      return jsonRes([]);
    }
    if (path.includes("/rest/v1/diary_entries") || path.includes("/rest/v1/sweeps")) {
      return representation ? jsonRes({ id: "row-1" }, 201) : new Response(null, { status: 201 });
    }
    if (path.endsWith("/functions/v1/cex-proxy")) {
      let action = "";
      try {
        action = String((JSON.parse(body) as { action?: unknown }).action ?? "");
      } catch { /* keep the empty action */ }
      const queue = queues.get(action);
      const answer = queue && queue.length > 0 ? queue.shift()! : { body: DEFAULTS[action] ?? { ok: true } };
      if ("reject" in answer) throw new TypeError(answer.reject);
      const status = "status" in answer && answer.status !== undefined ? answer.status : 200;
      return jsonRes("body" in answer ? answer.body : {}, status);
    }
    return jsonRes([]);
  };
  return { calls, fetch: fn as typeof fetch };
}

type Cell = {
  status: number;
  text: string;
  isError: boolean;
  rpcError: string;
  cex: Array<{ action: string; body: Record<string, unknown> }>;
  logs: Array<Record<string, unknown>>;
  diary: Array<Record<string, unknown>>;
  sweeps: Array<Record<string, unknown>>;
};

const TOKEN = "jw3_mcp_test_token";

function parseRows(calls: Call[], table: string): Array<Record<string, unknown>> {
  return calls
    .filter((c) => c.method === "POST" && c.url.includes(`/rest/v1/${table}`))
    .map((c) => {
      try {
        return JSON.parse(c.body) as Record<string, unknown>;
      } catch {
        return {};
      }
    });
}

/** One real JSON-RPC `tools/call` through the captured handler. */
async function callTool(script: Script, tool: string, args: Record<string, unknown>): Promise<Cell> {
  if (!handler) throw new Error("index.ts did not call Deno.serve — harness cannot reach the handler");
  const stub = stubTransport(script);
  const orig = globalThis.fetch;
  globalThis.fetch = stub.fetch;
  try {
    const res = await handler(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TOKEN}`,
        "x-forwarded-for": "203.0.113.7",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }));
    const json = (await res.json()) as Record<string, unknown>;
    const result = (json.result ?? {}) as { content?: Array<{ text?: unknown }>; isError?: unknown };
    const cex = stub.calls
      .filter((c) => c.url.endsWith("/functions/v1/cex-proxy"))
      .map((c) => ({ action: String((JSON.parse(c.body || "{}") as { action?: unknown }).action ?? ""), body: JSON.parse(c.body || "{}") }));
    return {
      status: res.status,
      text: String(result.content?.[0]?.text ?? ""),
      isError: result.isError === true,
      rpcError: String((json.error as { message?: unknown } | undefined)?.message ?? ""),
      cex,
      logs: parseRows(stub.calls, "agent_action_log"),
      diary: parseRows(stub.calls, "diary_entries"),
      sweeps: parseRows(stub.calls, "sweeps"),
    };
  } finally {
    globalThis.fetch = orig;
  }
}

const CLOSE_ARGS = { exchange: "kucoin", pair: "BTC/USDT", side: "long", size: "1" };
const EXITS_ARGS = { exchange: "kucoin", pair: "BTC/USDT", slPrice: 90, tpPrice: 110 };
const CANCEL_ARGS = { exchange: "kucoin", orderId: "o-1" };
const EXEC_ARGS = { exchange: "kucoin", pair: "SOL/USDT", side: "buy", amount: "1", market: "futures" };
const SWEEP_ARGS = { exchange: "kucoin", dryRun: false };

const sweepLegs = (cell: Cell) => cell.cex.filter((c) => c.action === "transferReserve").map((c) => String(c.body.leg ?? ""));

/* ── S4a-3 — every write answers an MCP error for a failure payload ─────── */

const PAYLOAD_FAILURES: Array<{ tool: string; args: Record<string, unknown>; script: Script }> = [
  { tool: "execute_trade", args: EXEC_ARGS, script: { placeOrder: [{ body: { error: "KuCoin: insufficient margin" } }] } },
  { tool: "close_position", args: CLOSE_ARGS, script: { closePosition: [{ body: { error: "venue refused the close" } }] } },
  { tool: "set_exits", args: EXITS_ARGS, script: { updatePositionExits: [{ body: { error: "venue refused the stop" } }] } },
  { tool: "cancel_order", args: CANCEL_ARGS, script: { cancelOrder: [{ body: { error: "venue refused the cancel" } }] } },
  {
    tool: "reserve_sweep",
    args: SWEEP_ARGS,
    script: { transferReserve: [{ body: { error: "transfer out rejected" } }] },
  },
];

Deno.test("S4a-3: a write whose payload carries a non-empty error is an MCP error, never toolOk", async () => {
  for (const row of PAYLOAD_FAILURES) {
    const cell = await callTool(row.script, row.tool, row.args);
    assert.equal(cell.isError, true, `${row.tool}: an error payload must be isError — text: ${cell.text}`);
    assert.match(cell.text, /error|refused|rejected/i, `${row.tool}: the reason must ride the message: ${cell.text}`);
    assert.notEqual(cell.status, 500, `${row.tool}: a payload failure must not be an uncaught 500`);
  }
});

Deno.test("S4a-3: a write whose payload carries ok:false is an MCP error, never toolOk", async () => {
  for (const row of PAYLOAD_FAILURES) {
    const action = Object.keys(row.script)[0]!;
    const cell = await callTool({ [action]: [{ body: { ok: false } }] }, row.tool, row.args);
    assert.equal(cell.isError, true, `${row.tool}: ok:false must be isError — text: ${cell.text}`);
  }
});

Deno.test("S4a-3 control: a real answer stays a success result (no over-triggering)", async () => {
  for (const row of PAYLOAD_FAILURES) {
    const cell = await callTool({}, row.tool, row.args);
    assert.equal(cell.isError, false, `${row.tool}: a {ok:true} answer must stay a success — text: ${cell.text}`);
  }
});

/* ── X1 (VKS5-F1) — `fallback:true` on a 2xx is a FAILURE marker ─────────── */

Deno.test("X1: a 2xx whose only failure marker is fallback:true is an MCP error, never toolOk", async () => {
  for (const row of PAYLOAD_FAILURES) {
    const action = Object.keys(row.script)[0]!;
    const cell = await callTool({ [action]: [{ body: { fallback: true } }] }, row.tool, row.args);
    assert.equal(cell.isError, true, `${row.tool}: fallback:true must be isError — text: ${cell.text}`);
    assert.notEqual(cell.status, 500, `${row.tool}: a fallback body must not be an uncaught 500`);
  }
});

Deno.test("X1: a fallback-marked payload is never audited executed", async () => {
  for (const row of PAYLOAD_FAILURES) {
    const action = Object.keys(row.script)[0]!;
    const cell = await callTool({ [action]: [{ body: { error: "", fallback: true } }] }, row.tool, row.args);
    assert.equal(cell.isError, true, `${row.tool}: {error:"", fallback:true} must be isError — text: ${cell.text}`);
    assert.equal(cell.logs.length, 1, `${row.tool}: exactly one audit row`);
    assert.notEqual(cell.logs[0]!.status, "executed", `${row.tool}: a fallback payload must not log executed`);
  }
});

Deno.test("X1: a fallback-marked close writes NO Diary closed row", async () => {
  const cell = await callTool({ closePosition: [{ body: { fallback: true } }] }, "close_position", CLOSE_ARGS);
  assert.equal(cell.isError, true, `a fallback-marked close must be an error: ${cell.text}`);
  assert.equal(cell.diary.length, 0, `a close that did not complete must not write a Diary row: ${JSON.stringify(cell.diary)}`);
});

Deno.test("X1: a fallback-marked leg 1 stops the sweep before leg 2 and writes no sweeps row", async () => {
  const cell = await callTool({ transferReserve: [{ body: { fallback: true } }] }, "reserve_sweep", SWEEP_ARGS);
  assert.equal(cell.isError, true, `a fallback-marked leg 1 must be an error: ${cell.text}`);
  assert.deepEqual(sweepLegs(cell), ["futures-to-main"], `leg 2 must not be sent: ${JSON.stringify(sweepLegs(cell))}`);
  assert.equal(cell.sweeps.length, 0, "a sweep that did not complete must not write a sweeps row");
  assert.notEqual(cell.logs[0]?.status, "executed", `the audit row must not say executed: ${JSON.stringify(cell.logs[0])}`);
});

/* ── S4a-2 — reserve_sweep reads BOTH legs ─────────────────────────────── */

Deno.test("S4a-2: leg 1 failing sends NO second leg, writes no sweep and never logs executed", async () => {
  const cell = await callTool(
    { transferReserve: [{ body: { error: "futures transfer-out rejected" } }] },
    "reserve_sweep",
    SWEEP_ARGS,
  );
  assert.equal(cell.isError, true, `a failed first leg must be an error: ${cell.text}`);
  assert.deepEqual(sweepLegs(cell), ["futures-to-main"], `leg 2 must not be sent: ${JSON.stringify(sweepLegs(cell))}`);
  assert.equal(cell.sweeps.length, 0, "a sweep that did not complete must not write a sweeps row");
  assert.equal(cell.logs.length, 1, "exactly one audit row");
  assert.notEqual(cell.logs[0]!.status, "executed", `the audit row must not say executed: ${JSON.stringify(cell.logs[0])}`);
  assert.match(cell.text, /second leg/i, `the message must say the second leg was not sent: ${cell.text}`);
});

Deno.test("S4a-2: leg 2 failing after leg 1 succeeded reports a PARTIAL sweep and where the funds are", async () => {
  const cell = await callTool(
    {
      transferReserve: [
        { body: { dryRun: false, leg: "futures-to-main", currency: "USDT", amount: 90 } },
        { body: { error: "inner transfer rejected" } },
      ],
    },
    "reserve_sweep",
    SWEEP_ARGS,
  );
  assert.equal(cell.isError, true, `a half-swept balance must be an error: ${cell.text}`);
  assert.deepEqual(sweepLegs(cell), ["futures-to-main", "main-to-trade"], "both legs are attempted");
  assert.equal(cell.sweeps.length, 0, "a partial sweep is not a completed sweep — no sweeps row");
  assert.equal(cell.logs.length, 1, "exactly one audit row");
  assert.notEqual(cell.logs[0]!.status, "executed", `a partial sweep must never be logged executed: ${JSON.stringify(cell.logs[0])}`);
  assert.match(cell.text, /partial/i, `the message must name the partial state: ${cell.text}`);
  assert.match(cell.text, /main/i, `the message must say the funds are in the main wallet: ${cell.text}`);
  assert.doesNotMatch(cell.text, /\bexecuted\b/i, `never claim a completed sweep: ${cell.text}`);
});

Deno.test("S4a-2 control: both legs clean logs executed, writes the sweep, answers ok", async () => {
  const cell = await callTool({}, "reserve_sweep", SWEEP_ARGS);
  assert.equal(cell.isError, false, `a clean sweep must succeed: ${cell.text}`);
  assert.deepEqual(sweepLegs(cell), ["futures-to-main", "main-to-trade"]);
  assert.equal(cell.logs.length, 1);
  assert.equal(cell.logs[0]!.status, "executed");
  assert.equal(cell.sweeps.length, 1, "a completed sweep writes its sweeps row");
});

Deno.test("S4a-2: a 403 on leg 1 is a refusal — nothing sent, nothing moved", async () => {
  const cell = await callTool(
    { transferReserve: [{ status: 403, body: { error: "kill switch is on", code: "forbidden" } }] },
    "reserve_sweep",
    SWEEP_ARGS,
  );
  assert.equal(cell.isError, true);
  assert.deepEqual(sweepLegs(cell), ["futures-to-main"], "a refused leg 1 must not send leg 2");
  assert.equal(cell.sweeps.length, 0);
  assert.match(cell.text, /403/, `a refusal keeps its status: ${cell.text}`);
  assert.doesNotMatch(cell.text, /outcome unknown/i, `a definite refusal is not an unknown outcome: ${cell.text}`);
  assert.equal(cell.logs[0]!.status, "failed", `a 403 refusal is a failed attempt, not an unknown one: ${JSON.stringify(cell.logs[0])}`);
});

Deno.test("S4a-2: a 499 on leg 1 is an unknown outcome and is audited as unknown", async () => {
  const cell = await callTool(
    { transferReserve: [{ status: 499, body: { error: "cex-proxy error: timeout" } }] },
    "reserve_sweep",
    SWEEP_ARGS,
  );
  assert.equal(cell.isError, true);
  assert.deepEqual(sweepLegs(cell), ["futures-to-main"], "an unknown leg 1 must not send leg 2");
  assert.equal(cell.sweeps.length, 0);
  assert.match(cell.text, /outcome unknown/i, cell.text);
  assert.equal(cell.logs[0]!.status, "unknown", `a lost transfer answer is unknown, not failed: ${JSON.stringify(cell.logs[0])}`);
});

/* ── S4a-4 — close_shortfall / ok:false is never a success or a Diary close ── */

const SHORTFALL = {
  ok: false,
  reason: "close_shortfall",
  message:
    "Bitget BTCUSDT: the venue ACCEPTED the long close for 1, but the position read immediately after it still shows 0.5 of the original 1.5 open — the close did NOT fill as asked, and this was NOT reported as a flat position. NO second order was sent.",
  closeReport: { requested: 1, sent: 1, before: 1.5, after: 0.5, flat: false },
};

Deno.test("S4a-4: a Bitget close_shortfall answer is an error and writes NO Diary closed row", async () => {
  const cell = await callTool({ closePosition: [{ body: SHORTFALL }] }, "close_position", CLOSE_ARGS);
  assert.equal(cell.isError, true, `close_shortfall must never read as success: ${cell.text}`);
  assert.match(cell.text, /close_shortfall/, `the code must ride the message: ${cell.text}`);
  assert.equal(cell.diary.length, 0, `an unsettled close must not write a Diary row: ${JSON.stringify(cell.diary)}`);
  assert.equal(cell.logs.length, 1);
  assert.notEqual(cell.logs[0]!.status, "executed", `the audit row must not say executed: ${JSON.stringify(cell.logs[0])}`);
});

Deno.test("S4a-4 control: a real close still writes the Diary closed row", async () => {
  const cell = await callTool({}, "close_position", CLOSE_ARGS);
  assert.equal(cell.isError, false, cell.text);
  assert.equal(cell.diary.length, 1, "a completed close keeps its Diary trail");
  assert.equal(cell.diary[0]!.status, "closed");
});

/* ── X2 (VKS5-F2) — a payload failure answers the table's UNKNOWN wording ── */

const X2_ROWS: Array<{ tool: string; args: Record<string, unknown>; action: string; body: unknown; note: string }> = [
  { tool: "execute_trade", args: EXEC_ARGS, action: "placeOrder", body: { error: "KuCoin: insufficient margin" }, note: "2xx error" },
  { tool: "execute_trade", args: EXEC_ARGS, action: "placeOrder", body: { fallback: true }, note: "2xx fallback" },
  { tool: "execute_trade", args: EXEC_ARGS, action: "placeOrder", body: { error: "", fallback: true }, note: "2xx empty-error fallback" },
  { tool: "execute_trade", args: EXEC_ARGS, action: "placeOrder", body: { ok: false }, note: "2xx ok:false" },
  { tool: "close_position", args: CLOSE_ARGS, action: "closePosition", body: SHORTFALL, note: "close_shortfall" },
  { tool: "set_exits", args: EXITS_ARGS, action: "updatePositionExits", body: { error: "venue refused the stop" }, note: "2xx error" },
  { tool: "cancel_order", args: CANCEL_ARGS, action: "cancelOrder", body: { ok: false }, note: "2xx ok:false" },
];

Deno.test("X2: a payload failure answers the outcome-unknown wording and is audited unknown", async () => {
  for (const row of X2_ROWS) {
    const cell = await callTool({ [row.action]: [{ body: row.body }] }, row.tool, row.args);
    assert.equal(cell.isError, true, `${row.tool} (${row.note}): a payload failure is an error: ${cell.text}`);
    assert.match(cell.text, /^outcome unknown: /, `${row.tool} (${row.note}): the text must LEAD with the unknown wording: ${cell.text}`);
    assert.match(cell.text, /check open orders and positions before retrying/i, `${row.tool}: it must send the caller to orders + positions: ${cell.text}`);
    assert.doesNotMatch(cell.text, /^failed:/, `${row.tool}: the definite-failure wording must be gone: ${cell.text}`);
    assert.equal(cell.logs.length, 1, `${row.tool}: exactly one audit row`);
    assert.equal(cell.logs[0]!.status, "unknown", `${row.tool}: the audit row must say unknown: ${JSON.stringify(cell.logs[0])}`);
  }
});

Deno.test("X2: the venue's own sentence still rides the unknown wording", async () => {
  const cell = await callTool({ closePosition: [{ body: SHORTFALL }] }, "close_position", CLOSE_ARGS);
  assert.match(cell.text, /close_shortfall/, cell.text);
  assert.match(cell.text, /venue ACCEPTED the long close/, cell.text);
});

Deno.test("X2: a reserve leg's payload failure is unknown — wording and audit", async () => {
  const leg1 = await callTool({ transferReserve: [{ body: { error: "futures transfer-out rejected" } }] }, "reserve_sweep", SWEEP_ARGS);
  assert.match(leg1.text, /^outcome unknown: /, leg1.text);
  assert.match(leg1.text, /second leg/i, leg1.text);
  assert.equal(leg1.logs[0]!.status, "unknown", `the failed leg 1 is unknown, not failed: ${JSON.stringify(leg1.logs[0])}`);
  assert.deepEqual(sweepLegs(leg1), ["futures-to-main"], "leg 2 must not be sent");

  const leg2 = await callTool({
    transferReserve: [
      { body: { dryRun: false, leg: "futures-to-main", currency: "USDT", amount: 90 } },
      { body: { error: "inner transfer rejected" } },
    ],
  }, "reserve_sweep", SWEEP_ARGS);
  assert.match(leg2.text, /^partial: /, leg2.text);
  assert.match(leg2.text, /outcome is unknown|may or may not have reached the trade wallet/i, leg2.text);
  assert.equal(leg2.logs[0]!.status, "unknown", `a partial sweep's failed leg is unknown: ${JSON.stringify(leg2.logs[0])}`);
  assert.equal((leg2.logs[0]!.result as { partial?: unknown }).partial, true, "the audit row still marks the sweep partial");
});

/* ── X3 (VKS5-F4) — a thrown DEFINITE refusal is audited failed ──────────── */

const X3_ROWS: Array<{ tool: string; args: Record<string, unknown>; action: string }> = [
  { tool: "close_position", args: CLOSE_ARGS, action: "closePosition" },
  { tool: "set_exits", args: EXITS_ARGS, action: "updatePositionExits" },
  { tool: "cancel_order", args: CANCEL_ARGS, action: "cancelOrder" },
];

Deno.test("X3: a thrown 4xx refusal on close/set_exits/cancel is audited failed, not unknown", async () => {
  for (const row of X3_ROWS) {
    for (const status of [400, 403, 409, 422, 429] as const) {
      const cell = await callTool({ [row.action]: [{ status, body: { error: `refused ${status}` } }] }, row.tool, row.args);
      assert.equal(cell.isError, true, `${row.tool} ${status}: a refusal is an error result`);
      assert.match(cell.text, /^refused: /, `${row.tool} ${status}: the refusal keeps its own wording: ${cell.text}`);
      assert.doesNotMatch(cell.text, /outcome unknown/i, `${row.tool} ${status}: a definite refusal is not unknown: ${cell.text}`);
      assert.equal(cell.logs.length, 1, `${row.tool} ${status}: exactly one audit row`);
      assert.equal(cell.logs[0]!.status, "failed", `${row.tool} ${status}: a definite refusal is a failed attempt: ${JSON.stringify(cell.logs[0])}`);
    }
  }
});

Deno.test("X3 control: a thrown 499/5xx/transport failure on close/set_exits/cancel stays audited unknown", async () => {
  const answers: Answer[] = [
    { status: 499, body: { error: "cex-proxy error: timeout" } },
    { status: 503, body: { error: "service unavailable" } },
    { reject: "network down" },
  ];
  for (const row of X3_ROWS) {
    for (const answer of answers) {
      const cell = await callTool({ [row.action]: [answer] }, row.tool, row.args);
      assert.equal(cell.isError, true, `${row.tool}: an unknown outcome is an error result`);
      assert.match(cell.text, /^outcome unknown: /, `${row.tool}: the unknown wording must lead: ${cell.text}`);
      assert.equal(cell.logs.length, 1, `${row.tool}: exactly one audit row`);
      assert.equal(cell.logs[0]!.status, "unknown", `${row.tool}: a lost answer is unknown: ${JSON.stringify(cell.logs[0])}`);
    }
  }
});

/* ── X7 (W0A9-K F1) — a close that loses protection says so ─────────────── */

const PROTECTION_WARN = {
  ok: true,
  orderId: "close-p1",
  unverifiedFill: true,
  protection: {
    state: "unprotected",
    message: "the stop is gone: nothing is armed for the remaining 1 lot — trigger 58000, mark 61000, remaining size 1",
  },
};

Deno.test("X7: a close whose protection was lost warns in the text, stays NOT isError, and audits executed", async () => {
  const cell = await callTool({ closePosition: [{ body: PROTECTION_WARN }] }, "close_position", CLOSE_ARGS);
  assert.equal(cell.isError, false, `the close DID happen — it must not be isError: ${cell.text}`);
  assert.match(cell.text, /^warning: /, `the text must LEAD with the protection warning: ${cell.text}`);
  assert.match(cell.text, /nothing is armed for the remaining 1 lot/, `the protection.message must lead: ${cell.text}`);
  assert.equal(cell.logs.length, 1);
  assert.equal(cell.logs[0]!.status, "executed", `the close executed; the audit stays executed: ${JSON.stringify(cell.logs[0])}`);
  assert.equal(cell.diary.length, 1, "the close keeps its Diary trail");
  assert.equal(cell.diary[0]!.status, "closed");
  assert.match(String(cell.diary[0]!.notes), /protection: unprotected/, `the Diary row must record the protection state: ${JSON.stringify(cell.diary[0])}`);
});

Deno.test("X7: every warning state is covered — partial/unprotected/unverified/orphaned/not_read, and unverifiedFill alone", async () => {
  for (const state of ["partial", "unprotected", "unverified", "orphaned", "not_read"]) {
    const cell = await callTool(
      { closePosition: [{ body: { ok: true, orderId: "c", protection: { state, message: `protection ${state} sentence` } } }] },
      "close_position",
      CLOSE_ARGS,
    );
    assert.equal(cell.isError, false, `${state}: the close happened: ${cell.text}`);
    assert.match(cell.text, /^warning: /, `${state}: the warning must lead: ${cell.text}`);
    assert.match(cell.text, new RegExp(`protection ${state} sentence`), `${state}: the message must ride: ${cell.text}`);
    assert.equal(cell.logs[0]!.status, "executed", `${state}: the audit stays executed`);
    assert.match(String(cell.diary[0]!.notes), new RegExp(`protection: ${state}`), `${state}: the Diary records the state`);
  }
  // unverifiedFill alone (no protection object): still warns, with a default sentence.
  const flagOnly = await callTool({ closePosition: [{ body: { ok: true, orderId: "c2", unverifiedFill: true } }] }, "close_position", CLOSE_ARGS);
  assert.equal(flagOnly.isError, false, flagOnly.text);
  assert.match(flagOnly.text, /^warning: /, flagOnly.text);
  assert.match(String(flagOnly.diary[0]!.notes), /protection: unverified/, `${JSON.stringify(flagOnly.diary[0])}`);
});

Deno.test("X7 control: the clean protection states and a plain close stay silent (no warning)", async () => {
  for (const state of ["not_needed", "intact", "rearmed"]) {
    const cell = await callTool(
      { closePosition: [{ body: { ok: true, orderId: "c", protection: { state, message: "should not lead" } } }] },
      "close_position",
      CLOSE_ARGS,
    );
    assert.equal(cell.isError, false, cell.text);
    assert.doesNotMatch(cell.text, /^warning: /, `${state}: a clean protection state must not warn: ${cell.text}`);
    assert.match(String(cell.diary[0]!.notes), new RegExp(`protection: ${state}`), `${state}: the state is still recorded`);
  }
  const plain = await callTool({}, "close_position", CLOSE_ARGS);
  assert.equal(plain.isError, false, plain.text);
  assert.doesNotMatch(plain.text, /^warning: /, plain.text);
});

/* ── S4a-5 — a transport/upstream throw on a write is an UNKNOWN outcome ── */

const UNKNOWN_CELLS: Array<{ tool: string; args: Record<string, unknown>; action: string; answer: Answer }> = [
  { tool: "execute_trade", args: EXEC_ARGS, action: "placeOrder", answer: { status: 499, body: { error: "cex-proxy error: 502: bad gateway" } } },
  { tool: "execute_trade", args: EXEC_ARGS, action: "placeOrder", answer: { reject: "network connection lost" } },
  { tool: "close_position", args: CLOSE_ARGS, action: "closePosition", answer: { status: 499, body: { error: "cex-proxy error: timeout" } } },
  { tool: "set_exits", args: EXITS_ARGS, action: "updatePositionExits", answer: { status: 499, body: { error: "cex-proxy error: timeout" } } },
  { tool: "cancel_order", args: CANCEL_ARGS, action: "cancelOrder", answer: { status: 500, body: { error: "internal" } } },
  { tool: "reserve_sweep", args: SWEEP_ARGS, action: "transferReserve", answer: { status: 499, body: { error: "cex-proxy error: timeout" } } },
];

Deno.test("S4a-5: a 499/5xx/transport throw on a write says the outcome is UNKNOWN", async () => {
  for (const row of UNKNOWN_CELLS) {
    const cell = await callTool({ [row.action]: [row.answer] }, row.tool, row.args);
    assert.equal(cell.isError, true, `${row.tool}: an unknown outcome is an error result: ${cell.text}`);
    assert.match(cell.text, /outcome unknown/i, `${row.tool}: the message must say the outcome is unknown: ${cell.text}`);
    assert.match(cell.text, /orders/i, `${row.tool}: it must send the caller to the open orders: ${cell.text}`);
    assert.match(cell.text, /positions/i, `${row.tool}: and to the positions: ${cell.text}`);
    assert.match(cell.text, /before retrying/i, `${row.tool}: and say to check before retrying: ${cell.text}`);
    assert.doesNotMatch(cell.text, /nothing filled|nothing was filled/i, `${row.tool}: never claim nothing filled: ${cell.text}`);
    assert.doesNotMatch(cell.text, /order failed|the order did not/i, `${row.tool}: never claim the order failed: ${cell.text}`);
    assert.notEqual(cell.status, 500, `${row.tool}: an unknown outcome must be a readable tool error`);
  }
});

Deno.test("S4a-5: an unknown outcome is audited as unknown — never executed, never failed", async () => {
  const close = await callTool({ closePosition: [{ status: 499, body: { error: "cex-proxy error: timeout" } }] }, "close_position", CLOSE_ARGS);
  assert.equal(close.logs.length, 1, "the unknown close attempt must be audited");
  assert.equal(close.logs[0]!.status, "unknown", `a lost close answer is not executed or failed: ${JSON.stringify(close.logs[0])}`);

  const exec = await callTool({ placeOrder: [{ reject: "network down" }] }, "execute_trade", EXEC_ARGS);
  assert.equal(exec.logs.length, 1, "the unknown execute attempt must be audited");
  assert.equal(exec.logs[0]!.status, "unknown");

  const refused = await callTool({ placeOrder: [{ status: 409, body: { error: "country_unproven" } }] }, "execute_trade", EXEC_ARGS);
  assert.equal(refused.logs.length, 1);
  assert.equal(refused.logs[0]!.status, "failed", "a definite refusal is a failed attempt, not an unknown one");
});

Deno.test("S4a-5: a definite 4xx refusal keeps its own message (no unknown wording)", async () => {
  for (const [status, body] of [
    [403, { error: "Bitget does not serve US", code: "forbidden" }],
    [409, { error: "country_unproven", code: "conflict" }],
    [400, { error: "validation: symbol is required", code: "validation" }],
  ] as const) {
    const cell = await callTool({ placeOrder: [{ status, body }] }, "execute_trade", EXEC_ARGS);
    assert.equal(cell.isError, true, `${status}: a refusal is an error result`);
    assert.match(cell.text, new RegExp(String(status)), `${status}: the refusal keeps its status: ${cell.text}`);
    assert.match(cell.text, new RegExp(String(body.error).slice(0, 12)), `${status}: the refusal keeps its message: ${cell.text}`);
    assert.doesNotMatch(cell.text, /outcome unknown/i, `${status}: a definite refusal is not an unknown outcome: ${cell.text}`);
  }
});

/* ── the registry pin: a new write tool must make a decision here ───────── */

Deno.test("S4a-3: the write-tool registry is exactly the set this file decides on", async () => {
  const { TOOLS } = await import("./tools.ts");
  const writes = (TOOLS as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>)
    .filter((t) => t.annotations?.readOnlyHint === false)
    .map((t) => t.name)
    .sort();
  const venue = PAYLOAD_FAILURES.map((r) => r.tool).sort();
  const dbOnlyInThisFile = ["daily_prep", "propose_bracket", "propose_close_all_positions", "propose_diary_note", "propose_predict_market", "propose_trade", "propose_trade_ideas", "reconcile_realized_pnl",
    // Cycle-2 chat cards (chat-cards.ts): one proposed action row + feed row each.
    "propose_dca", "propose_rwa_trade", "propose_schedule", "propose_strategy_plan", "propose_twap",
    // Parity chat cards (chat-cards.ts, same path): proposed rows only, never a venue write.
    "navigate_trading", "propose_bridge", "propose_cancel_order", "propose_close_position", "propose_connect",
    "propose_launchpad_action", "propose_limit_order", "propose_move_stop_be", "propose_reduce_position",
    "propose_set_exits", "propose_swap", "propose_trade_cex", "propose_trade_perps", "propose_transfer",
    // Market watches (watches.ts → agent-jobs handleWatchAction): agent_watches rows only, notify-only.
    "cancel_watch", "create_watch",
    // STON.fi cards (ton-defi.ts): one proposed action row + feed row each; never a venue write or a build.
    "propose_ton_farm", "propose_ton_liquidity"];
  assert.deepEqual(
    writes,
    [...venue, ...dbOnlyInThisFile].sort(),
    "every readOnlyHint:false tool is either a venue write answered above or a documented DB-only write — a NEW write tool must be classified",
  );
});
