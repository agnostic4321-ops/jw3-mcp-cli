/**
 * MCP-FIX3 item (3) — VKS3-F2, the `get_insights` snapshot exception, RECORDED.
 *
 * `get_insights` does not fan out through `callEdge`: it hands
 * `buildInsightsSnapshot` its deps and the shared module
 * (`_shared/insights-snapshot.ts`) makes its own POSTs to
 * `${supaUrl}/functions/v1/cex-proxy` for the spot tickers and the bulk funding
 * reads. Those requests carry NO `x-jw3-hop`, so they reach a gated slug without
 * going through the binder.
 *
 * It is a read-only fan-out and cex-proxy's only `countryGate(` call site is the
 * `placeOrder` path (`cex-proxy/index.ts:1118`), so no decision changes today.
 * But `_shared` is canonical in jw3_ai and this repo must not edit the synced
 * copy, so the choice is: hide it, or record it exactly. This file records it —
 * the COUNT, the ACTIONS, and the fact that the count is zero-hop — so that a
 * change in either direction fails HERE, visibly, instead of shipping as a
 * silent widening of the exception.
 *
 * The jw3_ai-side fix (thread `hopHeaders` into `InsightsSnapshotDeps` and
 * spread it in `getInsights`' postJson/getJson) is written into the lane report's
 * `out_of_scope`; when it lands, the source pin below fails and says so.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/insights_hop_test.ts
 */
import { strict as assert } from "node:assert";
import { HOP_HEADER } from "../_shared/internal-hop.ts";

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
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
await import("./index.ts");

const USER = "aaaaaaaa-1111-4111-8111-111111111111";
const TOKEN = "jw3_mcp_test_token";
const CLIENT_IP = "203.0.113.7";

type Call = { url: string; method: string; body: string; headers: Record<string, string> };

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
      return jsonRes([{ id: "c1", exchange: "kucoin", status: "active", user_id: USER }]);
    }
    if (path.includes("/rest/v1/diary_entries")) {
      if (method === "POST" || method === "PATCH") {
        return representation ? jsonRes({ id: "row-1" }, 201) : new Response(null, { status: 201 });
      }
      return jsonRes([{
        fees_usd: 0.4,
        pnl_usd: 2.5,
        venue: "kucoin",
        exchange: "kucoin",
        closed_at: "2026-11-16T10:00:00.000Z",
      }]);
    }
    if (path.includes("/rest/v1/")) return jsonRes([]);
    if (path.includes("/functions/v1/")) {
      // Market proxies / perp venues. One plausible read per upstream so the
      // snapshot BUILD succeeds (a totally empty one is reported as an error by
      // the module, which would hide the fan-out we are here to count).
      let action = "";
      try {
        action = String((JSON.parse(body || "{}") as { action?: unknown }).action ?? "");
      } catch { /* GET or unparsed */ }
      if (action === "ticker") return jsonRes({ ok: true, data: { price: 60_000, change24hPct: 1.5 } });
      if (action === "funding") {
        return jsonRes({
          ok: true,
          data: { funding: [{ symbol: "BTC/USDT", rawRate: 0.0001, periodHours: 8 }] },
        });
      }
      if (action === "markets") return jsonRes({ ok: true, data: { markets: [{ volume24hUsd: 1_000_000 }] } });
      return jsonRes({ ok: true, data: [] });
    }
    return jsonRes([]);
  };
  return { calls, fetch: fn as typeof fetch };
}

async function callTool(tool: string, args: Record<string, unknown>): Promise<{
  isError: boolean;
  text: string;
  calls: Call[];
}> {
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
        "cf-connecting-ip": CLIENT_IP,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }));
    const json = (await res.json()) as Record<string, unknown>;
    const result = (json.result ?? {}) as { content?: Array<{ text?: unknown }>; isError?: unknown };
    return {
      isError: result.isError === true,
      text: String(result.content?.[0]?.text ?? ""),
      calls: stub.calls,
    };
  } finally {
    globalThis.fetch = orig;
  }
}

/* ── the recorded exception ─────────────────────────────────────────────── */

/**
 * MEASURED at the fetch seam on this head: **9**. `insights-snapshot.ts` fans
 * out to `cex-proxy` for 2 spot tickers (`ticker:btc`, `ticker:eth`) and for the
 * bulk funding read of each of the 7 `CEX_VENUES` (binance, bybit, kucoin,
 * gateio, bitget, bingx, kraken) — 9 read-only requests, none of them hopped.
 * (VKS3-F2 reports 11; the seam measures 9. The 13 "relay calls" in the SHIP3
 * A/B are these 9 plus the 4 DEX venue reads, which are not cex-proxy.)
 *
 * Set this number to what the seam measures; it is deliberately a literal, not a
 * computed length, so a change upstream cannot pass by agreeing with itself.
 */
const RECORDED_CEX_READS = 9;

Deno.test("get_insights: the snapshot fan-out reaches cex-proxy WITHOUT a hop — the recorded exception, with its count", async () => {
  const answer = await callTool("get_insights", { days: 7 });
  assert.equal(answer.isError, false, `get_insights must answer, got: ${answer.text.slice(0, 300)}`);

  const cex = answer.calls.filter((c) => c.url.includes("/functions/v1/cex-proxy"));
  const actions: string[] = [];
  for (const c of cex) {
    try {
      actions.push(String((JSON.parse(c.body || "{}") as { action?: unknown }).action ?? ""));
    } catch {
      actions.push("(unparsed body)");
    }
  }

  // The EXCEPTION, recorded as a shape: read-only actions only, and the exact
  // count. A new source in the fan-out, a dropped venue, or a gated WRITE
  // appearing here all change one of these two assertions.
  assert.deepEqual(
    actions,
    [
      "ticker",
      "ticker",
      ...["binance", "bybit", "kucoin", "gateio", "bitget", "bingx", "kraken"].map(() => "funding"),
    ],
    `the snapshot fan-out changed shape: ${JSON.stringify(actions)}`,
  );
  assert.equal(
    cex.length,
    RECORDED_CEX_READS,
    `the recorded exception count moved: measured ${cex.length}, pinned ${RECORDED_CEX_READS} — ` +
      "re-measure it, update this pin AND the report's f2_exception, and check whether the jw3_ai hop fix landed",
  );

  // The zero-hop half: this is what makes it an exception rather than a covered path.
  const hopped = cex.filter((c) => c.headers[HOP_HEADER] !== undefined);
  assert.equal(
    hopped.length,
    0,
    `the snapshot fan-out now carries ${HOP_HEADER} — the jw3_ai fix landed; delete this exception record and assert the hop instead`,
  );

  // And the source itself: no hop binder in the synced module. If someone adds one
  // there, this fails rather than silently leaving a stale "exception" on record.
  const src = Deno.readTextFileSync(new URL("../_shared/insights-snapshot.ts", import.meta.url));
  assert.equal(
    src.includes("hopHeaders"),
    false,
    "insights-snapshot.ts grew a hop binder — the jw3_ai fix landed; update this record and the report",
  );
  assert.match(
    src,
    /postJson\(venueUrl\("cex-proxy", body\), body,/,
    "the cex-proxy funding fan-out moved: re-read it before trusting this exception",
  );
});
