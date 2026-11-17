/**
 * D4 at the HANDLER SEAM — the kill switch blocks only NEW positions.
 *
 * Owner decision D4 (2026-11-16): closes, reduce-only orders, exit legs and
 * cancels ALWAYS pass a tripped/switched-on kill switch. `close_position` and
 * `cancel_order` are the two tools that carry that promise end to end — VKS
 * proved their bodies are reduce-only and clamped at the live leg (8 venues
 * close, mexc and coinbase refuse) and that the cancel path has no place,
 * amend or replace branch at all.
 *
 * `set_exits` joined them in MCP-SHIP3. It was held on the entry intent because
 * cex-proxy's `updateNonKucoinPositionExits` never passed the resolved position
 * mode into `placeVenueOrderExits` (VKS-D4-1/2/3: on a Bitget HEDGE account the
 * "exit" leg was `{side:"sell", reduceOnly:"YES"}` with no `tradeSide` — a
 * rejection or an OPEN short; BingX hedge and OKX long/short were the same
 * unproven class). W0A2-CLOSE8 EXIT-MODE threads the LIVE mode into the builder,
 * so each venue now emits its documented CLOSE form (Bitget `tradeSide:"close"`,
 * BingX `positionSide`, OKX `posSide`) and an unreadable mode is a zero-write
 * refusal before any cancel. A fresh 132-cell matrix against cex-proxy
 * `3fd3d9d6d` (venue × position mode × SL/TP/both × long/short) found no cell
 * that can open, increase or flip: 96 transmitted legs all bound by a
 * reduce-only/close field, 24 unreadable-mode refusals, and mexc + coinbase
 * refusing a linear exit outright.
 *
 * This file drives the REAL `index.ts` handler (module imported once, its
 * `Deno.serve` call captured instead of bound) with ONLY `fetch` stubbed —
 * that stub is the cex-proxy + PostgREST transport seam, so every refusal
 * here is proven before anything reaches the venue, and every dispatch is
 * proven by the exact action the handler POSTed.
 *
 * Axes: kill switch {on, off} × autonomy {full, propose_only} ×
 * scope {trade:execute, without} × tool {close_position, cancel_order,
 * set_exits (EXIT-class), execute_trade (entry), reserve_sweep} =
 * 40 cells — 20 scope refusals, 12 exit/cancel dispatches (3 tools × 4
 * postures), 6 blocked entries (the 3 blocked postures × 2 entry-class tools)
 * and 2 eligible dispatches.
 *
 * `execute_trade` has NO reduce-only field (the schema is closed:
 * `additionalProperties: false` refuses `reduceOnly` outright), so there is
 * no reduce-only cell to test — see "no reduce-only entry point" below,
 * which pins that fact rather than assuming it.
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
    return {
      finished: Promise.resolve(),
      shutdown: () => Promise.resolve(),
      ref() {},
      unref() {},
    };
  },
});
Deno.env.set("SUPABASE_URL", "https://stub.supabase.co");
Deno.env.set("SUPABASE_ANON_KEY", "anon-test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service-test");
await import("./index.ts");

/* ── the transport stub ─────────────────────────────────────────────────── */

type Call = { url: string; method: string; body: string };

