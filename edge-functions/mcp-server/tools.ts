// mcp-server/tools.ts — MCP tool surface + transport helpers.
//
// TOOLS (moved verbatim out of index.ts) is the harness-visible contract:
// read_live_datum carries the SAME 15-param schema as agent-chat (the chat
// shape wins — see read-tools.ts), analyze_market documents the ONE shared
// JEV contract (see agent-chat/jev-gate.ts), and list_connections shares its
// copy + implementation with the chat loop. Tool names, titles, and route
// behavior are unchanged — only the home moved.
//
// PROPOSE SURFACE MAP (C10-11) — MCP propose_* vs chat propose_* executors.
// No shared executor: both sides validate separately and write the SAME two
// tables (agent_action_log = the approval card; agent_analyses = the Diary
// feed; diary_day_notes for notes), all approval-card-only, never
// auto-executed. The setups table was dropped on 2026-10-29 — nothing writes
// there any more (C5-01).
//   mcp propose_trade            → one agent_action_log row (trade_setup,
//      proposed) + one agent_analyses row. Not a setups row: the Diary
//      renders the proposed card from the action log. Chat analogue:
//      propose_trade_setup (structured card); propose_trade_cex/perps are
//      the venue-executable variants (no MCP equivalent — MCP never routes
//      to execution).
//   mcp propose_diary_note       → diary_day_notes append/replace upsert.
//      Same table + semantics as chat propose_diary_note.
//   mcp propose_trade_ideas      → one proposed action row per idea (shared
//      batch_id + batch_index/batch_total) + ONE batch agent_analyses row.
//      Same shape as chat propose_trade_ideas.
//   mcp propose_bracket          → one proposed action row (params.args
//      carries the legs) + one linked agent_analyses row. Same shape as
//      chat propose_bracket.
//   mcp propose_predict_market   → agent_analyses row, JEV-gated
//      (jev_verdict required — run analyze_market family=prediction first).
//      Same gate as chat propose_predict_market.
//   mcp propose_close_all_positions → proposal-only record, no orders placed
//      or cancelled. Same as chat propose_close_all_positions.
//   Chat cards over MCP (chat-cards.ts): the chat's own tool schema by
//      reference + validateToolArgs, one proposed agent_action_log row with
//      the chat's action_type, and a deep link to the in-app ticket —
//      propose_rwa_trade/twap/dca/schedule/strategy_plan (cycle 2) and
//      propose_swap/bridge/trade_cex/trade_perps/limit_order/cancel_order/
//      transfer/close_position/reduce_position/move_stop_be/set_exits/
//      connect/launchpad_action + navigate_trading (parity). CLI
//      `jw3 propose-card <word>` covers every one of them.
//   propose_watch → MCP create_watch / list_watches / cancel_watch save the
//      watch directly through agent-jobs handleWatchAction (owner decision
//      2026-12-05: trade:propose scope, notify-only, never trades).
//   STON.fi on TON (ton-defi.ts): read_ton_defi (positions through the
//      chat's onchain reader, pools / pool from the public STON.fi API) and
//      the approval cards propose_ton_liquidity / propose_ton_farm (no chat
//      twin yet: the app's Portfolio → TON DeFi sheet is where the user
//      reviews and signs). CLI `jw3 ton …`.
//   Chat-only (no MCP/CLI surface): propose_trade_setup (MCP propose_trade
//      writes the same trade_setup card).
import { ok } from "../_shared/respond.ts";
import { fetchWithTimeout } from "../_shared/http.ts";
import type { AnyClient } from "../_shared/clients.ts";
import type { PatPolicy } from "../_shared/pat.ts";
import { GRANTABLE_SCOPES } from "../_shared/mcp-auth.ts";
import { parseStrictDecimal } from "./strict-decimal.ts";
import { TON_DEFI_READ_RATE_LIMIT, TON_DEFI_TOOLS } from "./ton-defi-tools.ts";
import { outboundHopHeader } from "../_shared/internal-hop.ts";
import { JEV_CONSULT_CONTRACT } from "../agent-chat/jev-gate.ts";
// Canonical JEV market-param properties (C10-10): the field set MCP
// analyze_market shares with chat consult_jev. Imported — never redefined
// here, so the MCP schema moves only when the app canonical moves.
import { JEV_MARKET_PARAM_PROPERTIES } from "../_shared/jev-market-params.ts";
import {
  NEWS_BRIEF_DESCRIPTION,
  NEWS_BRIEF_PARAMETERS,
} from "../agent-chat/news-brief.ts";
import {
  LIST_CONNECTIONS_DESCRIPTION,
  LIST_CONNECTIONS_PARAMETERS,
  LIST_FILLS_DESCRIPTION,
  LIST_FILLS_PARAMETERS,
  READ_CLOSED_PNL_DESCRIPTION,
  READ_CLOSED_PNL_PARAMETERS,
  READ_DIARY_DAY_DESCRIPTION,
  READ_DIARY_DAY_PARAMETERS,
  READ_LIVE_DATUM_DESCRIPTION,
  READ_LIVE_DATUM_PARAMETERS,
  READ_RISK_LIMITS_DESCRIPTION,
  READ_RISK_LIMITS_PARAMETERS,
  RECONCILE_REALIZED_PNL_DESCRIPTION,
  RECONCILE_REALIZED_PNL_PARAMETERS,
  TOOL_MESSAGE_BUDGET_CHARS,
  TOOL_MESSAGE_HARD_CAP,
} from "../agent-chat/read-tools.ts";
import {
  READ_VENUE_BALANCES_DESCRIPTION,
  READ_VENUE_BALANCES_PARAMETERS,
} from "../_shared/venue-balances.ts";
import { proposeRwaTradeTool, READ_RWA_DESCRIPTION, READ_RWA_PARAMETERS } from "../agent-chat/rwa.ts";
import { READ_USER_PROFILE_DESCRIPTION, READ_USER_PROFILE_PARAMETERS } from "../agent-chat/user-profile.ts";
import { COMPARE_EXECUTION_DESCRIPTION, COMPARE_EXECUTION_PARAMETERS } from "../agent-chat/compare-execution.ts";
import { advancedOrderTools, proposeDcaTool, proposeScheduleTool, proposeTwapTool } from "../agent-chat/advanced-orders.ts";
import { proposeStrategyPlanTool } from "../agent-chat/strategy-plan.ts";
import { actionTools } from "../agent-chat/tools.ts";
import { proposeLaunchpadActionTool, READ_LAUNCHPADS_DESCRIPTION, READ_LAUNCHPADS_PARAMETERS } from "../agent-chat/launchpads.ts";
import { agentPredictionVenueIds } from "../agent-chat/predictions.ts";
// Venue / chain allowlists are DERIVED from the app's shared registries
// (synced byte-for-byte from jw3_ai), never re-typed here.
import { CEX_VENUES, PERPS_VENUES } from "../_shared/venues.ts";
import { PERPS_MARKET_VENUES, perpsVenueOf, type PerpsVenue } from "../_shared/perps-market.ts";
import { EVM_CHAIN_SLUGS } from "../_shared/chain-table.ts";

type ChatToolDef = { function: { name: string; description: string; parameters: Record<string, unknown> } };

/** The chat's own tool definition by name (agent-chat/tools.ts actionTools). */
function chatTool(name: string): ChatToolDef {
  const def = (actionTools as unknown as ChatToolDef[]).find((t) => t.function.name === name);
  if (!def) throw new Error(`mcp-server: chat tool ${name} is missing from agent-chat/tools.ts`);
  return def;
}

/** Approval cards over MCP: the chat tool's own schema (same args, by
 *  reference) behind the MCP approval-card copy. Approving only opens an
 *  in-app ticket the user reviews and signs (every name sits in the app's
 *  NEVER_AUTO_EXECUTE set). Cycle-2 cards first, then the parity cards
 *  (agent-chat/tools.ts actionTools) J proposes in chat. */
const CHAT_CARDS: ReadonlyArray<{ def: ChatToolDef; title: string }> = [
  { def: proposeRwaTradeTool, title: "Propose tokenized-stock trade" },
  { def: proposeTwapTool, title: "Propose TWAP order" },
  { def: proposeDcaTool, title: "Propose recurring buy (DCA)" },
  { def: proposeScheduleTool, title: "Propose scheduled card" },
  { def: proposeStrategyPlanTool, title: "Propose strategy plan" },
  { def: chatTool("propose_swap"), title: "Propose on-chain swap" },
  { def: chatTool("propose_bridge"), title: "Propose cross-chain bridge" },
  { def: chatTool("propose_trade_cex"), title: "Propose CEX order" },
  { def: chatTool("propose_trade_perps"), title: "Propose perps order" },
  { def: chatTool("propose_limit_order"), title: "Propose limit order" },
  { def: chatTool("propose_cancel_order"), title: "Propose order cancel" },
  { def: chatTool("propose_transfer"), title: "Propose wallet → CEX deposit" },
  { def: chatTool("propose_close_position"), title: "Propose position close" },
  { def: chatTool("propose_reduce_position"), title: "Propose position reduce" },
  { def: chatTool("propose_move_stop_be"), title: "Propose stop to break-even" },
  { def: chatTool("propose_set_exits"), title: "Propose position exits" },
  { def: chatTool("propose_connect"), title: "Propose connecting a source" },
  { def: proposeLaunchpadActionTool as unknown as ChatToolDef, title: "Propose launchpad action" },
  { def: chatTool("navigate_trading"), title: "Open chart / ticket" },
];

/**
 * Chat card name -> the agent_action_log.action_type the chat writes for it
 * (mirror of jw3_ai agent-chat/index.ts PROPOSE_ACTION_TYPE, which is not an
 * export; every value is an existing agent_action_type enum member).
 */
export const CHAT_CARD_ACTION_TYPE = {
  propose_rwa_trade: "swap",
  propose_twap: "twap_bot",
  propose_dca: "dca_bot",
  propose_schedule: "advanced_order",
  propose_strategy_plan: "save_strategy",
  propose_swap: "swap",
  propose_bridge: "bridge",
  propose_trade_cex: "trade_cex",
  propose_trade_perps: "trade_perps",
  propose_limit_order: "limit_order",
  propose_cancel_order: "cancel_order",
  propose_transfer: "transfer",
  propose_close_position: "close_position",
  propose_reduce_position: "reduce_position",
  propose_move_stop_be: "move_stop_be",
  propose_set_exits: "set_exits",
  propose_connect: "analytics",
  propose_launchpad_action: "launchpad_trade",
  navigate_trading: "navigate",
} as const;
export type ChatCardName = keyof typeof CHAT_CARD_ACTION_TYPE;
export const CHAT_CARD_NAMES = Object.keys(CHAT_CARD_ACTION_TYPE) as ChatCardName[];

