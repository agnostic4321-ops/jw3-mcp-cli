/**
 * MCP-FIX3 item (1) — `reserve_sweep` at the FETCH SEAM: every request it makes
 * to `cex-proxy` carries the signed `x-jw3-hop`.
 *
 * VKS3-F1 (blocker): `reserve.ts` called `callEdge("cex-proxy", …)` three times
 * without the hop — the `balancesAll` read and both live `transferReserve` legs
 * reached a GATED callee with no header at all. The unit-level pin in
 * `hop_test.ts` could not see it because that pin listed files by hand; this
 * file closes the other half: it drives the REAL handler through a real
 * JSON-RPC `tools/call` with only `fetch` stubbed, and reads the headers that
 * actually went out.
 *
 * Why the seam and not the call: a handler can pass a hop and still lose it
 * (a spread overridden later, a binder rebuilt without the request). What the
 * relay sees is the only thing the country gate can honour, so that is what is
 * asserted here.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/reserve_hop_test.ts
 */
import { strict as assert } from "node:assert";
import { HOP_HEADER, verifyInternalHop } from "../_shared/internal-hop.ts";

/* ── the real handler, without binding a port ───────────────────────────── */

type Handler = (req: Request) => Promise<Response>;
let handler: Handler | null = null;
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
// The hop key is derived from this secret, exactly as the deployed function has
// it. Without it the emitter fails closed and mints nothing.
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
await import("./index.ts");

/* ── the transport stub (records headers) ───────────────────────────────── */

const USER = "aaaaaaaa-1111-4111-8111-111111111111";
const TOKEN = "jw3_mcp_test_token";
const CLIENT_IP = "203.0.113.7";
const SERVICE_KEY = "test-service-role-key";

type Call = { url: string; method: string; body: string; headers: Record<string, string> };

const CEX_ANSWERS: Record<string, unknown> = {
  // 100 free USDT on a keep of 10 → a 90 USDT sweep, so BOTH legs fire.
  balancesAll: { accounts: { futures: [{ asset: "USDT", free: 100, total: 100 }] } },
  transferReserve: { ok: true, transferId: "tr-1" },
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubTransport() {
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
    const headers: Record<string, string> = {};
    new Headers((init?.headers ?? {}) as HeadersInit).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    calls.push({ url: url.href, method, body, headers });

    const path = url.pathname;
    const prefer = headers["prefer"] ?? "";
    const wantsObject = (headers["accept"] ?? "").includes("pgrst.object");
    const representation = prefer.includes("return=representation");

    if (path.endsWith("/rest/v1/rpc/check_and_log_rate_limit")) return jsonRes({ ok: true, remaining: 60 });
    if (path.includes("/rest/v1/mcp_tokens")) {
      if (method === "PATCH") return new Response(null, { status: 204 });
      const row = { user_id: USER, scopes: ["mcp:read", "trade:execute"], expires_at: null };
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
      const id = (url.searchParams.get("id") ?? "").replace(/^eq\./, "");
      return jsonRes([{ id: id || "c1", exchange: "kucoin", status: "active", user_id: USER }]);
    }
    if (path.includes("/rest/v1/agent_action_log") || path.includes("/rest/v1/sweeps")) {
      if (method === "POST" || method === "PATCH") {
        return representation ? jsonRes({ id: "row-1" }, 201) : new Response(null, { status: 201 });
      }
      return jsonRes([]);
    }
    if (path.endsWith("/functions/v1/cex-proxy")) {
      let action = "";
      try {
        action = String((JSON.parse(body) as { action?: unknown }).action ?? "");
      } catch { /* keep the empty action */ }
      return jsonRes(CEX_ANSWERS[action] ?? { ok: true });
    }
    if (path.includes("/functions/v1/")) return jsonRes({ ok: true, data: [] });
    return jsonRes([]);
  };
  return { calls, fetch: fn as typeof fetch };
}

type Answer = {
  status: number;
  isError: boolean;
  text: string;
  rpcError: string;
  cex: Array<{ action: string; leg?: string; headers: Record<string, string> }>;
};