type Posture = {
  killSwitch: boolean;
  autonomy: "full" | "propose_only";
  scopes: string[];
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const CEX_ANSWERS: Record<string, unknown> = {
  closePosition: { ok: true, orderId: "close-1" },
  cancelOrder: { ok: true, orderId: "cancel-1" },
  updatePositionExits: { ok: true, sl: true, tp: true },
  placeOrder: { ok: true, orderId: "order-1" },
  transferReserve: { ok: true, transferId: "tr-1" },
  balancesAll: { accounts: { futures: [{ asset: "USDT", free: 100, total: 100 }] } },
};

/** Stub the whole transport: PostgREST rows by table, cex-proxy by action. */
function stubTransport(posture: Posture) {
  const calls: Call[] = [];
  const fn = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : (input as Request).url;
    const url = new URL(raw);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url: url.href, method, body });
    const path = url.pathname;
    const headers = new Headers((init?.headers ?? {}) as HeadersInit);
    const prefer = headers.get("prefer") ?? "";
    const wantsObject = (headers.get("accept") ?? "").includes("pgrst.object");
    const representation = prefer.includes("return=representation");

    if (path.endsWith("/rest/v1/rpc/check_and_log_rate_limit")) {
      return jsonRes({ ok: true, remaining: 60 });
    }
    if (path.includes("/rest/v1/mcp_tokens")) {
      if (method === "PATCH") return new Response(null, { status: 204 });
      const row = { user_id: "u1", scopes: posture.scopes, expires_at: null };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.includes("/rest/v1/risk_limits")) {
      const row = {
        autonomy_level: posture.autonomy,
        kill_switch_enabled: posture.killSwitch,
        circuit_breaker_enabled: false,
        circuit_breaker_tripped_at: null,
      };
      return wantsObject ? jsonRes(row) : jsonRes([row]);
    }
    if (path.includes("/rest/v1/exchange_connections")) {
      return jsonRes([{ id: "c1", exchange: "kucoin", status: "active" }]);
    }
    if (path.includes("/rest/v1/agent_action_log")) {
      if (method === "POST") {
        return representation ? jsonRes({ id: "log-1" }, 201) : new Response(null, { status: 201 });
      }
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
      return jsonRes(CEX_ANSWERS[action] ?? { ok: true });
    }
    return jsonRes([]);
  };
  return { calls, fetch: fn as typeof fetch };
}

type Cell = {
  status: number;
  json: Record<string, unknown>;
  text: string;
  isError: boolean;
  /** A JSON-RPC error (schema/params refusal) — `result` is absent then. */
  rpcError: string;
  cex: Array<{ action: string; body: Record<string, unknown> }>;
  writes: Call[];
};

/** Whatever the call answered with, tool error text or JSON-RPC error. */
const answer = (c: Cell): string => (c.text ? c.text : c.rpcError);

const TOKEN = "jw3_mcp_test_token";

/** One real JSON-RPC `tools/call` through the captured handler. */
async function callTool(
  posture: Posture,
  tool: string,
  args: Record<string, unknown>,
): Promise<Cell> {
  if (!handler) throw new Error("index.ts did not call Deno.serve — harness cannot reach the handler");
  const stub = stubTransport(posture);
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
    const rpcError = String((json.error as { message?: unknown } | undefined)?.message ?? "");
    const cex = stub.calls
      .filter((c) => c.url.endsWith("/functions/v1/cex-proxy"))
      .map((c) => {
        const parsed = JSON.parse(c.body || "{}") as Record<string, unknown>;
        return { action: String(parsed.action ?? ""), body: parsed };
      });
    return {
      status: res.status,
      json,
      text: String(result.content?.[0]?.text ?? ""),
      isError: result.isError === true,
      rpcError,
      cex,
      writes: stub.calls.filter((c) =>
        c.method === "POST" &&
        (c.url.includes("/rest/v1/agent_action_log") || c.url.includes("/rest/v1/diary_entries") ||
          c.url.includes("/rest/v1/sweeps"))
      ),
    };
  } finally {
    globalThis.fetch = orig;
  }
}

/* ── the matrix ─────────────────────────────────────────────────────────── */

type ToolRow = {
  tool: string;
  /** `set_exits` is EXIT-class again (MCP-SHIP3): cex-proxy's exit-leg builder
   * now reads the account's position mode (W0A2-CLOSE8 EXIT-MODE), so the leg
   * is provably a close on every venue/mode, or the callee refuses before any
   * write. See the header for the fresh matrix. */
  kind: "exit" | "cancel" | "entry";
  /** The cex-proxy action a dispatch must produce (entry: placeOrder, sweep: balancesAll). */
  action: string;
  args: Record<string, unknown>;
};

const TOOL_ROWS: ToolRow[] = [
  { tool: "close_position", kind: "exit", action: "closePosition", args: { exchange: "kucoin", pair: "BTC/USDT", side: "long", size: "1" } },
  { tool: "cancel_order", kind: "cancel", action: "cancelOrder", args: { exchange: "kucoin", orderId: "o-1" } },
  { tool: "set_exits", kind: "exit", action: "updatePositionExits", args: { exchange: "kucoin", pair: "BTC/USDT", slPrice: 90, tpPrice: 110 } },
  { tool: "execute_trade", kind: "entry", action: "placeOrder", args: { exchange: "kucoin", pair: "SOL/USDT", side: "buy", amount: "1", market: "futures" } },
  { tool: "reserve_sweep", kind: "entry", action: "balancesAll", args: { exchange: "kucoin", dryRun: false } },
];