/**
 * Cards the chat hard-gates on a fresh consult_jev verdict (app
 * agent-chat/index.ts JEV_GATED). MCP has no conversation to remember a
 * verdict in, so — like propose_predict_market — the caller passes the
 * analyze_market verdict it is citing as `jev_verdict` (required). The field
 * is stripped before the chat validator runs and recorded on the Diary row.
 */
export const JEV_REQUIRED_CARDS: ReadonlySet<ChatCardName> = new Set<ChatCardName>(["propose_trade_cex", "propose_trade_perps"]);

const JEV_VERDICT_PROPERTY = {
  type: "string",
  description: "Required: the analyze_market verdict this card cites (run analyze_market for this market first). Recorded with the card.",
};

/** The card's MCP inputSchema: the chat object itself, or (JEV cards) the chat object + jev_verdict. */
function cardSchema(name: string, params: Record<string, unknown>): Record<string, unknown> {
  if (!JEV_REQUIRED_CARDS.has(name as ChatCardName)) return params;
  return {
    ...params,
    properties: { ...(params.properties as Record<string, unknown>), jev_verdict: JEV_VERDICT_PROPERTY },
    required: [...((params.required as string[] | undefined) ?? []), "jev_verdict"],
  };
}

const chatCardTools = CHAT_CARDS.map(({ def, title }) => ({
  name: def.function.name,
  title,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    `APPROVAL CARD ONLY — NEVER auto-executed. ${def.function.description} Recorded as a proposed card; the result carries deep_link, the in-app page where the user reviews, confirms and signs. Never executes, never moves funds. Needs the trade:propose scope (PAT).` +
    (JEV_REQUIRED_CARDS.has(def.function.name as ChatCardName) ? " JEV-gated: pass jev_verdict from an analyze_market call for this market (a call without one is refused)." : ""),
  inputSchema: cardSchema(def.function.name, def.function.parameters),
}));

/* ── Market watches (create_watch / list_watches / cancel_watch; handler: ./watches.ts) ── */

type JsonSchema = { properties?: Record<string, unknown>; required?: string[] };

/** propose_watch's own field definitions (by reference), minus the card-only rationale. */
const CHAT_WATCH = (advancedOrderTools as unknown as Array<{ function: { name: string; parameters: JsonSchema } }>)
  .find((t) => t.function.name === "propose_watch");
if (!CHAT_WATCH) throw new Error("mcp-server: propose_watch is missing from agent-chat/advanced-orders.ts");
const WATCH_PROPS = CHAT_WATCH.function.parameters.properties ?? {};

export const WATCH_TOOL_NAMES = ["create_watch", "list_watches", "cancel_watch"] as const;
export type WatchToolName = typeof WATCH_TOOL_NAMES[number];

export const WATCH_TOOLS = [
  {
    name: "create_watch",
    title: "Create a market watch",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      "NOTIFY-ONLY, NEVER TRADES: save a one-shot watch on a Hyperliquid perps market (price_above / price_below a USD threshold, or funding_flip when the funding sign changes). It fires once and messages the user per their quiet mode, then stops; it expires after `days` (default 7). Same rules as the in-app agent's watch card: the coin must be listed on Hyperliquid (PEPE resolves to kPEPE with the threshold ×1000, explained in `notice`), a price condition that already holds is stored unarmed and fires only after a real cross (`already_met`, `notice`), and the plan caps active watches. Pass idempotency_key to make retries create one watch. Needs the trade:propose scope (PAT).",
    inputSchema: {
      type: "object",
      properties: {
        kind: WATCH_PROPS.kind,
        coin: WATCH_PROPS.coin,
        threshold: WATCH_PROPS.threshold,
        days: WATCH_PROPS.days,
        note: WATCH_PROPS.note,
        locale: { type: "string", description: "Optional UI language for the alert text (en, ru, es, fr, ar, zh)." },
        idempotency_key: { type: "string", description: "Optional retry key (max 100 chars): the same key returns the watch it already created." },
      },
      required: ["kind", "coin"],
      additionalProperties: false,
    },
  },
  {
    name: "list_watches",
    title: "List market watches",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "READ-ONLY: the user's active and fired market watches (newest first, up to 50): id, kind, coin, threshold, note, state, armed, created/expires/fired times and the fired value.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cancel_watch",
    title: "Cancel a market watch",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    description: "Cancel one ACTIVE market watch by id (from list_watches). Notify-only: no order exists to cancel. Never consults the plan. Needs the trade:propose scope (PAT).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Watch id (uuid) from list_watches or create_watch." } },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

/** Shared analyze_market parameters — the same JEV verdict as chat
 *  consult_jev (see agent-chat/jev-gate.ts + agent-chat/tools.ts),
 *  minus the chat-only token_id (see _shared/jev-market-params.ts).
 *  properties IS the canonical object (identity, not a copy);
 *  required stays ["family"]. */
export const ANALYZE_MARKET_PARAMETERS = {
  type: "object",
  properties: JEV_MARKET_PARAM_PROPERTIES,
  required: ["family"], additionalProperties: false,
};

/**
 * The harness `read_live_datum` schema: the shared chat schema FIELD FOR
 * FIELD plus the one legacy flag older CLI versions still send.
 *
 * R1 deleted `withExits` from the app's READ_LIVE_DATUM_PARAMETERS, so a
 * harness that re-used the shared object would start rejecting every
 * daemon/loop/market/watchdog/heat/monitor call after the next sync. This
 * wrapper is the compat layer (PV-24) — it is NOT a fork: every other field
 * is the shared object by reference.
 *
 * The annotation is structural on purpose: `typeof READ_LIVE_DATUM_PARAMETERS`
 * would re-narrow the moment the shared object drops the flag, which is
 * exactly what this wrapper must survive.
 */
export const HARNESS_READ_LIVE_DATUM_PARAMETERS: {
  type: string;
  properties: Record<string, unknown>;
  required: string[];
  additionalProperties: boolean;
} = {
  ...READ_LIVE_DATUM_PARAMETERS,
  properties: {
    ...READ_LIVE_DATUM_PARAMETERS.properties,
    withExits: {
      type: "boolean",
      // Keep the shared copy's wording while it still exists; fall back to the
      // same explanation after R1 removes it.
      description: (READ_LIVE_DATUM_PARAMETERS.properties as Record<string, { description?: string }>)
          .withExits?.description ??
        "Accepted for backward compatibility (older CLI versions send it): positions reads always carry their resting venue-native exit legs as exits[] with TP/SL triggers across all CEX venues, or exitsUnknown:true when the stops book could not be read. Other kinds ignore it.",
    },
  },
};

