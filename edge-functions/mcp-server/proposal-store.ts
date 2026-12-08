// mcp-server/proposal-store.ts — where an MCP proposal lands (C5-01).
//
// The setups table was dropped on 2026-10-29. Every harness propose_* handler
// used to insert there, so each call failed closed ("upstream: could not
// record proposal") and the Diary never showed the proposal. The chat path
// already records proposals in the two tables the app still reads:
//
//   agent_action_log  — status "proposed", action_type = the proposal kind,
//                       params { tool, args }, decided_via "mcp-propose".
//                       This row IS the approval card.
//   agent_analyses    — ONE linked feed row, setup_id null, indicators
//                       carrying proposal_kind + proposal_action_id so the
//                       Diary can join the analysis back to its card.
//
// One implementation for all three propose handlers (trade / ideas / bracket)
// and the execute_trade trail, so the harness writes one shape, not three.
//
// Columns verified against the app baseline migrations:
//   agent_action_log { user_id, action_type, status, params, result,
//                      decided_via } — agent_action_type has trade_setup,
//                      trade_ideas, bracket (and more); agent_action_status
//                      has 'proposed'.
//   agent_analyses   { user_id, asset, sentiment, confidence, summary,
//                      indicators, setup_id } — asset and indicators are
//                      NOT NULL.
import type { ToolCtx } from "./tools.ts";

export type ProposalKind =
  | "trade_setup" | "trade_ideas" | "bracket"
  // Cycle-2 chat cards (chat-cards.ts): the same action_type the chat writes.
  | "swap" | "twap_bot" | "dca_bot" | "advanced_order" | "save_strategy"
  // Parity cards (chat-cards.ts): agent-chat PROPOSE_ACTION_TYPE values.
  | "bridge" | "trade_cex" | "trade_perps" | "limit_order" | "cancel_order" | "transfer"
  | "close_position" | "reduce_position" | "move_stop_be" | "set_exits" | "analytics"
  | "launchpad_trade" | "navigate"
  // STON.fi liquidity / farm cards (ton-defi.ts): existing enum values.
  | "invest" | "exit_invest";

/**
 * The `params` payload of one action row. `tool` + `args` are the pinned
 * shape every reader joins on; a batch adds batch_id / batch_index /
 * batch_total at the same level (never nested under args).
 */
export type ProposalParams = { tool: string; args: Record<string, unknown> } & Record<string, unknown>;

export type ProposalInput = {
  admin: ToolCtx["admin"];
  userId: string;
  kind: ProposalKind;
  /** agent_analyses.asset is NOT NULL — the base symbol or market id. */
  asset: string;
  sentiment: "bullish" | "bearish" | "neutral" | null;
  summary: string | null;
  /** Carries proposal_kind + proposal_action_id (+ batch fields). */
  indicators: Record<string, unknown>;
  params: ProposalParams;
};

export type ProposalRecord = { action_id: string; analysis_id: string | null };

/** A batch (propose_trade_ideas): one action row per item, one analysis row. */
export type ProposalSetInput = Omit<ProposalInput, "params"> & { items: ProposalParams[] };

type InsertResult = { data: { id?: string } | null; error?: { message?: string } | null };

async function insertAction(
  admin: ToolCtx["admin"],
  row: Record<string, unknown>,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  try {
    const res = await (admin.from("agent_action_log").insert(row).select("id").single() as unknown as Promise<InsertResult>);
    const id = res?.data?.id;
    if (res?.error || !id) return { ok: false, error: res?.error?.message ?? "no action row returned" };
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "action log insert threw" };
  }
}

/**
 * Write one action row per item, then ONE analysis row feeding the Diary.
 * The action row is fatal (no id → the caller must answer a tool error); the
 * analysis row is best-effort, exactly like the chat path's trail — a card
 * that exists without its feed row is recoverable, a silently dropped
 * proposal is not.
 */
export async function recordProposalSet(
  input: ProposalSetInput,
): Promise<{ ok: true; records: ProposalRecord[] } | { ok: false; error: string }> {
  const { admin, userId, kind, items } = input;
  if (items.length === 0) return { ok: false, error: "no proposal items" };
  const records: ProposalRecord[] = [];
  for (const params of items) {
    const written = await insertAction(admin, {
      user_id: userId,
      action_type: kind,
      status: "proposed",
      params: { ...params },
      decided_via: "mcp-propose",
    });
    if (!written.ok) return { ok: false, error: written.error };
    records.push({ action_id: written.id, analysis_id: null });
  }
  const first = records[0]!.action_id;
  try {
    const res = await (admin.from("agent_analyses").insert({
      user_id: userId,
      asset: input.asset,
      sentiment: input.sentiment,
      confidence: null,
      summary: input.summary,
      indicators: {
        ...input.indicators,
        proposal_kind: kind,
        proposal_action_id: first,
        ...(records.length > 1 ? { proposal_action_ids: records.map((r) => r.action_id) } : {}),
      },
      setup_id: null,
    }).select("id").single() as unknown as Promise<InsertResult>);
    if (!res?.error) records[0]!.analysis_id = res?.data?.id ?? null;
  } catch { /* trail is best-effort; the action row already persists */ }
  return { ok: true, records };
}

/** One proposal: the action row (card) plus its linked analysis row. */
export async function recordProposal(
  input: ProposalInput,
): Promise<{ ok: true; record: ProposalRecord } | { ok: false; error: string }> {
  const out = await recordProposalSet({ ...input, items: [input.params] });
  if (!out.ok) return out;
  return { ok: true, record: out.records[0]! };
}

/**
 * The execute_trade trail: an EXECUTION already has its own agent_action_log
 * row (action_type trade_cex, status executed/ failed), so this writes only
 * the Linked analysis the Diary feed reads — setup_id null (no setups table
 * any more), indicators.proposal_action_id pointing at that execution row.
 * Best-effort: execution is already recorded when this runs.
 */
export async function recordExecutionTrail(
  admin: ToolCtx["admin"],
  input: {
    userId: string;
    asset: string;
    actionId: string | null;
    summary: string | null;
    indicators: Record<string, unknown>;
  },
): Promise<string | null> {
  try {
    const res = await (admin.from("agent_analyses").insert({
      user_id: input.userId,
      asset: input.asset,
      sentiment: null,
      confidence: null,
      summary: input.summary,
      indicators: {
        ...input.indicators,
        ...(input.actionId ? { proposal_action_id: input.actionId } : {}),
      },
      setup_id: null,
    }).select("id").single() as unknown as Promise<InsertResult>);
    if (res?.error) return null;
    return res?.data?.id ?? null;
  } catch {
    return null;
  }
}