Deno.test("D4 matrix: 40 cells across kill switch × autonomy × scope × tool", async () => {
  const rows: string[] = [];
  const tally = { scope: 0, exit: 0, entryBlocked: 0, entryEligible: 0 };
  let cells = 0;
  for (const killSwitch of [true, false]) {
    for (const autonomy of ["full", "propose_only"] as const) {
      for (const withScope of [true, false]) {
        const posture: Posture = {
          killSwitch,
          autonomy,
          scopes: withScope ? ["mcp:read", "trade:execute"] : ["mcp:read"],
        };
        // A switched-on switch and propose_only autonomy are the two states
        // that block an ENTRY; exits/cancels ignore both.
        const entryBlocked = killSwitch || autonomy === "propose_only";
        for (const row of TOOL_ROWS) {
          cells++;
          const cell = await callTool(posture, row.tool, row.args);
          const label =
            `${row.tool} kill=${killSwitch ? "on" : "off"} autonomy=${autonomy} scope=${withScope ? "yes" : "no"}`;
          const dispatched = cell.cex.some((c) => c.action === row.action);
          if (!withScope) {
            assert.equal(cell.isError, true, `${label}: without trade:execute the write must be refused`);
            assert.match(cell.text, /needs a PAT with the trade:execute scope/, `${label}: scope refusal text`);
            assert.equal(cell.cex.length, 0, `${label}: a scope refusal must make ZERO cex-proxy calls`);
            assert.equal(cell.writes.length, 0, `${label}: a scope refusal must write nothing`);
            tally.scope++;
            rows.push(`${label} → refused (scope)`);
            continue;
          }
          if (row.kind === "exit" || row.kind === "cancel") {
            assert.equal(cell.isError, false, `${label}: D4 says an ${row.kind} ALWAYS passes — got: ${cell.text}`);
            assert.ok(dispatched, `${label}: expected a ${row.action} dispatch, saw ${JSON.stringify(cell.cex.map((c) => c.action))}`);
            tally.exit++;
            rows.push(`${label} → dispatched (${row.action})`);
          } else if (entryBlocked) {
            assert.equal(cell.isError, true, `${label}: an entry must be blocked when the switch is on or autonomy is propose_only`);
            assert.match(cell.text, /^blocked: /, `${label}: expected a blocked: refusal, got: ${cell.text}`);
            assert.equal(cell.cex.length, 0, `${label}: a blocked entry must make ZERO cex-proxy calls`);
            assert.equal(cell.writes.length, 0, `${label}: a blocked entry must write nothing`);
            tally.entryBlocked++;
            rows.push(`${label} → refused (entry gate)`);
          } else {
            assert.equal(cell.isError, false, `${label}: an eligible entry must dispatch — got: ${cell.text}`);
            assert.ok(dispatched, `${label}: expected a ${row.action} dispatch`);
            tally.entryEligible++;
            rows.push(`${label} → dispatched (${row.action})`);
          }
        }
      }
    }
  }
  assert.equal(cells, 40, `the matrix must cover every cell (got ${cells})`);
  assert.equal(rows.length, 40);
  // The shape, counted rather than described: THREE relaxed tools × 4 postures
  // (close_position, cancel_order, set_exits), two entry-class tools × the 3
  // blocking postures, and their 1 eligible posture. set_exits is back in the
  // exit class because the callee's builder now reads the position mode.
  assert.deepEqual(
    tally,
    { scope: 20, exit: 12, entryBlocked: 6, entryEligible: 2 },
    `matrix shape (scope/exit/entry-blocked/entry-eligible): ${JSON.stringify(tally)}`,
  );
});