export const TOOLS = [
  {
    name: "read_live_datum",
    title: "Read live market / account datum",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: READ_LIVE_DATUM_DESCRIPTION,
    inputSchema: HARNESS_READ_LIVE_DATUM_PARAMETERS,
  },
  {
    name: "analyze_market",
    title: "JEV market verdict",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: JEV_CONSULT_CONTRACT,
    inputSchema: ANALYZE_MARKET_PARAMETERS,
  },
  {
    name: "read_diary_day",
    title: "Read diary day",
    annotations: { readOnlyHint: true },
    description: READ_DIARY_DAY_DESCRIPTION,
    inputSchema: READ_DIARY_DAY_PARAMETERS,
  },
  {
    name: "list_connections",
    title: "List CEX connections",
    annotations: { readOnlyHint: true },
    description: LIST_CONNECTIONS_DESCRIPTION,
    inputSchema: LIST_CONNECTIONS_PARAMETERS,
  },
  {
    name: "propose_trade",
    title: "Propose trade setup",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "APPROVAL CARD ONLY — NEVER auto-executed: propose a trade setup for the user to approve in-app (Diary → setups → Send to ticket). Never executes, never moves funds. Needs the trade:propose scope (PAT).",
    inputSchema: { type: "object", properties: {
      asset: { type: "string", description: "Base symbol, e.g. BTC" },
      pair: { type: "string", description: "e.g. BTC/USDT" },
      venue: { type: "string", description: "CEX slug or perps venue" },
      side: { type: "string", enum: ["buy", "sell", "long", "short"], description: "Side to propose: buy|sell (long|short accepted as aliases, normalized to buy|sell)" },
      entry: { type: "number", description: "Entry price, must be > 0" },
      stop: { type: "number", description: "Stop-loss price, must be > 0" },
      size_usd: { type: "number", description: "Suggested size in USD, must be > 0" },
      thesis: { type: "string", description: "One-paragraph rationale" },
      timeframe: { type: "string", description: "e.g. 4h" },
      jev_verdict: { type: "string", description: "Optional caller-supplied JEV verdict captured alongside the proposal" },
      invalidation: { type: "string", description: "Optional invalidation note captured alongside the proposal" },
      kronos_direction: { type: "string", enum: ["up", "down", "flat"], description: "Optional Kronos oracle vote direction" },
      kronos_expected_move_pct: { type: "number", description: "Optional Kronos expected move in percent" },
      kronos_horizon: { type: "number", description: "Optional Kronos horizon (positive integer)" },
      kronos_captured_at: { type: "string", description: "Optional ISO timestamp of the Kronos vote" },
    }, required: ["pair", "side", "entry", "stop"], additionalProperties: false },
  },
  {
    name: "propose_diary_note",
    title: "Propose diary note",
    // Direct diary write (no in-app approval): mode "replace" overwrites the
    // day's note, so it is destructive (AGENT-09).
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    description: "Append (default) or replace a markdown note on one diary day (diary_day_notes upsert — the same append/replace write the agent-chat approval path and daily_prep perform). Diary-only: never executes a trade, never moves funds. Needs the trade:propose scope (PAT).",
    inputSchema: { type: "object", properties: {
      day: { type: "string", description: "Day in YYYY-MM-DD format (default today UTC)" },
      body_md: { type: "string", description: "Markdown note content, 1..4000 chars (longer bodies are cut)" },
      mode: { type: "string", enum: ["append", "replace"], description: "append (default) or replace the day's note" },
    }, required: ["body_md"], additionalProperties: false },
  },
  {
    name: "propose_trade_ideas",
    title: "Propose trade ideas",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "APPROVAL CARD ONLY — NEVER auto-executed: propose 1–3 personalized trade opportunities (best-first) for in-app approval. Each idea is recorded as a proposed setup row (Diary → setups → Send to ticket) plus one batch trail row. Never executes, never moves funds. Needs the trade:propose scope (PAT).",
    inputSchema: { type: "object", properties: {
      ideas: { type: "array", description: "1–3 trade ideas, best-first. Each: pair (e.g. BTC/USDT), side buy|sell (long|short accepted as aliases), entry > 0, stop > 0 (long: stop<entry, short: stop>entry), targets 1–3x {price>0, weight (or fraction) 0..1}, thesis (required)." },
      rationale: { type: "string", description: "One-sentence why-now for the batch" },
      jev_verdict: { type: "string", description: "Optional caller-supplied JEV verdict captured alongside the batch (run analyze_market first for a fresh one)" },
    }, required: ["ideas", "rationale"], additionalProperties: false },
  },
  {
    name: "propose_bracket",
    title: "Propose bracket order",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "APPROVAL CARD ONLY — NEVER auto-executed: propose one atomic bracket (entry + protective stop + 1–3 OCO take-profits) for in-app approval. Recorded as a proposed setup row (Diary → setups → Send to ticket). Never executes, never moves funds. Needs the trade:propose scope (PAT).",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "CEX slug, e.g. kucoin" },
      pair: { type: "string", description: "e.g. BTC/USDT" },
      side: { type: "string", enum: ["buy", "sell", "long", "short"], description: "buy = long, sell = short" },
      entry_type: { type: "string", enum: ["market", "limit"], description: "market = fill now; limit = resting entry at entry_price" },
      entry_price: { type: "number", description: "Required when entry_type=limit. Must be > 0." },
      amount: { type: "string", description: "Base amount, e.g. 0.05. Must be > 0." },
      stop_price: { type: "number", description: "Protective stop. Long: below entry; short: above. Must be > 0." },
      fee_usd: { type: "number", description: "All-in fee in USD. Omit or null if unknown — never 0-substituted." },
      take_profits: { type: "array", description: "1–3 take-profit legs {price > 0, weight (or fraction) 0..1 of position}. Weights should sum to ~1." },
      rationale: { type: "string", description: "One-sentence why-now" },
    }, required: ["exchange", "pair", "side", "entry_type", "amount", "stop_price", "take_profits", "rationale"], additionalProperties: false },
  },
  {
    name: "propose_predict_market",
    title: "Propose prediction trade",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "APPROVAL CARD ONLY — NEVER auto-executed: propose a prediction-market trade for in-app approval. JEV-gated: pass the consult_jev family=prediction verdict (run analyze_market first) — a call without one is refused. Recorded as a proposal trail row. Never executes, never moves funds. Needs the trade:propose scope (PAT).",
    inputSchema: { type: "object", properties: {
      market_id: { type: "string", description: "Exact venue market id from read_live_datum kind=predictions: Polymarket conditionId or slug, Opinion market id, Hyperliquid outcome id (o<outcome> / q<question>), or Predict.fun numeric market id" },
      question: { type: "string", description: "Optional human-readable question, for UI display" },
      side: { type: "string", enum: ["yes", "no"], description: "Outcome to buy" },
      amount: { type: "number", description: "Optional amount to spend in the venue's settlement asset (must be > 0 when provided)" },
      venue: { type: "string", enum: [...agentPredictionVenueIds()], description: "Default polymarket. The same venues the in-app agent proposes on (agentPredictionVenueIds: Predict.fun only once configured); every listed venue is executable in-app — the card opens the ticket and the user signs." },
      jev_verdict: { type: "string", description: "The consult_jev family=prediction verdict (run analyze_market first) — required" },
      confidence: { type: "number", description: "Optional agreement-weighted conviction 0–1" },
      rationale: { type: "string", description: "Why this market and side now" },
    }, required: ["market_id", "side", "rationale", "jev_verdict"], additionalProperties: false },
  },
  {
    name: "propose_close_all_positions",
    title: "Propose close-all",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "APPROVAL CARD ONLY — NEVER auto-executed: propose flattening EVERY open position at once (or one venue/pair scope) for in-app approval. Records the proposal only — no order is placed, nothing is cancelled. Needs the trade:propose scope (PAT).",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "Optional CEX slug to flatten one venue only. Omit for every connected venue." },
      pair: { type: "string", description: "Optional pair filter (e.g. BTC/USDT) — flatten only this market. Omit for everything." },
      order_type: { type: "string", enum: ["market", "limit"], description: "Default market." },
      limit_price: { type: "string", description: "Required for order_type=limit." },
      rationale: { type: "string", description: "Why flatten now" },
    }, required: ["rationale"], additionalProperties: false },
  },
  {
    name: "read_onchain_balances",
    title: "Read onchain balances",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: "DEPRECATED — use read_live_datum kind=onchain: this alias runs the exact same reader and returns the same shape, and it stays only for older CLI versions. Read-only onchain wallet balances across EVM/Solana/TON/Tron/BTC via the balance cache + public RPCs. Server resolves the user's wallet addresses itself (addresses only, never keys). The chains filter uses canonical slugs and matches non-EVM chains exactly — `sol` never matches `solana`, `bitcoin` reads as `btc`; one linked EVM address is readable on any requested EVM chain. TON matches by chain slug, not address form — raw (0:…), bounceable (EQ…) and non-bounceable (UQ…) versions of one wallet resolve to the same balance. Every linked wallet and every requested chain gets an explicit row in `reads` (ok | empty | invalid-address | no-wallet): lowercased Solana/Tron rows surface as invalid-address with a re-link hint instead of vanishing.",
    inputSchema: { type: "object", properties: {
      chains: { type: "string", description: "Optional comma list of canonical chain slugs, e.g. ethereum,solana. Non-EVM slugs (solana, ton, tron, btc) match exactly — no aliases or substrings; ton covers every TON address version. EVM slugs expand: one linked EVM address reads on any requested EVM chain." },
    }, additionalProperties: false },
  },
  {
    name: "read_venue_balances",
    title: "Read venue-held balances",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: READ_VENUE_BALANCES_DESCRIPTION,
    inputSchema: READ_VENUE_BALANCES_PARAMETERS,
  },
  {
    name: "close_position",
    title: "Close CEX position",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: "Close an open CEX futures position (or reduce it) with a reduce-only market order. Real money. Needs the trade:execute scope. EXITS ARE NEVER BLOCKED BY THE KILL SWITCH (owner decision D4): a close, a reduce-only order and a cancel always pass, and the switch plus autonomy=propose_only stop only NEW positions. NEVER touch positions the user marked manual unless explicitly asked.",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "CEX slug, e.g. kucoin" },
      connectionId: { type: "string", description: "CEX connection id (see list_connections). Takes precedence over exchange." },
      pair: { type: "string", description: "e.g. BTC/USDT" },
      side: { type: "string", enum: ["long", "short"], description: "Side of the OPEN position" },
      size: { type: "string", description: "Size to close, in the unit the positions tool reported for this venue — contracts on OKX swaps, the contract's own size on Kraken, base units elsewhere. Omit to close the whole leg on the named side: okx, binance, bybit, bitget, gateio, kucoin, bingx and kraken close it, mexc and coinbase refuse (no close path). Or pass a smaller amount to reduce partially" },
    }, required: ["exchange", "pair", "side"], additionalProperties: false },
  },
  {
    name: "set_exits",
    title: "Arm position exits",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    description: "Arm or replace venue-native SL and/or TP on an open CEX position. Spot legs work on every venue; a LINEAR (futures) leg only on binance, bybit, okx, kucoin, gateio, bitget, bingx and kraken — mexc and coinbase have no linear exit path and refuse one. Clears existing stops on the pair and arms the new legs sized against the live position. EXITS ARE NEVER BLOCKED BY THE KILL SWITCH (owner decision D4): arming or replacing a stop or target always lands, including while the switch is on or autonomy is propose_only. Needs the trade:execute scope. The server reads the live position's mode and sends each venue its documented CLOSE form (hedge: Bitget tradeSide=close, BingX positionSide, OKX posSide; one-way: reduce-only), and refuses with nothing cancelled and no leg sent when the mode cannot be read.",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "CEX slug, e.g. binance, bybit, okx, kucoin, gateio, mexc, bitget, bingx, coinbase, kraken" },
      connectionId: { type: "string", description: "CEX connection id (see list_connections). Takes precedence over exchange." },
      pair: { type: "string", description: "e.g. BTC/USDT" },
      slPrice: { type: "number", description: "Stop-loss trigger. Must sit on the loss side of the entry (long: below, short: above)." },
      tpPrice: { type: "number", description: "Take-profit trigger. Must sit on the profit side of the entry (long: above, short: below)." },
      market: { type: "string", enum: ["spot", "futures"], description: "Which market the open position is on (default futures). Spot needs quantity." },
      referencePrice: { type: "number", description: "The price the stop and take-profit were DERIVED FROM. The server rebases both legs onto the position's ACTUAL entry price, keeping their distances, so a fill that came in better than the reference cannot leave a take-profit on the wrong side of the entry (where its trigger is already satisfied and it would close the position instantly for a fee)." },
      quantity: { type: "number", description: "Spot only: position size in base units (the venue reports no spot position to size against)" },
    }, required: ["exchange", "pair"], additionalProperties: false },
  },
  {
    name: "cancel_order",
    title: "Cancel CEX order",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    description: "Cancel an open CEX order by order id. Needs trade:execute. CANCELS ARE NEVER BLOCKED BY THE KILL SWITCH (D4): a cancel always passes, even with the switch on or autonomy=propose_only — the switch stops NEW positions only.",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "CEX slug, e.g. kucoin" },
      connectionId: { type: "string", description: "CEX connection id (see list_connections). Takes precedence over exchange." },
      orderId: { type: "string", description: "Venue order id to cancel" },
      pair: { type: "string", description: "e.g. BTC/USDT (helps venue routing)" },
      market: { type: "string", enum: ["spot", "futures"], description: "Optional market scope. Omit to search both." },
    }, required: ["exchange", "orderId"], additionalProperties: false },
  },
  {
    name: "list_open_orders",
    title: "List open CEX orders",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: "READ-ONLY: resting open orders across the user's CEX connections (spot + futures) — the same per-venue envelope as agent-chat kind=open_orders ({kind, observedAt, venues:[{connectionId, exchange, label, ok, orders, count}]}). Narrow with exchange and/or connectionId, filter one market with pair; omit all three to fan out across every active connection. An empty book reads as no resting orders, never as a flat position.",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "CEX slug, e.g. kucoin (resolved to active connection(s); connectionId wins when both are given). Omit to read every active connection." },
      connectionId: { type: "string", description: "CEX connection id (see list_connections). Takes precedence over exchange. Omit to read every active connection." },
      pair: { type: "string", description: "Optional filter, e.g. BTC/USDT" },
    }, additionalProperties: false },
  },
  {
    name: "list_fills",
    title: "List CEX execution fills",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: LIST_FILLS_DESCRIPTION,
    inputSchema: LIST_FILLS_PARAMETERS,
  },
  {
    name: "read_closed_pnl",
    title: "Read closed CEX PnL",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: READ_CLOSED_PNL_DESCRIPTION,
    inputSchema: READ_CLOSED_PNL_PARAMETERS,
  },
  {
    name: "reconcile_realized_pnl",
    title: "Reconcile realized PnL against the daily loss cap",
    // NOT read-only: it writes the daily risk counters. It never places
    // an order and never moves funds.
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    description: RECONCILE_REALIZED_PNL_DESCRIPTION,
    inputSchema: RECONCILE_REALIZED_PNL_PARAMETERS,
  },
  {
    name: "read_risk_limits",
    title: "Read risk limits",
    annotations: { readOnlyHint: true },
    description: READ_RISK_LIMITS_DESCRIPTION,
    inputSchema: READ_RISK_LIMITS_PARAMETERS,
  },
  {
    name: "read_effective_policy",
    title: "Read effective autonomous risk policy",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "READ-ONLY: returns the merged effective risk policy (account limits ∩ optional per-agent profile ∩ active PAT caps), including autonomy mode, per-order/daily caps, remaining daily headroom, venue/symbol/market/action allowlists, stop-loss requirement, and kill-switch / circuit-breaker state. Call before autonomous entries to see exact server-enforced boundaries.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Optional agent id (uuid) to inspect merged per-agent caps." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "preflight_order",
    title: "Preflight order against server risk gate",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "READ-ONLY dry-run check of a candidate order against the server-enforced risk policy (account ∩ agent ∩ PAT). Does not reserve budget or place any order. Returns { allowed, reason, effective_policy } so autonomous agents and CLIs can verify compliance before executing.",
    inputSchema: {
      type: "object",
      properties: {
        exchange: { type: "string", description: "Venue slug, e.g. kucoin, binance, hyperliquid" },
        pair: { type: "string", description: "Trading pair or symbol, e.g. BTC/USDT" },
        side: { type: "string", enum: ["buy", "sell"], description: "Order side: buy|sell" },
        notional_usd: { type: "number", description: "Estimated order notional in USD (> 0)" },
        leverage: { type: "number", description: "Optional leverage multiplier (futures/perps)" },
        market: { type: "string", enum: ["spot", "futures", "perps", "prediction", "defi"], description: "Market category (default spot)" },
        action: { type: "string", enum: ["trade_cex", "trade_perps", "swap", "bridge", "limit_order", "transfer", "predict_market"], description: "Action type (default trade_cex)" },
        has_stop_loss: { type: "boolean", description: "Whether a protective stop-loss is attached" },
        stop_loss_pct: { type: "number", description: "Optional stop-loss distance in percent (e.g. 2.5 for 2.5%)" },
        agentId: { type: "string", description: "Optional agent id to evaluate against per-agent caps." },
      },
      required: ["exchange", "pair", "side", "notional_usd"],
      additionalProperties: false,
    },
  },
  {
    name: "daily_prep",
    title: "Daily pre-trading brief",
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    description: "Build the morning brief (risk header, positions, 5-venue funding/OI, liquidation proxy, macro 24h, regime, JEV bias per name) and record it as the day's 'Daily analysis' in the diary. Reads need mcp:read; the diary write needs trade:propose (or pass write:false for a dry run). Sections carry [DATA]/[PROXY]/[UNAVAILABLE] tags — gaps are never synthesized.",
    inputSchema: { type: "object", properties: {
      write: { type: "boolean", description: "Record into diary_day_notes (default true)" },
      day: { type: "string", description: "YYYY-MM-DD (default today UTC)" },
    }, additionalProperties: false },
  },
  {
    name: "execute_trade",
    title: "Execute live CEX order",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: "Execute a live CEX order immediately (real money) via stored exchange keys. Needs the trade:execute scope AND user YOLO eligibility (kill switch off, autonomy != propose_only) — entries are the one class the switch blocks; closes, cancels and exit legs always pass (D4). Caps enforced per order. Fee-aware: pass stop to refuse stops that cannot survive round-trip fees (min-move gate), or risk_usd to size from risk (needs stop, else an ATR stop from venue klines). Returns the fee estimate + min-move in the result. CEX spot/futures only — never on-chain.",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "CEX slug, e.g. kucoin" },
      connectionId: { type: "string", description: "CEX connection id (see list_connections). Takes precedence over exchange." },
      pair: { type: "string", description: "e.g. BTC/USDT" },
      side: { type: "string", enum: ["buy", "sell"], description: "Order side: buy|sell" },
      actor: { type: "string", enum: ["machine", "owner"], description: "WHO is placing the order. 'machine' for the trading machine; 'owner' for the account owner's own manual trading. The account is SHARED, so this is what tells the machine's trades from the owner's when a closed trade is reconciled against the machine's daily loss cap. Defaults to 'owner'." },
      amount: { type: "string", description: "Base units, e.g. 0.05 (omit when risk_usd sizes the order)" },
      price: { type: "string", description: "Limit price. OMIT for a market order. When the order type is 'market' the price is only a reference for sizing and is NOT sent to the venue — a resting limit has no position to protect, so the exit legs cannot attach to it." },
      referencePrice: { type: "string", description: "For a MARKET order only: the price the exit legs were derived from. The venue may fill the entry at a different price, and the server REBASES the stop and target onto the actual fill (each keeps its distance from this reference). Omit it and the legs are placed at their original absolute prices, which can land on the wrong side of the fill." },
      market: { type: "string", enum: ["spot", "futures"], description: "Which market to trade (default spot)" },
      leverage: { type: "number", description: "Futures only; rides the order (KuCoin has no venue-level setting)" },
      marginMode: { type: "string", enum: ["cross", "isolated"], description: "Futures only; isolated bounds max loss to position margin (default cross)" },
      stop: { type: "number", description: "Protective stop price (> 0). Gated server-side: stops inside round-trip fees x factor are refused with the shortfall spelled out, and armed as a venue-native SL exit leg after the entry across all CEX venues." },
      tp: { type: "number", description: "Take-profit price (> 0) armed with the entry as a single 100%-share venue-native TP exit leg across all CEX venues. Must sit on the profit side of the entry (long: above, short: below)." },
      tpPrice: { type: "number", description: "Deprecated alias of tp." },
      tpLegs: { type: "array", description: "Optional 1-3 split take-profit legs ({ price, share }, where share is 1..100 percent of entry size) armed as venue-native TP orders after the entry.", items: { type: "object", properties: { price: { type: "number", description: "Take-profit trigger price (> 0)" }, share: { type: "number", description: "Share of the entry to close at this leg, 1..100 percent" } }, required: ["price", "share"], additionalProperties: false } },
      risk_usd: { type: "number", description: "Max USD loss at the stop — sizes the order as risk_usd / stop distance (needs stop, else ATR stop from venue klines; capped by max_position_usd + lot step)." },
      clientOid: { type: "string", description: "Optional caller-supplied identity tag for the order (max 36 chars, [A-Za-z0-9_-]). A later session uses it to attribute the order to its owner instead of classifying it as foreign/unknown-origin. Omit it and the server generates a random UUID." },
      agentId: { type: "string", description: "Optional agent id this session is bound to (max 64 chars). Forwarded to cex-proxy, which verifies it belongs to you and applies that agent's per-agent caps/kill switch; a foreign or forged id is refused (403). Omit it to trade under the account's own caps." },
      idempotency_key: { type: "string", description: "Optional per-INTENT key. Two submits with the same key are the same intent: the second is deduped and never dispatched again. Use it when a submission may be retried (a timeout, a reconnect) so a retry cannot double-fill." },
      type: { type: "string", enum: ["market", "limit"], description: "Order type. Defaults to 'limit' when a price is given, else 'market'. Use 'market' for a live entry: the exit legs are venue-native conditionals that attach to a POSITION, so a RESTING LIMIT has no position to protect and rests on the book unprotected until it fills." },
    }, required: ["exchange", "pair", "side"], additionalProperties: false },
  },
  {
    name: "reserve_sweep",
    title: "Sweep KuCoin futures reserve to trade",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: "KuCoin reserve sweep (real money on live fire): keeps `keep` units of `currency` in the futures wallet and moves the excess futures -> main -> trade in two legs carrying the same amount. Dry-run by default (plan only, zero bytes to the venue, no YOLO gate). Live fire (dryRun:false) needs the trade:execute scope AND user YOLO eligibility (kill switch off, autonomy != propose_only) — a sweep moves funds, so it mirrors transferReserve and stays gated while exits and cancels never are. A 2xx is not a completed sweep: each leg's answer is read, leg 1 failing stops before leg 2, a partial sweep says where the funds are, and nothing is ever retried. KuCoin only.",
    inputSchema: { type: "object", properties: {
      exchange: { type: "string", description: "CEX slug — kucoin only (resolved to an active connection; connectionId wins when both are given)" },
      connectionId: { type: "string", description: "CEX connection id (see list_connections). Takes precedence over exchange." },
      keep: { type: "number", description: "Units of currency to leave in futures (default 10)" },
      currency: { type: "string", description: "Settlement asset to sweep: USDT, USDC, BTC or ETH (XBT accepted as BTC; default USDT)" },
      dryRun: { type: "boolean", description: "Plan only, moves nothing (default true). Pass false to fire both transfer legs." },
    }, required: ["exchange"], additionalProperties: false },
  },
  {
    name: "read_news_brief",
    title: "Read crypto news brief",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: NEWS_BRIEF_DESCRIPTION,
    inputSchema: NEWS_BRIEF_PARAMETERS,
  },
  {
    name: "read_rwa",
    title: "Read tokenized stocks / RWA",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: READ_RWA_DESCRIPTION,
    inputSchema: READ_RWA_PARAMETERS,
  },
  {
    name: "read_user_profile",
    title: "Read planning profile",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: READ_USER_PROFILE_DESCRIPTION,
    inputSchema: READ_USER_PROFILE_PARAMETERS,
  },
  {
    name: "compare_execution",
    title: "Compare execution routes",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: COMPARE_EXECUTION_DESCRIPTION,
    inputSchema: COMPARE_EXECUTION_PARAMETERS,
  },
  {
    name: "read_launchpads",
    title: "Read memecoin launchpads",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: READ_LAUNCHPADS_DESCRIPTION,
    inputSchema: READ_LAUNCHPADS_PARAMETERS,
  },
  ...chatCardTools,
  ...WATCH_TOOLS,
  ...TON_DEFI_TOOLS,
  {
    name: "get_insights",
    title: "Insights summary",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description: "READ-ONLY: one-shot summary of the user's Insights page — market regime (BTC/ETH price + 24h, total market cap, Fear & Greed, ETF 7d net flow, stablecoin supply), cross-venue funding extremes, the fee-aware carry board, DEX perp volume share, the caller's own fee drag from the Diary, headlines, and a deterministic brief. Values may be null/unknown; missing blocks are listed in `gaps` and are never synthesized. Cite as 'observed at <time>'. Optional args: days (1-90, default 30), notional_usd (default 10000), fee_bps (default 5). Never trades, never writes.",
    inputSchema: { type: "object", properties: {
      days: { type: "number", minimum: 1, maximum: 90, description: "Lookback in days for the rollup, 1..90 (default 30)." },
      notional_usd: { type: "number", minimum: 1, description: "Notional in USD used to price the carry board and the fee drag, > 0 (default 10000)." },
      fee_bps: { type: "number", minimum: 0, maximum: 100, description: "Round-trip fee assumption in basis points, 0..100 (default 5)." },
    }, additionalProperties: false },
  },
  {
    name: "list_strategies",
    title: "List strategy templates and active instances",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "READ-ONLY: returns the curated 21-strategy JW3 catalog across all venues (CEX, Perp DEX, Spot DEX, RWA/HIP-3, TON DeFi, Prediction Markets, Launchpads) with optional multi-dimensional filters, plus the user's running or paused strategy instances (paper and live).",
    inputSchema: {
      type: "object",
      properties: {
        venue: { type: "string", description: "Optional venue filter (e.g. hyperliquid, binance, bybit, polymarket, pumpfun, rwa, ton-defi, jupiter)." },
        venue_family: { type: "string", enum: ["perps_cex", "spot_dex", "rwa_defi", "prediction", "launchpad"], description: "Optional venue family filter." },
        category: { type: "string", enum: ["grid", "carry", "dca", "breakout", "rebalance", "momentum", "mean_reversion", "prediction", "launchpad", "rwa", "defi"], description: "Optional strategy category filter." },
        regime: { type: "string", enum: ["ranging", "trending", "volatile", "high_funding", "event_driven", "all_weather"], description: "Optional market regime filter." },
        risk: { type: "string", enum: ["low", "medium", "high"], description: "Optional risk level filter." },
        runtime: { type: "string", enum: ["grid", "job", "watch"], description: "Optional runtime type filter." },
        search: { type: "string", description: "Optional keyword search matching name, tags, venue, symbol, or edge mechanism." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "apply_strategy",
    title: "Deploy a strategy template",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: "Deploy any of the 21 curated JW3 strategy templates across CEX/Perps, Spot DEX, RWA/HIP-3, TON DeFi, Prediction Markets, and Launchpads with a risk preset (conservative|balanced|aggressive). Defaults to mode='paper' (shadow mode, zero real orders). mode='live' requires trade:execute scope + YOLO eligibility. Server clamps every parameter against the user's risk policy.",
    inputSchema: {
      type: "object",
      properties: {
        template_id: {
          type: "string",
          enum: [
            "volatility_grid",
            "funding_carry",
            "smart_dip_ladder",
            "breakout_bracket",
            "auto_rebalance",
            "negative_funding_squeeze",
            "tsmom_4h_vol_scaled",
            "ema_regime_turnaround",
            "bb_squeeze_vol_expansion",
            "rsi_funding_confluence_mr",
            "rwa_stock_gold_rotation",
            "hip3_equity_momentum_breakout",
            "hip3_gold_basis_carry",
            "ton_stonfi_ilp_lp_farm",
            "pm_reward_spread_mm",
            "pm_negrisk_arb_basket",
            "pm_favorite_resolution_carry",
            "pm_event_mean_reversion",
            "lp_curve_grad_momentum",
            "lp_post_grad_range_grid",
            "lp_scheduled_profit_ratchet",
          ],
          description: "Strategy template id (call list_strategies first to discover available templates and presets).",
        },
        preset: { type: "string", enum: ["conservative", "balanced", "aggressive"], description: "Risk preset (default balanced)." },
        mode: { type: "string", enum: ["paper", "live"], description: "Execution mode (default paper)." },
        venue: { type: "string", description: "Target venue slug (e.g. hyperliquid, binance, bybit, polymarket, pumpfun, rwa, ton-defi)." },
        pair: { type: "string", description: "Target pair or symbol (e.g. BTC/USDT, SOL, xyz:NVDA, PAXG/USDC)." },
        capital_usd: { type: "number", description: "Capital allocation in USD (> 0)." },
        idempotency_key: { type: "string", description: "Optional idempotency key to prevent duplicate launches on retry." },
      },
      required: ["template_id"],
      additionalProperties: false,
    },
  },
  {
    name: "read_agent_brain",
    title: "Read Agent Brain learned rules and tilt state",
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "READ-ONLY: returns J's learned memory rules (pinned rules, diary-synthesized edge rules with evidence count and win rate) plus the user's current tilt/streak status from recent closed trades.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

/* ── Hardening: budgets, registries, validators, error hygiene ──
 *
 * Central home for the pre-dispatch checks in index.ts and the field
 * validators in execute.ts, so every path enforces one contract. Pure:
 * no fetch, no clock (except correlation ids), no DB. Small allowlists
 * here mirror the edge registries by value (venues); the large modules
 * behind them are not copied.
 */

/** Pre-auth gateway bucket: per-IP, before requireUser. Fail closed. */
export const GATEWAY_RATE_LIMIT = { limit: 120, windowSec: 60, bucket: "mcp-server:gateway" };
/**
 * Anonymous `tools/list` budget per IP (CS-04): the catalogue is the one
 * large unauthenticated response, so it passes this limiter first.
 * initialize / ping / notifications stay static with no I/O.
 */
export const ANON_LIST_RATE_LIMIT = { limit: 30, windowSec: 60, bucket: "mcp-server:anon-list" };
/** Max calls in one JSON-RPC batch (CS-04): bigger batches are one Invalid Request. */
export const MAX_RPC_BATCH = 20;
/** Default per-user bucket for cheap reads. */
export const DEFAULT_TOOL_RATE_LIMIT = { limit: 60, windowSec: 60, bucket: "mcp-server" };
/** Exit-arming bucket: a position must always be able to arm its stop. */
export const PROTECTION_TOOL_RATE_LIMIT = { limit: 120, windowSec: 60, bucket: "mcp-server:protection" };
/**
 * Heavy-tool budgets: each gets its own bucket with a lower limit (and a
 * longer window for daily_prep) so scanners cannot starve protection and
 * one expensive fan-out cannot eat the whole minute.
 */
export const TOOL_RATE_LIMITS: Record<string, { limit: number; windowSec: number; bucket: string }> = {
  daily_prep: { limit: 5, windowSec: 300, bucket: "mcp-server:daily_prep" },
  // ~14 upstreams per call: cap the fan-out so scanners cannot drain quotas.
  get_insights: { limit: 20, windowSec: 60, bucket: "mcp-server:get_insights" },
  analyze_market: { limit: 20, windowSec: 60, bucket: "mcp-server:analyze_market" },
  list_fills: { limit: 20, windowSec: 60, bucket: "mcp-server:list_fills" },
  read_closed_pnl: { limit: 20, windowSec: 60, bucket: "mcp-server:read_closed_pnl" },
  reconcile_realized_pnl: { limit: 10, windowSec: 60, bucket: "mcp-server:reconcile_realized_pnl" },
  // Fan-outs over every book / wallet / venue read the user has.
  compare_execution: { limit: 20, windowSec: 60, bucket: "mcp-server:compare_execution" },
  read_user_profile: { limit: 20, windowSec: 60, bucket: "mcp-server:read_user_profile" },
  // mode=token fans out to six launchpads reads per call.
  read_launchpads: { limit: 20, windowSec: 60, bucket: "mcp-server:read_launchpads" },
  // mode=pools reads ~2 STON.fi assets per pool.
  read_ton_defi: TON_DEFI_READ_RATE_LIMIT,
};

export function toolRateLimitFor(
  toolName: string,
  isProtection: boolean,
): { limit: number; windowSec: number; bucket: string } {
  if (isProtection) return PROTECTION_TOOL_RATE_LIMIT;
  return TOOL_RATE_LIMITS[toolName] ?? DEFAULT_TOOL_RATE_LIMIT;
}

/**
 * Plan multiplier on a per-user bucket (`limitsFor(tier).mcpRateX`). The
 * caller passes 1 unless PLANS_MODE=enforce, so off/shadow keep today's
 * budgets; a bad multiplier never shrinks a budget below today's.
 */
export function scaleRateLimit<T extends { limit: number }>(budget: T, rateX: number): T {
  const x = Number.isFinite(rateX) && rateX > 1 ? rateX : 1;
  return x === 1 ? budget : { ...budget, limit: Math.floor(budget.limit * x) };
}

/** Public app origin: MCP deep links are absolute (a harness has no base URL). */
export const APP_ORIGIN = "https://www.jw3.ai";

/**
 * Perps-ticket TWAP landing for a propose_twap card. Mirrors the app's
 * `twapRoute` (src/components/agents/agentRoutes.ts): HlTwapControl reads
 * twap / twapRandom, reduce-only rides reduceOnly.
 */
export function twapDeepLink(g: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const q = new URLSearchParams({ mode: "dex", venue: s(g.venue) ?? "hyperliquid" });
  const market = s(g.market);
  if (market) { q.set("market", market); q.set("symbol", market); }
  const side = s(g.side)?.toLowerCase();
  if (side === "long" || side === "short") q.set("side", side);
  const size = s(g.size);
  if (size && Number(size) > 0) q.set("size", size);
  q.set("orderType", "market");
  const m = typeof g.duration_minutes === "number" ? g.duration_minutes : Number(g.duration_minutes);
  if (Number.isInteger(m) && m > 0) q.set("twap", String(m));
  if (g.randomize === true) q.set("twapRandom", "1");
  if (g.reduce_only === true) q.set("reduceOnly", "1");
  return `/dashboard/trading?${q.toString()}`;
}

/** Swaps landing for a propose_dca card: one slice by hand (the app's `dcaSwapRoute`). */
export function dcaDeepLink(g: Record<string, unknown>): string {
  const q = new URLSearchParams({ tab: "swap", chain: "solana" });
  if (typeof g.input_token === "string" && g.input_token) q.set("from", g.input_token);
  if (typeof g.output_token === "string" && g.output_token) q.set("to", g.output_token);
  const total = Number(g.total_amount);
  const orders = Number(g.orders);
  if (Number.isFinite(total) && total > 0 && Number.isFinite(orders) && orders > 0) {
    q.set("amount", String(Math.floor((total / orders) * 1e6) / 1e6));
  }
  return `/dashboard/swaps?${q.toString()}`;
}

/**
 * CEX venue allowlist: _shared/venues.ts CEX_VENUES itself (same ten, same
 * order), never a second copy. Unknown slugs are rejected before any fan-out.
 */
export const MCP_CEX_VENUES: readonly string[] = CEX_VENUES;

export function validateVenueSlug(raw: unknown): { ok: true; venue: string } | { ok: false; error: string } {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v) return { ok: false, error: "venue is required" };
  if (!(MCP_CEX_VENUES as readonly string[]).includes(v)) {
    return { ok: false, error: `unknown venue: ${v.slice(0, 32)}` };
  }
  return { ok: true, venue: v };
}

/** kind=market with no venue named reads Hyperliquid, exactly like agent-chat. */
export const DEFAULT_MARKET_VENUE: PerpsVenue = "hyperliquid";

/**
 * Venue for read_live_datum kind=market: a CEX slug, or an on-chain perps
 * venue the shared perps reader quotes (_shared/perps-market.ts
 * PERPS_MARKET_VENUES, with its aliases hl / dydx-v4 / asterdex / …,
 * canonicalised here). Omitted = hyperliquid (agent-chat default).
 */
export function validateMarketVenue(
  raw: unknown,
): { ok: true; venue: string; perps: boolean } | { ok: false; error: string } {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v) return { ok: true, venue: DEFAULT_MARKET_VENUE, perps: true };
  if (v.length > 32) return { ok: false, error: `unknown venue: ${v.slice(0, 32)}` };
  const perps = perpsVenueOf(v);
  if (perps) return { ok: true, venue: perps, perps: true };
  if ((MCP_CEX_VENUES as readonly string[]).includes(v)) return { ok: true, venue: v, perps: false };
  return {
    ok: false,
    error: `unknown venue: ${v} (CEX: ${MCP_CEX_VENUES.join(", ")}; perps: ${PERPS_MARKET_VENUES.join(", ")})`,
  };
}

/**
 * Venue a proposal may name (propose_trade "CEX slug or perps venue"): a CEX
 * slug or one of _shared/venues.ts PERPS_VENUES (aliases canonicalised).
 */
export function validateTradeVenue(raw: unknown): { ok: true; venue: string } | { ok: false; error: string } {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v) return { ok: false, error: "venue is required" };
  const canon = perpsVenueOf(v) ?? v;
  if ((MCP_CEX_VENUES as readonly string[]).includes(canon) || (PERPS_VENUES as readonly string[]).includes(canon)) {
    return { ok: true, venue: canon };
  }
  return { ok: false, error: `unknown venue: ${v.slice(0, 32)} (CEX: ${MCP_CEX_VENUES.join(", ")}; perps: ${PERPS_VENUES.join(", ")})` };
}

/**
 * Prediction venues the agent may read and propose on: the SAME list chat
 * uses (agent-chat/predictions.ts agentPredictionVenueIds — live registry
 * rows, Predict.fun only once PREDICTFUN_API_KEY is configured). Read per
 * call, so a secret flip needs no redeploy of this list.
 */
export function mcpPredictionVenues(): readonly string[] {
  return agentPredictionVenueIds();
}

export function validatePredictionVenue(
  raw: unknown,
  opts: { allowAll?: boolean } = {},
): { ok: true; venue: string } | { ok: false; error: string } {
  const v = String(raw ?? "").trim().toLowerCase();
  if (!v) return { ok: true, venue: "polymarket" };
  const offered = mcpPredictionVenues();
  if ((opts.allowAll && v === "all") || offered.includes(v)) return { ok: true, venue: v };
  return { ok: false, error: `venue must be ${[...offered, ...(opts.allowAll ? ["all"] : [])].join("|")}` };
}

/**
 * Narrow a withOnchainPerps result to ONE perps venue (read_live_datum
 * positions with exchange=hyperliquid|dydx|aster|pacifica): its positions,
 * its legs and its gaps only. A failed on-chain read keeps its error (unknown,
 * never flat). Pure.
 */
export function onlyOnchainPerpsVenue(read: Record<string, unknown>, venue: string): Record<string, unknown> {
  const op = read.onchainPerps as Record<string, unknown> | undefined;
  if (!op || typeof op !== "object" || "error" in op) return { ...read, venue };
  const mine = (rows: unknown) => (Array.isArray(rows) ? rows : []).filter((r) => (r as { venue?: unknown })?.venue === venue);
  const gaps = (Array.isArray(op.gaps) ? op.gaps : []).filter((g) => typeof g === "string" && g.toLowerCase().startsWith(venue));
  return { ...read, venue, onchainPerps: { ...op, positions: mine(op.positions), venues: mine(op.venues), gaps } };
}

/** Chains a swap / bridge / transfer card may name: every EVM chain in the
 *  shared chain table plus the non-EVM rails the swap fn routes. */
export const MCP_CARD_CHAINS: readonly string[] = [...EVM_CHAIN_SLUGS, "solana", "ton", "tron", "btc"];

/** Token selector on a card: a symbol or a contract/mint address. */
const CARD_TOKEN_RE = /^[A-Za-z0-9._:$-]{1,128}$/;

/**
 * Strict reference checks on a chat card's arguments, on top of the chat's
 * own validateToolArgs (which leaves exchange/chain/token as free strings):
 * every venue, chain, pair and token a card names must be one JW3 supports
 * and well-formed. Returns the first problem, or null. Pure.
 */
export function cardRefError(name: string, args: Record<string, unknown>): string | null {
  const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "");
  for (const key of ["exchange", "dest_exchange"]) {
    if (!present(args[key])) continue;
    const vc = validateVenueSlug(args[key]);
    if (!vc.ok) return `${name}.${key}: ${vc.error} (CEX: ${MCP_CEX_VENUES.join(", ")})`;
  }
  // venue on limit/perps/twap cards is enum-checked by the chat schema; on
  // close/reduce it is the cex|perps family enum.
  for (const key of ["chain", "to_chain", "from_chain", "source_wallet_chain"]) {
    if (!present(args[key])) continue;
    const c = String(args[key]).trim().toLowerCase();
    const canon = c === "bitcoin" ? "btc" : c;
    if (!(MCP_CARD_CHAINS as readonly string[]).includes(canon)) {
      return `${name}.${key}: unknown chain ${c.slice(0, 32)} (supported: ${MCP_CARD_CHAINS.join(", ")})`;
    }
  }
  for (const key of ["pair", "symbol"]) {
    if (!present(args[key])) continue;
    const pc = validatePairSymbol(args[key], key);
    if (!pc.ok) return `${name}.${key}: ${pc.error}`;
  }
  if (name !== "propose_launchpad_action" && present(args.market) && !["spot", "futures", "linear"].includes(String(args.market))) {
    const pc = validatePairSymbol(args.market, "market");
    if (!pc.ok) return `${name}.market: ${pc.error}`;
  }
  for (const key of ["from_token", "to_token", "asset"]) {
    if (!present(args[key])) continue;
    if (typeof args[key] !== "string" || !CARD_TOKEN_RE.test(String(args[key]).trim())) {
      return `${name}.${key} has bad shape (a symbol or address, 1..128 chars)`;
    }
  }
  return null;
}

