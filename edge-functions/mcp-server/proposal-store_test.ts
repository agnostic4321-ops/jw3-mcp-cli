/**
 * mcp-server proposal store (C5-01).
 *
 * The setups table was dropped on 2026-10-29, so an MCP proposal that inserts
 * there fails closed ("upstream: could not record proposal") and the Diary
 * never shows what the agent offered. Every proposal must land in the SAME
 * two tables the chat path writes:
 *   agent_action_log  — status "proposed", params.tool, decided_via
 *                       "mcp-propose" (the approval card's row of record)
 *   agent_analyses    — one linked row, setup_id null, indicators carrying
 *                       proposal_kind + proposal_action_id (the Diary feed)
 */
import { strict as assert } from "node:assert";
import { recordProposal, recordProposalSet } from "./proposal-store.ts";

type Row = Record<string, unknown>;
type Insert = { table: string; payload: Row };

/** Fake admin: insert(...).select("id").single() answers { data: { id }, error }. */
function fakeAdmin(
  opts: {
    actionIds?: string[];
    analysisId?: string;
    actionError?: { message: string } | null;
    analysisError?: { message: string } | null;
  } = {},
) {
  const inserts: Insert[] = [];
  const ids = [...(opts.actionIds ?? ["action-1"])];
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
        insert: (payload: Row) => {
          inserts.push({ table, payload });
          if (table === "agent_action_log") {
            if (opts.actionError) return chain(null, opts.actionError);
            return chain({ id: ids.shift() ?? `action-${inserts.length}` });
          }
          if (table === "agent_analyses") {
            if (opts.analysisError) return chain(null, opts.analysisError);
            return chain({ id: opts.analysisId ?? "analysis-1" });
          }
          return chain({ id: "row-1" });
        },
      };
    },
  };
  return admin;
}

Deno.test("proposal store: one proposal writes an action row + a linked analysis row", async () => {
  const admin = fakeAdmin({ actionIds: ["action-7"], analysisId: "analysis-9" });
  const out = await recordProposal({
    admin: admin as never,
    userId: "u1",
    kind: "trade_setup",
    asset: "BTC",
    sentiment: null,
    summary: "breakout retest",
    indicators: { source: "mcp-harness", jev_verdict: "bullish 0.7" },
    params: { tool: "propose_trade", args: { pair: "BTC/USDT", side: "buy", entry: 100, stop: 95 } },
  });
  if (!out.ok) throw new Error(`proposal refused: ${out.error}`);
  assert.deepEqual(out.record, { action_id: "action-7", analysis_id: "analysis-9" });

  const action = admin.inserts.find((i) => i.table === "agent_action_log");
  assert.ok(action, "a proposed action row must be written");
  assert.equal(action!.payload.user_id, "u1");
  assert.equal(action!.payload.action_type, "trade_setup");
  assert.equal(action!.payload.status, "proposed");
  assert.equal(action!.payload.decided_via, "mcp-propose");
  assert.equal((action!.payload.params as Row).tool, "propose_trade");
  assert.deepEqual((action!.payload.params as Row).args, { pair: "BTC/USDT", side: "buy", entry: 100, stop: 95 });

  const analysis = admin.inserts.find((i) => i.table === "agent_analyses");
  assert.ok(analysis, "the linked analysis row must be written");
  assert.equal(analysis!.payload.setup_id, null);
  assert.equal(analysis!.payload.asset, "BTC");
  assert.equal(analysis!.payload.sentiment, null);
  assert.equal(analysis!.payload.confidence, null);
  assert.equal(analysis!.payload.summary, "breakout retest");
  const indicators = analysis!.payload.indicators as Row;
  assert.equal(indicators.source, "mcp-harness");
  assert.equal(indicators.jev_verdict, "bullish 0.7");
  assert.equal(indicators.proposal_action_id, "action-7");
  assert.equal(indicators.proposal_kind, "trade_setup");
});

Deno.test("proposal store: a refused action row writes nothing else and fails closed", async () => {
  const admin = fakeAdmin({ actionError: { message: "relation does not exist" } });
  const out = await recordProposal({
    admin: admin as never,
    userId: "u1",
    kind: "trade_setup",
    asset: "BTC",
    sentiment: null,
    summary: null,
    indicators: { source: "mcp-harness" },
    params: { tool: "propose_trade", args: {} },
  });
  assert.equal(out.ok, false);
  assert.equal(admin.inserts.filter((i) => i.table === "agent_analyses").length, 0);
});

Deno.test("proposal store: an analysis failure keeps the action row (best-effort trail)", async () => {
  const admin = fakeAdmin({ actionIds: ["action-3"], analysisError: { message: "insert denied" } });
  const out = await recordProposal({
    admin: admin as never,
    userId: "u1",
    kind: "bracket",
    asset: "ETH",
    sentiment: null,
    summary: "one entry, one stop, two TPs",
    indicators: { source: "mcp-harness" },
    params: { tool: "propose_bracket", args: {} },
  });
  if (!out.ok) throw new Error(`proposal refused: ${out.error}`);
  assert.deepEqual(out.record, { action_id: "action-3", analysis_id: null });
});

Deno.test("proposal store: a three-idea batch shares one batch_id and writes one analysis row", async () => {
  const admin = fakeAdmin({ actionIds: ["a1", "a2", "a3"], analysisId: "analysis-1" });
  const out = await recordProposalSet({
    admin: admin as never,
    userId: "u1",
    kind: "trade_ideas",
    asset: "BTC",
    sentiment: null,
    summary: "best-first trio",
    indicators: { source: "mcp-harness", batch_id: "batch-1" },
    items: [
      { tool: "propose_trade_ideas", args: { pair: "BTC/USDT" }, batch_id: "batch-1", batch_index: 0, batch_total: 3 },
      { tool: "propose_trade_ideas", args: { pair: "ETH/USDT" }, batch_id: "batch-1", batch_index: 1, batch_total: 3 },
      { tool: "propose_trade_ideas", args: { pair: "SOL/USDT" }, batch_id: "batch-1", batch_index: 2, batch_total: 3 },
    ],
  });
  if (!out.ok) throw new Error(`batch refused: ${out.error}`);
  assert.deepEqual(out.records.map((r) => r.action_id), ["a1", "a2", "a3"]);
  assert.deepEqual(out.records.map((r) => r.analysis_id), ["analysis-1", null, null]);

  const actions = admin.inserts.filter((i) => i.table === "agent_action_log");
  assert.equal(actions.length, 3);
  for (let i = 0; i < actions.length; i++) {
    const params = actions[i]!.payload.params as Row;
    assert.equal(params.batch_id, "batch-1");
    assert.equal(params.batch_index, i);
    assert.equal(params.batch_total, 3);
    assert.equal(actions[i]!.payload.action_type, "trade_ideas");
    assert.equal(actions[i]!.payload.status, "proposed");
  }
  const analyses = admin.inserts.filter((i) => i.table === "agent_analyses");
  assert.equal(analyses.length, 1, "one batch writes exactly one analysis row");
  const indicators = analyses[0]!.payload.indicators as Row;
  assert.equal(indicators.batch_id, "batch-1");
  assert.equal(indicators.proposal_action_id, "a1");
  assert.deepEqual(indicators.proposal_action_ids, ["a1", "a2", "a3"]);
});