/** One real JSON-RPC `tools/call`, driven through the captured handler. */
async function callTool(tool: string, args: Record<string, unknown>): Promise<Answer> {
  if (!handler) throw new Error("index.ts did not call Deno.serve — harness cannot reach the handler");
  const stub = stubTransport();
  const orig = globalThis.fetch;
  globalThis.fetch = stub.fetch;
  try {
    const res = await handler(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TOKEN}`,
        // The CLI user's own address, as the platform reports it.
        "cf-connecting-ip": CLIENT_IP,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }));
    const json = (await res.json()) as Record<string, unknown>;
    const result = (json.result ?? {}) as { content?: Array<{ text?: unknown }>; isError?: unknown };
    const cex = stub.calls
      .filter((c) => c.url.endsWith("/functions/v1/cex-proxy"))
      .map((c) => {
        const parsed = JSON.parse(c.body || "{}") as Record<string, unknown>;
        return {
          action: String(parsed.action ?? ""),
          ...(parsed.leg === undefined ? {} : { leg: String(parsed.leg) }),
          headers: c.headers,
        };
      });
    return {
      status: res.status,
      isError: result.isError === true,
      text: String(result.content?.[0]?.text ?? ""),
      rpcError: String((json.error as { message?: unknown } | undefined)?.message ?? ""),
      cex,
    };
  } finally {
    globalThis.fetch = orig;
  }
}

/* ── the seam ───────────────────────────────────────────────────────────── */

Deno.test("reserve_sweep: all THREE cex-proxy requests carry x-jw3-hop (target cex-proxy, the CLI user's ip and sub)", async () => {
  const answer = await callTool("reserve_sweep", { exchange: "kucoin", keep: 10, dryRun: false });
  assert.equal(answer.isError, false, `a live sweep must dispatch, got: ${answer.text || answer.rpcError}`);

  // The three requests, in order: the balances read, then the two legs.
  assert.deepEqual(
    answer.cex.map((c) => c.action),
    ["balancesAll", "transferReserve", "transferReserve"],
    `expected the balances read plus both live legs, got ${JSON.stringify(answer.cex.map((c) => c.action))}`,
  );
  assert.deepEqual(
    answer.cex.slice(1).map((c) => c.leg),
    ["futures-to-main", "main-to-trade"],
    "leg 1 then leg 2, in that order",
  );

  for (const request of answer.cex) {
    const header = request.headers[HOP_HEADER];
    assert.ok(
      header,
      `${request.action}${request.leg ? `/${request.leg}` : ""} reached cex-proxy without ${HOP_HEADER} — ` +
        "the relay would judge this call on the function's egress region (VKS3-F1)",
    );
    const verdict = verifyInternalHop(header, {
      target: "cex-proxy",
      identity: { kind: "pat", sub: USER },
      serviceKey: SERVICE_KEY,
      now: Math.floor(Date.now() / 1000),
    });
    assert.ok(verdict.ok, `the callee must accept the hop (${verdict.ok ? "" : verdict.reason})`);
    assert.equal(verdict.ip, CLIENT_IP, "chain rule (b): the CLI user's own cf-connecting-ip");
    assert.equal(verdict.sub, USER, "the hop names the authenticated user");
  }
});

Deno.test("reserve_sweep: the sweep's OWN reads/writes to PostgREST carry no hop (only gated relays do)", async () => {
  // Same call, inspected outside the cex-proxy legs: a hop on a PostgREST write
  // would be a claim riding to a service that never gates.
  const stub = stubTransport();
  const orig = globalThis.fetch;
  globalThis.fetch = stub.fetch;
  try {
    await handler!(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TOKEN}`,
        "cf-connecting-ip": CLIENT_IP,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "reserve_sweep", arguments: { exchange: "kucoin", keep: 10, dryRun: true } },
      }),
    }));
    const hosted = stub.calls.filter((c) => c.url.includes("/rest/v1/"));
    assert.ok(hosted.length > 0, "the call must have touched PostgREST at all, or this test proves nothing");
    for (const c of hosted) {
      assert.equal(c.headers[HOP_HEADER], undefined, `${c.url} is not gated: no ${HOP_HEADER} may ride it`);
    }
    // A dry run plans and moves nothing.
    assert.equal(
      stub.calls.filter((c) => c.url.endsWith("/functions/v1/cex-proxy")).length,
      1,
      "a dry run reads balances once and stops",
    );
  } finally {
    globalThis.fetch = orig;
  }
});