/**
 * Onchain chain allowlist for the chains csv filter. Canonical slugs only;
 * "bitcoin" is accepted as an alias for "btc". Non-EVM slugs match exactly.
 */
export const MCP_ONCHAIN_CHAINS: readonly string[] = [
  "ethereum", "arbitrum", "optimism", "polygon", "base", "bnb",
  "avalanche", "scroll", "unichain", "ink", "linea", "sonic",
  "hyperevm", "arc", "robinhood", "solana", "ton", "tron", "btc",
];
export const MAX_CHAINS_PER_READ = 10;
export const MAX_CHAINS_RAW_CHARS = 256;

export function validateChainsCsv(raw: unknown): { ok: true; chains: string } | { ok: false; error: string } {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: true, chains: "" };
  if (text.length > MAX_CHAINS_RAW_CHARS) {
    return { ok: false, error: `chains filter too long (max ${MAX_CHAINS_RAW_CHARS} chars)` };
  }
  const parts = text.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    .map((s) => (s === "bitcoin" ? "btc" : s));
  if (parts.length > MAX_CHAINS_PER_READ) {
    return { ok: false, error: `too many chains (max ${MAX_CHAINS_PER_READ})` };
  }
  for (const c of parts) {
    if (c.length > 32 || !(MCP_ONCHAIN_CHAINS as readonly string[]).includes(c)) {
      return { ok: false, error: `unknown chain: ${c.slice(0, 32)}` };
    }
  }
  return { ok: true, chains: [...new Set(parts)].join(",") };
}