Deno.test("D4: a switched-on kill switch dispatches close, cancel AND set_exits", async () => {
  // The three cells F2 named as broken, spelled out so a regression reads
  // as itself rather than as a matrix index. close/cancel carry the D4 pass
  // (their bodies are reduce-only, clamped at the live leg, or cancel
  // endpoints only). set_exits carries it too since MCP-SHIP3: the callee's
  // exit-leg builder now reads the live position mode (W0A2-CLOSE8), so the
  // leg is the venue's documented CLOSE form on hedge/dual-side accounts and
  // an unreadable mode is a zero-write refusal there.
  const posture: Posture = { killSwitch: true, autonomy: "full", scopes: ["mcp:read", "trade:execute"] };
  const close = await callTool(posture, "close_position", { exchange: "kucoin", pair: "BTC/USDT", side: "long" });
  assert.equal(close.isError, false, `close_position blocked: ${close.text}`);
  assert.deepEqual(close.cex.map((c) => c.action), ["closePosition"]);
  const cancel = await callTool(posture, "cancel_order", { exchange: "kucoin", orderId: "o-1" });
  assert.equal(cancel.isError, false, `cancel_order blocked: ${cancel.text}`);
  assert.deepEqual(cancel.cex.map((c) => c.action), ["cancelOrder"]);
  const exits = await callTool(posture, "set_exits", { exchange: "kucoin", pair: "BTC/USDT", tpPrice: 110 });
  assert.equal(exits.isError, false, `the switch must not block a stop re-arm (D4): ${exits.text}`);
  assert.deepEqual(exits.cex.map((c) => c.action), ["updatePositionExits"]);
});

Deno.test("D4: propose_only dispatches close, cancel and set_exits", async () => {
  const posture: Posture = { killSwitch: false, autonomy: "propose_only", scopes: ["mcp:read", "trade:execute"] };
  for (const [tool, args] of [
    ["close_position", { exchange: "kucoin", pair: "BTC/USDT", side: "short" }],
    ["cancel_order", { exchange: "kucoin", orderId: "o-2" }],
  ] as Array<[string, Record<string, unknown>]>) {
    const cell = await callTool(posture, tool, args);
    assert.equal(cell.isError, false, `${tool} must pass propose_only (D4): ${cell.text}`);
    assert.ok(cell.cex.length > 0, `${tool} must dispatch`);
  }
  const exits = await callTool(posture, "set_exits", { exchange: "kucoin", pair: "BTC/USDT", slPrice: 90 });
  assert.equal(exits.isError, false, `propose_only must not block a stop re-arm (D4): ${exits.text}`);
  assert.deepEqual(exits.cex.map((c) => c.action), ["updatePositionExits"]);
});

Deno.test("D4: set_exits passes the EXIT intent, with the callee-side proof named (source pin)", async () => {
  // A full-autonomy posture with the switch OFF is the control: the gate
  // must not have turned into a blanket refusal or a blanket pass.
  const posture: Posture = { killSwitch: false, autonomy: "full", scopes: ["mcp:read", "trade:execute"] };
  const exits = await callTool(posture, "set_exits", { exchange: "kucoin", pair: "BTC/USDT", tpPrice: 110 });
  assert.equal(exits.isError, false, `an eligible set_exits must still dispatch: ${exits.text}`);
  assert.deepEqual(exits.cex.map((c) => c.action), ["updatePositionExits"]);

  // The intent is a code literal, not an argument. Pin it WITH the reason it is
  // safe to relax now — the callee threads the live position mode into the
  // exit-leg builder, so a hedge/dual-side account gets the venue's documented
  // CLOSE form and an unreadable mode refuses before any write.
  const src = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assert.ok(
    src.includes('writeGate("set_exits", "exit")'),
    "set_exits must pass the EXIT intent: a stop re-arm is an exit (D4) and the callee now proves the leg is a close",
  );
  assert.ok(!src.includes('writeGate("set_exits", "entry")'), "the ENTRY intent on set_exits re-breaks D4");
  assert.match(src, /W0A2-CLOSE8|EXIT-MODE/, "index.ts must name the callee-side fix (W0A2-CLOSE8 EXIT-MODE) as the reason it is safe");
});

