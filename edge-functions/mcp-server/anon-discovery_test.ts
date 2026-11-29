// anon-discovery_test — CS-04: unauthenticated discovery is bounded.
//   * a JSON-RPC batch carries at most MAX_RPC_BATCH calls (one 256 KiB body
//     held ~10.9k `tools/list` calls → ~300 MB of catalogue JSON);
//   * anonymous `tools/list` (the large response) goes through a per-IP
//     limiter first; initialize/ping/notifications stay static with no I/O.
// Real handler (Deno.serve captured), only fetch stubbed.
import { assert, assertEquals } from "jsr:@std/assert@0.224.0";
import { ANON_LIST_RATE_LIMIT, MAX_RPC_BATCH, TOOLS } from "./tools.ts";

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

type Call = { url: string; body: string };
async function call(body: unknown, limiterOk = true): Promise<{ status: number; json: unknown; calls: Call[] }> {
  if (!handler) throw new Error("index.ts did not call Deno.serve");
  const calls: Call[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, body: String(init?.body ?? "") });
    if (url.includes("/rpc/check_and_log_rate_limit")) {
      return Promise.resolve(new Response(JSON.stringify(limiterOk ? { ok: true, remaining: 5 } : { ok: false, retry_after_sec: 60 }), {
        status: 200, headers: { "content-type": "application/json" },
      }));
    }
    return Promise.resolve(new Response("null", { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  try {
    const res = await handler(new Request("https://stub.supabase.co/functions/v1/mcp-server", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, calls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const batch = (n: number, method: string) => Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method }));
const limiterCalls = (calls: Call[]) => calls.filter((c) => c.url.includes("/rpc/check_and_log_rate_limit"));

Deno.test("CS-04: a batch over MAX_RPC_BATCH is one Invalid Request, no per-call answers, no I/O", async () => {
  assertEquals(MAX_RPC_BATCH, 20);
  for (const method of ["ping", "tools/list"]) {
    const r = await call(batch(MAX_RPC_BATCH + 1, method));
    assert(!Array.isArray(r.json), `${method}: no per-call envelopes`);
    assertEquals((r.json as { error?: { code?: number } }).error?.code, -32600, method);
    assertEquals(r.calls.length, 0, `${method}: refused before any network/DB call`);
  }
});

Deno.test("CS-04: anonymous tools/list passes the per-IP limiter before the catalogue", async () => {
  const r = await call({ jsonrpc: "2.0", id: 7, method: "tools/list" });
  const lim = limiterCalls(r.calls);
  assertEquals(lim.length, 1, "one limiter check");
  assert(lim[0]!.body.includes(ANON_LIST_RATE_LIMIT.bucket), "anon-list bucket");
  assertEquals(((r.json as { result: { tools: unknown[] } }).result.tools).length, (TOOLS as unknown[]).length);

  const ok20 = await call(batch(MAX_RPC_BATCH, "tools/list"));
  assertEquals((ok20.json as unknown[]).length, MAX_RPC_BATCH, "a batch at the cap still answers");
  assertEquals(limiterCalls(ok20.calls).length, 1, "one limiter check per request, not per call");
});

Deno.test("CS-04: a rate-limited anonymous tools/list gets -32002 and no catalogue", async () => {
  const r = await call({ jsonrpc: "2.0", id: 8, method: "tools/list" }, false);
  const body = r.json as { id: number; error?: { code: number }; result?: unknown };
  assertEquals(body.error?.code, -32002);
  assertEquals(body.id, 8);
  assertEquals(body.result, undefined);
});

Deno.test("CS-04: initialize / ping stay static (no limiter, no I/O)", async () => {
  for (const method of ["initialize", "ping"]) {
    const r = await call({ jsonrpc: "2.0", id: 1, method });
    assertEquals(r.calls.length, 0, method);
    assert((r.json as { result?: unknown }).result !== undefined, method);
  }
});

Deno.test("anon-discovery: restore Deno.serve", () => {
  Object.defineProperty(Deno, "serve", { configurable: true, writable: true, value: realServe });
});