/** Length cap + charset for CEX pair/symbol selectors. */
export const MAX_PAIR_CHARS = 32;
const PAIR_RE = /^[A-Za-z0-9/._:-]{1,32}$/;

export function validatePairSymbol(raw: unknown, field = "pair"): { ok: true; value: string } | { ok: false; error: string } {
  const v = String(raw ?? "").trim();
  if (!v) return { ok: false, error: `${field} is required` };
  if (v.length > MAX_PAIR_CHARS || !PAIR_RE.test(v)) {
    return { ok: false, error: `${field} has bad shape (1..32 chars, [A-Za-z0-9/._:-])` };
  }
  return { ok: true, value: v };
}

/** Length cap + charset for prediction market selectors. */
export const MAX_MARKET_ID_CHARS = 256;
const MARKET_ID_RE = /^[A-Za-z0-9_./:@-]{1,256}$/;
export const MAX_TOKEN_ID_CHARS = 128;
const TOKEN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function validateMarketId(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const v = String(raw ?? "").trim();
  if (!v) return { ok: false, error: "market_id is required" };
  if (v.length > MAX_MARKET_ID_CHARS || !MARKET_ID_RE.test(v)) {
    return { ok: false, error: "market_id has bad shape (1..256 chars, [A-Za-z0-9_./:@-])" };
  }
  return { ok: true, value: v };
}