Deno.test("D4: execute_trade has NO reduce-only entry point (closed schema)", async () => {
  // Item 2 of the lane: the MCP surface exposes no reduce-only field, so the
  // entry gate stays on execute_trade and a reduce-only exit goes through
  // close_position (an exit intent, never gated). This pins the fact instead
  // of assuming it: the schema refuses the field outright, before dispatch.
  const posture: Posture = { killSwitch: false, autonomy: "full", scopes: ["mcp:read", "trade:execute"] };
  const cell = await callTool(posture, "execute_trade", {
    exchange: "kucoin", pair: "SOL/USDT", side: "buy", amount: "1", reduceOnly: true,
  });
  // The refusal is a JSON-RPC -32602 (the schema is checked before any tool
  // branch), so the evidence is the error message, not a tool-result flag.
  assert.match(answer(cell), /unknown field: reduceOnly/, `expected the schema refusal, got: ${answer(cell)}`);
  assert.equal(cell.cex.length, 0, "a schema refusal must reach no venue");
});

Deno.test("D4: an entry stays blocked while a close of the same pair lands", async () => {
  // The owner's actual scenario: the switch is up because the account is in
  // trouble; the unwind must land and a new entry must not.
  const posture: Posture = { killSwitch: true, autonomy: "full", scopes: ["mcp:read", "trade:execute"] };
  const entry = await callTool(posture, "execute_trade", { exchange: "kucoin", pair: "SOL/USDT", side: "buy", amount: "1" });
  assert.equal(entry.isError, true);
  assert.match(entry.text, /^blocked: /);
  const close = await callTool(posture, "close_position", { exchange: "kucoin", pair: "SOL/USDT", side: "long" });
  assert.equal(close.isError, false, `the unwind must land: ${close.text}`);
});

/* ── seam-level strict-decimal sites ────────────────────────────────────── */

Deno.test("strict parse at the seam: close_position size refuses lenient forms", async () => {
  const posture: Posture = { killSwitch: false, autonomy: "full", scopes: ["mcp:read", "trade:execute"] };
  for (const bad of ["5abc", "1,5", "0x10", "", "   ", "NaN", "Infinity", "-Infinity"]) {
    const cell = await callTool(posture, "close_position", {
      exchange: "kucoin", pair: "BTC/USDT", side: "long", size: bad,
    });
    assert.equal(cell.isError, true, `size ${JSON.stringify(bad)} must be refused`);
    assert.match(cell.text, /size must be a positive finite decimal/, `size ${JSON.stringify(bad)} refusal text`);
    assert.equal(cell.cex.length, 0, `size ${JSON.stringify(bad)} must reach no venue`);
  }
});

Deno.test("strict parse at the seam: propose_bracket amount and close-all limit_price", async () => {
  const posture: Posture = { killSwitch: false, autonomy: "full", scopes: ["mcp:read", "trade:propose"] };
  const bracketArgs = {
    exchange: "kucoin", pair: "BTC/USDT", side: "buy", entry_type: "limit", entry_price: 100,
    stop_price: 90, take_profits: [{ price: 110, weight: 1 }], rationale: "test",
  };
  for (const bad of ["5abc", "1,5", "0x10", "", "   ", "NaN", "Infinity"]) {
    const bracket = await callTool(posture, "propose_bracket", { ...bracketArgs, amount: bad });
    assert.equal(bracket.isError, true, `propose_bracket amount ${JSON.stringify(bad)} must be refused`);
    assert.match(answer(bracket), /needs amount > 0 in base units/, `amount ${JSON.stringify(bad)}: ${answer(bracket)}`);
    assert.equal(bracket.writes.length, 0, `amount ${JSON.stringify(bad)} must record no proposal`);
  }

  for (const bad of ["1,5", "0x10", "", "   ", "NaN", "-Infinity"]) {
    const closeAll = await callTool(posture, "propose_close_all_positions", {
      exchange: "kucoin", order_type: "limit", limit_price: bad, rationale: "test",
    });
    assert.equal(closeAll.isError, true, `propose_close_all_positions limit_price ${JSON.stringify(bad)} must be refused`);
    assert.match(answer(closeAll), /needs limit_price > 0/, `limit_price ${JSON.stringify(bad)}: ${answer(closeAll)}`);
    assert.equal(closeAll.writes.length, 0, `limit_price ${JSON.stringify(bad)} must record no proposal`);
  }
});

/* ── restore the runtime ────────────────────────────────────────────────── */

Deno.test("harness cleanup: Deno.serve restored", () => {
  Object.defineProperty(Deno, "serve", { configurable: true, writable: true, value: realServe });
  assert.ok(handler, "the handler stayed captured for the whole file");
});
