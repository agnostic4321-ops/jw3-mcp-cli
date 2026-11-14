/**
 * mcp-server execute_trade handler: the autonomous-path guards the app path
 * already has (C5-05), the atomic idempotency arbiter (C5-07) and agentId
 * forwarding (C5-06).
 *
 * These tests drive handleExecuteTrade with a fake admin + a scripted
 * cex-proxy, exactly as tools_test.ts drives it, so every refusal is proven
 * to happen BEFORE an order is dispatched.
 */
import { strict as assert } from "node:assert";
import { handleExecuteTrade } from "./execute.ts";

type Row = Record<string, unknown>;
type Insert = { table: string; payload: Row };

type FakeOpts = {
  /** Answers for successive agent_action_log selects (the replay lookup). */
  priorOutcomes?: Array<Array<{ status: string; result: unknown }>>;
  /** idempotency_keys insert results, in order; "23505" = a rival claim won. */
  claims?: Array<"ok" | "23505">;
  /** cex-proxy answers by action; ticker defaults to { price: 100 }. */
  edge?: Record<string, unknown>;
};

function fakeAdmin(opts: FakeOpts = {}) {
  const inserts: Insert[] = [];
  const prior = [...(opts.priorOutcomes ?? [])];
  const claims = [...(opts.claims ?? [])];
  let claimIndex = 0;
  const chain = (data: unknown, error: unknown = null): Record<string, unknown> => {
    const self: Record<string, unknown> = { data, error };
    for (const m of ["select", "eq", "gte", "filter", "order", "limit", "single", "maybeSingle", "in"]) {
      self[m] = (..._a: unknown[]) => self;
    }
    return self;
  };
  const admin = {
    inserts,
    from(table: string) {
      return {
        select: (..._a: unknown[]) => {
          if (table === "exchange_connections") {
            return chain([{ id: "c1", exchange: "kucoin", status: "active" }]);
          }
          if (table === "agent_action_log") return chain(prior.length > 1 ? prior.shift()! : (prior[0] ?? []));
          if (table === "risk_limits") return chain(null);
          return chain([]);
        },
        insert: (payload: Row) => {
          inserts.push({ table, payload });
          if (table === "idempotency_keys") {
            const verdict = claims[claimIndex++] ?? "ok";
            if (verdict === "23505") {
              return chain(null, { code: "23505", message: "duplicate key value violates unique constraint" });
            }
            return chain({ key: (payload as Row).key });
          }
          return chain({ id: `${table}-${inserts.length}` });
        },
        update: (payload: Row) => {
          inserts.push({ table, payload });
          return chain([]);
        },
      };
    },
  };
  return admin;
}

/** Scripted cex-proxy: records every call, answers per action. */
function fakeEdge(opts: FakeOpts = {}) {
  const calls: Array<{ slug: string; body: Row }> = [];
  const edge = opts.edge ?? {};
  const callEdge = (_base: string, _auth: string, slug: string, body: Row, _ms?: number) => {
    calls.push({ slug, body });
    const action = String(body.action ?? "");
    if (action === "ticker") return Promise.resolve({ price: 100 });
    if (action in edge) return Promise.resolve(edge[action]);
    return Promise.resolve({ ok: true, orderId: "order-1" });
  };
  const dispatched = () => calls.filter((c) => String(c.body.action ?? "") === "placeOrder");
  return { calls, callEdge, dispatched };
}

function ctxFor(admin: ReturnType<typeof fakeAdmin>, edge: ReturnType<typeof fakeEdge>) {
  return {
    admin: admin as never,
    userId: "u1",
    supaUrl: "https://x",
    authHeader: "Bearer t",
    viaPat: false,
    scopes: [],
    callEdge: edge.callEdge as never,
  };
}

async function toolPayload(res: Response): Promise<Row> {
  const body = await res.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
  const text = body.result.content[0]?.text ?? "";
  let parsed: Row;
  try {
    parsed = JSON.parse(text) as Row;
  } catch {
    // toolError emits a labeled plain-text envelope, never JSON.
    parsed = { message: text };
  }
  return { ...parsed, __isError: body.result.isError === true };
}

const TICKET = { exchange: "kucoin", pair: "BTC/USDT", side: "buy", amount: "0.5" };

Deno.test("execute_trade: a limit more than 20% from the mark is refused, nothing is dispatched", async () => {
  const admin = fakeAdmin();
  const edge = fakeEdge();
  const res = await handleExecuteTrade(ctxFor(admin, edge), "id-1", {
    ...TICKET,
    type: "limit",
    price: "50",
  }) as Response;
  const out = await toolPayload(res);
  assert.equal(out.__isError, true, "a far limit must be a tool error, not a dispatch");
  assert.match(String(out.error ?? out.message ?? ""), /^validation: execute_trade limit price is more than 20% from the live mark/);
  assert.equal(edge.dispatched().length, 0, "a refused limit must never reach the venue");
});

Deno.test("execute_trade: a limit within 20% of the mark dispatches and reports the risk-priced notional", async () => {
  const admin = fakeAdmin();
  const edge = fakeEdge();
  const res = await handleExecuteTrade(ctxFor(admin, edge), "id-2", {
    ...TICKET,
    type: "limit",
    price: "95",
  }) as Response;
  const out = await toolPayload(res);
  assert.equal(out.__isError, false, `dispatch expected, got ${JSON.stringify(out)}`);
  const sent = edge.dispatched();
  assert.equal(sent.length, 1, "a close limit must dispatch exactly once");
  assert.equal(sent[0]!.body.type, "limit");
  assert.equal(sent[0]!.body.price, "95");
  const estimate = out.notionalEstimate as Row;
  assert.equal(estimate.notionalUsd, 50, "notional prices at the WORSE of limit (95) and mark (100)");
});