export function validateTokenId(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const v = String(raw ?? "").trim();
  if (!v) return { ok: false, error: "token_id is required" };
  if (v.length > MAX_TOKEN_ID_CHARS || !TOKEN_ID_RE.test(v)) {
    return { ok: false, error: "token_id has bad shape (1..128 chars, [A-Za-z0-9_-])" };
  }
  return { ok: true, value: v };
}

/** Optional wallets csv for predictions scope=positions: capped at 10, 0x only. */
export const MAX_PREDICTION_WALLETS = 10;
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

export function validateWalletsCsv(raw: unknown): { ok: true; wallets: string[] } | { ok: false; error: string } {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: true, wallets: [] };
  const parts = text.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length > MAX_PREDICTION_WALLETS) {
    return { ok: false, error: `too many wallets (max ${MAX_PREDICTION_WALLETS})` };
  }
  for (const w of parts) {
    if (!EVM_ADDR_RE.test(w)) return { ok: false, error: "wallets must be 0x addresses (40 hex)" };
  }
  return { ok: true, wallets: parts };
}

/* ── Central inputSchema validation ──
 *
 * Shallow structural check (type, required, enum, additionalProperties)
 * run before dispatch so malformed calls fail with -32602 Invalid params.
 * Deep semantic checks (ranges, cross-field rules) stay in the handlers.
 */

export type MiniSchema = {
  type?: string;
  properties?: Record<string, { type?: string; enum?: unknown[] }>;
  required?: string[];
  additionalProperties?: boolean;
};

function schemaTypeOf(v: unknown): string {
  if (Array.isArray(v)) return "array";
  if (v === null) return "null";
  if (Number.isInteger(v)) return "integer";
  return typeof v;
}

export function validateArgsAgainstSchema(
  schema:
    | MiniSchema
    | { type?: unknown; properties?: Record<string, unknown>; required?: unknown; additionalProperties?: unknown }
    | undefined,
  args: Record<string, unknown>,
): string | null {
  if (!schema || typeof schema !== "object") return null;
  const loose = schema as { type?: unknown; properties?: unknown; required?: unknown; additionalProperties?: unknown };
  if (loose.type !== undefined && loose.type !== "object") return "schema mismatch";
  const props = (loose.properties ?? {}) as Record<string, unknown>;
  const required = Array.isArray(loose.required) ? loose.required : [];
  // JSON-schema `type` may be a list (the chat cards use ["string","null"]
  // for "required, null on a market order"): null satisfies a required
  // field only when the property's type list names "null".
  const typesOf = (rule: unknown): string[] => {
    const t = (rule ?? {}) as { type?: unknown };
    return t.type === undefined ? [] : Array.isArray(t.type) ? t.type.map(String) : [String(t.type)];
  };
  for (const key of required) {
    if (typeof key !== "string") continue;
    if (args[key] === undefined) return `missing required field: ${key}`;
    if (args[key] === null && !typesOf(props[key]).includes("null")) return `missing required field: ${key}`;
  }
  if (loose.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!(key in props)) return `unknown field: ${key}`;
    }
  }
  for (const [key, rawRule] of Object.entries(props)) {
    const v = args[key];
    if (v === undefined || v === null) continue;
    const rule = (rawRule ?? {}) as Record<string, unknown>;
    const wants = typesOf(rule);
    if (wants.length > 0) {
      const got = schemaTypeOf(v);
      const match = wants.some((want) => want === got || (want === "number" && got === "integer"));
      if (!match) return `${key} must be a ${wants.filter((w) => w !== "null").join(" or ")}`;
    }
    if (Array.isArray(rule.enum) && !(rule.enum as unknown[]).includes(v as unknown)) {
      return `${key} has an unsupported value`;
    }
  }
  return null;
}

/* ── execute_trade declared-field validators ──
 *
 * Every field the schema declares is validated here and forwarded by
 * toProxyOrder; unknown values are rejected, never silently dropped.
 */

export function validateActor(raw: unknown): { ok: true; actor: "machine" | "owner" | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, actor: null };
  const v = String(raw).trim().toLowerCase();
  if (v === "machine" || v === "owner") return { ok: true, actor: v };
  return { ok: false, error: "actor must be machine|owner" };
}

export const MAX_LEVERAGE = 125;

export function validateLeverage(raw: unknown): { ok: true; leverage: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, leverage: null };
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 1 || n > MAX_LEVERAGE) {
    return { ok: false, error: `leverage must be 1..${MAX_LEVERAGE}` };
  }
  return { ok: true, leverage: n };
}

export function validateMarginMode(raw: unknown): { ok: true; marginMode: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, marginMode: null };
  const v = String(raw).trim().toLowerCase();
  if (v === "cross" || v === "isolated") return { ok: true, marginMode: v };
  return { ok: false, error: "marginMode must be cross|isolated" };
}

const CLIENT_OID_RE = /^[A-Za-z0-9_-]{1,36}$/;

export function validateClientOid(raw: unknown): { ok: true; clientOid: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, clientOid: null };
  const v = String(raw).trim();
  if (!CLIENT_OID_RE.test(v)) {
    return { ok: false, error: "clientOid must be 1..36 chars of [A-Za-z0-9_-]" };
  }
  return { ok: true, clientOid: v };
}

/** Longest agent id the proxy accepts (agents.id is a uuid; 64 leaves room). */
export const MAX_AGENT_ID_CHARS = 64;
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Optional agent id the session is bound to. The harness only forwards it —
 * cex-proxy verifies the row belongs to the caller and applies that agent's
 * per-agent caps; a foreign or forged id is a 403 there. Validated for shape
 * here so a malformed id fails before an order is shaped (never on the wire).
 */
export function validateAgentId(raw: unknown): { ok: true; agentId: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, agentId: null };
  const v = String(raw).trim();
  if (!AGENT_ID_RE.test(v)) {
    return { ok: false, error: `agentId must be 1..${MAX_AGENT_ID_CHARS} chars of [A-Za-z0-9_-]` };
  }
  return { ok: true, agentId: v };
}

/** Longest idempotency key the log lookup indexes (matches execute-guard). */
export const IDEMPOTENCY_KEY_MAX_LEN = 160;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_:.=-]{1,160}$/;

function shortHash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** Normalize a caller-supplied idempotency key; overlong keys truncate
 *  with a hash suffix so distinct intents never share a lookup key. */
export function normalizeIdempotencyKey(key: unknown): string | null {
  if (typeof key !== "string") return null;
  const t = key.trim();
  if (!t) return null;
  if (t.length > 512) return null;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return null;
  }
  if (t.length <= IDEMPOTENCY_KEY_MAX_LEN) {
    return IDEMPOTENCY_KEY_RE.test(t) ? t : null;
  }
  const head = t.slice(0, IDEMPOTENCY_KEY_MAX_LEN - 9);
  if (!/^[A-Za-z0-9_:.=-]+$/.test(head)) return null;
  return `${head}-${shortHash(t)}`;
}

export function validateOrderType(raw: unknown): { ok: true; type: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, type: null };
  const v = String(raw).trim().toLowerCase();
  if (v === "market" || v === "limit") return { ok: true, type: v };
  return { ok: false, error: "type must be market|limit" };
}

export function validateTradeSide(raw: unknown): { ok: true; side: string } | { ok: false; error: string } {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "buy" || v === "sell") return { ok: true, side: v };
  return { ok: false, error: "side must be buy|sell" };
}

/* ── propose_* card validators ──
 *
 * The four Cycle-05 proposal tools (trade_ideas, bracket, predict_market,
 * close_all_positions) are approval cards: they record proposal
 * rows and never execute. These pure validators keep malformed cards from
 * reaching the DB — same discipline as the execute_trade field validators
 * above. All caps mirror the agent-chat slice widths (thesis 2000,
 * jev_verdict 1000, invalidation/rationale 500) so harness rows read
 * identically to chat rows in the Diary.
 */

/** Caps for free-text proposal fields (slice widths, never silent truncation). */
export const MAX_PROPOSAL_RATIONALE_CHARS = 1000;
export const MAX_PROPOSAL_THESIS_CHARS = 2000;
export const MAX_PROPOSAL_JEV_CHARS = 1000;
export const MAX_PROPOSAL_QUESTION_CHARS = 500;

/** Proposal side: buy|sell plus the long|short aliases the desk sends. */
export function validateProposeSide(raw: unknown): { ok: true; side: "buy" | "sell" } | { ok: false; error: string } {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "buy" || v === "long") return { ok: true, side: "buy" };
  if (v === "sell" || v === "short") return { ok: true, side: "sell" };
  return { ok: false, error: "side must be buy|sell (long|short accepted as aliases)" };
}

/** Required non-empty text with a length cap. */
export function validateProposalText(
  raw: unknown, field: string, maxLen: number,
): { ok: true; value: string } | { ok: false; error: string } {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) return { ok: false, error: `${field} is required` };
  if (v.length > maxLen) return { ok: false, error: `${field} too long (max ${maxLen} chars)` };
  return { ok: true, value: v };
}

/** Positive number (prices, amounts, sizes). Rejects 0/null/NaN placeholders.
 *
 * Strict: a numeric string must be a decimal (or exponent) literal, so
 * `"0x10"` (16), `"5abc"` (5) and `"1,5"` (1) are refused instead of being
 * coerced into a price nobody typed. See ./strict-decimal.ts. */
export function validatePositiveNumber(
  raw: unknown, field: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const out = parseStrictDecimal(raw, {});
  if (!out.ok) return { ok: false, error: `${field} must be > 0 — never 0/null placeholders (got ${out.echo})` };
  return { ok: true, value: out.value };
}

/** Optional positive number (fee_usd, amount, confidence extras). */
export function validateOptionalPositiveNumber(
  raw: unknown, field: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === "") return { ok: true, value: null };
  return validatePositiveNumber(raw, field);
}

/**
 * 1–3 price targets. Accepts the chat shapes ({price, weight?} on ideas,
 * {price, fraction?} on brackets) and normalizes to [{price, weight}].
 */
export function validatePriceTargets(
  raw: unknown, field: string,
): { ok: true; targets: Array<{ price: number; weight: number | null }> } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) {
    return { ok: false, error: `${field} needs 1–3 legs` };
  }
  const out: Array<{ price: number; weight: number | null }> = [];
  for (let i = 0; i < raw.length; i++) {
    const leg = (raw[i] ?? {}) as Record<string, unknown>;
    const px = validatePositiveNumber(leg.price, `${field}[${i}].price`);
    if (!px.ok) return px;
    const wRaw = leg.weight ?? leg.fraction;
    let weight: number | null = null;
    if (wRaw !== undefined && wRaw !== null) {
      const w = typeof wRaw === "number" ? wRaw : Number(wRaw);
      if (!Number.isFinite(w) || w < 0 || w > 1) {
        return { ok: false, error: `${field}[${i}].weight must be 0..1` };
      }
      weight = w;
    }
    out.push({ price: px.value, weight });
  }
  return { ok: true, targets: out };
}

/* ── daily_prep caps: one brief run stays bounded ── */
export const MAX_DAILY_PREP_NAMES = 5;
export const MAX_DAILY_PREP_CONNECTIONS = 10;

/* ── Error hygiene: generic wire text + correlation id ──
 *
 * Wire responses carry only a label and a ref; the full server-side
 * detail goes to the log under the same ref. Raw DB/downstream text
 * never reaches the client.
 */

export function newCorrelationId(): string {
  try {
    const id = crypto.randomUUID();
    return id.slice(0, 8);
  } catch {
    return Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  }
}

export function internalErrorText(corr: string): string {
  return `internal: request failed (ref ${corr})`;
}

export function upstreamErrorText(corr: string): string {
  return `upstream: dependency failed (ref ${corr})`;
}

export function logServer(corr: string, ...parts: unknown[]): void {
  console.error(`[mcp-server][${corr}]`, ...parts);
}

type RpcReq = { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
export type { RpcReq };

export function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return ok({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
}
/** RFC 9728 §3.1: the resource server's own protected-resource metadata.
 *  resourceUrl is the canonical MCP endpoint (no trailing slash); directory
 *  scanners and MCP clients fetch this to discover the authorization server. */
export function protectedResourceDoc(resourceUrl: string) {
  return {
    resource: resourceUrl,
    authorization_servers: ["https://www.jw3.ai/mcp"],
    scopes_supported: [...GRANTABLE_SCOPES],
    bearer_methods_supported: ["header"],
  };
}
/* ── Anonymous discovery (no token) ──
 *
 * MCP spec allows unauthenticated discovery; tool calls stay behind sign-in.
 * ANONYMOUS_METHODS is the allowlist and anonymousDiscovery is the one gate
 * the POST handler calls before requireUser: anything it returns null for
 * falls through to today's 401 challenge byte-for-byte.
 */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_SERVER_INFO = { name: "jw3-agent", version: "1.0.0" };

/** Methods servable without a token: discovery only, never tool calls. */
export const ANONYMOUS_METHODS: readonly string[] = [
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
];

function isAnonymousBody(body: RpcReq | RpcReq[]): boolean {
  const one = (r: unknown): boolean =>
    typeof r === "object" && r !== null &&
    (ANONYMOUS_METHODS as readonly string[]).includes((r as { method?: unknown }).method as string);
  return Array.isArray(body) ? body.length > 0 && body.every(one) : one(body);
}

function anonymousPayload(method: string): unknown {
  if (method === "initialize") {
    return {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: MCP_SERVER_INFO,
    };
  }
  if (method === "ping") return {};
  // tools/list serves the full public catalog: TOOLS is a static registry
  // (name/description/inputSchema only) — no user data, no DB/token lookups.
  if (method === "tools/list") return { tools: TOOLS };
  return null;
}

/** True when `body` is a JSON-RPC batch over MAX_RPC_BATCH calls (CS-04). */
export function rpcBatchTooLarge(body: unknown): boolean {
  return Array.isArray(body) && body.length > MAX_RPC_BATCH;
}

/** True for a tokenless discovery body that asks for `tools/list`: the one
 *  large anonymous response, served only after the per-IP
 *  ANON_LIST_RATE_LIMIT check (CS-04). */
export function anonymousListPending(authHeader: string | null, body: RpcReq | RpcReq[]): boolean {
  if ((authHeader ?? "").trim() !== "" || !isAnonymousBody(body)) return false;
  return (Array.isArray(body) ? body : [body]).some((r) => r.method === "tools/list");
}

/** Anonymous discovery gate: ready Response when no token is needed (single
 *  request or a batch made only of discovery methods), null when the caller
 *  must go through requireUser (which 401s without a valid token). Pure: no
 *  user, no DB, no token lookups. A body asking for `tools/list` answers only
 *  with `listLimited: true` (the caller ran ANON_LIST_RATE_LIMIT first);
 *  without it the gate returns null, so a missed limiter fails safe. */
export function anonymousDiscovery(
  authHeader: string | null,
  body: RpcReq | RpcReq[],
  opts: { listLimited?: boolean } = {},
): Response | null {
  if (rpcBatchTooLarge(body)) {
    return rpcError(null, -32600, `Invalid Request: a batch carries at most ${MAX_RPC_BATCH} calls.`);
  }
  // A caller carrying a token keeps today's path exactly: an invalid or
  // expired token still gets the 401 challenge, even for discovery, so
  // OAuth clients refresh.
  if ((authHeader ?? "").trim() !== "") return null;
  if (!isAnonymousBody(body)) return null;
  if (!opts.listLimited && anonymousListPending(authHeader, body)) return null;
  if (Array.isArray(body)) {
    const out: unknown[] = [];
    for (const r of body) {
      if (r.method === "notifications/initialized") continue;
      out.push({ jsonrpc: "2.0", id: r.id ?? null, result: anonymousPayload(r.method ?? "") });
    }
    if (out.length === 0) return new Response(null, { status: 202 });
    return ok(out);
  }
  if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
  return rpcOk(body.id ?? null, anonymousPayload(body.method ?? ""));
}
/** RFC 9728 §3.1 + MCP auth spec: unauthenticated callers get HTTP 401 with a
 *  WWW-Authenticate challenge pointing at this server's metadata doc — never
 *  a bare 200. metadataUrl is the full doc URL (built from SUPABASE_URL by the
 *  caller — req.url carries an internal host/path inside the platform).
 *  The JSON-RPC error body is preserved so the jw3 CLI (which parses
 *  envelopes out of non-2xx bodies) keeps working unchanged. */
export function rpcAuthChallenge(id: unknown, metadataUrl: string, message: string) {
  return ok(
    { jsonrpc: "2.0", id: id ?? null, error: { code: -32001, message } },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}", error="invalid_token"`,
      },
    },
  );
}
export function rpcOk(id: unknown, result: unknown) {
  return ok({ jsonrpc: "2.0", id: id ?? null, result });
}
// Tool-level failures MUST return HTTP 200 result with isError:true (MCP spec:
// JSON-RPC error is for protocol-level failures only). Validation + downstream
// errors inside tools/call use this; auth/rate-limit/method errors keep rpcError.
export function toolError(id: unknown, message: string, data?: unknown) {
  return rpcOk(id, {
    content: [{ type: "text", text: data !== undefined ? `${message} ${JSON.stringify(data).slice(0, 500)}` : message }],
    isError: true,
  });
}
export function toolOk(id: unknown, payload: unknown) {
  return rpcOk(id, { content: [{ type: "text", text: toolText(payload) }] });
}

/** Serialize a tool payload for the MCP transport. Builders keep every
 *  payload under TOOL_MESSAGE_BUDGET_CHARS; this guard enforces
 *  TOOL_MESSAGE_HARD_CAP with a valid-JSON truncation envelope (parseable,
 *  with a narrow-and-page-again hint) instead of the old mid-JSON
 *  `.slice(0, 12000)` cut that hid tonight's trades from `jw3 diary`.
 *  NEVER slice serialized JSON here — a cut string is unparseable. */
export function toolText(payload: unknown) {
  const text = JSON.stringify(payload ?? null);
  if (text.length <= TOOL_MESSAGE_HARD_CAP) return text;
  return JSON.stringify({
    truncated: true,
    actual_chars: text.length,
    budget_chars: TOOL_MESSAGE_BUDGET_CHARS,
    hint: "payload exceeded the tool-message cap; narrow with limit/days/pair/day and page again",
  });
}

/**
 * The acting user plus the INBOUND MCP request: everything a hop is minted from
 * (W0B-FIX9). One value per request, passed to every `callEdge` invocation, so
 * the relay judges a CLI order on the CLI USER's address instead of on this
 * function's egress region (W0B-VKS8: okx+gateio from Mumbai, bitget+gateio
 * from Frankfurt).
 */
export type HopContext = { req: Request; sub: string; viaPat: boolean };

/** Bind this request's hop once, at the entry point where auth resolved the user. */
export function hopFor(req: Request, sub: string, viaPat: boolean): HopContext {
  return { req, sub, viaPat };
}

/**
 * The `x-jw3-hop` header for ONE callee, through the ONE shared emitter
 * (`_shared/internal-hop.ts`): chain rule (a) a valid inbound hop's ip, else
 * (b) this user's `cf-connecting-ip`, else (c) null. `{}` for a callee that does
 * not gate, for a missing subject, or when this function has no service key —
 * so a call site only ever spreads it, and a client-forged inbound hop can never
 * become the claim (the emitter re-verifies it against THIS user and target).
 */
export function hopHeadersFor(hop: HopContext | null | undefined, target: string): Record<string, string> {
  if (!hop || typeof hop.sub !== "string" || hop.sub === "") return {};
  return outboundHopHeader(hop.req, {
    target,
    sub: hop.sub,
    identity: { kind: hop.viaPat ? "pat" : "jwt", sub: hop.sub },
  });
}

export async function callEdge(
  baseUrl: string, authHeader: string, slug: string, body: Record<string, unknown>, ms = 25000,
  hop?: HopContext | null,
): Promise<unknown> {
  const r = await fetchWithTimeout(`${baseUrl}/functions/v1/${slug}`, {
    method: "POST",
    // `hop` rides EVERY hop this transport makes (MCP-SHIP3): the callee slug is
    // the hop's target, the authenticated user is its `sub`, and the address is
    // this user's own — never this function's region egress.
    headers: { "Content-Type": "application/json", "Authorization": authHeader, ...hopHeadersFor(hop, slug) },
    body: JSON.stringify(body),
    timeoutMs: ms,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${slug} ${r.status}: ${JSON.stringify(json).slice(0, 300)}`);
  return json;
}

/** Request-scoped context the split tool handlers close over in index.ts. */
export type ToolCtx = {
  admin: AnyClient;
  userId: string;
  supaUrl: string;
  authHeader: string;
  viaPat: boolean;
  scopes: string[];
  patPolicy?: PatPolicy;
  /** W0B-FIX9: the request's hop, so a split handler's own calls carry it too. */
  hop?: HopContext | null;
  callEdge: (
    baseUrl: string, authHeader: string, slug: string, body: Record<string, unknown>, ms?: number,
    hop?: HopContext | null,
  ) => Promise<unknown>;
};

