// mcp-server/chat-cards.ts — the cycle-2 approval cards over MCP:
// propose_rwa_trade, propose_twap, propose_dca, propose_schedule,
// propose_strategy_plan.
//
// Same args as the chat: the chat's own validateToolArgs (schema + the
// cross-field rules in rwa.ts / advanced-orders.ts / strategy-plan.ts, incl.
// every plan/schedule leg validated as its own card). Same plan gate as the
// chat (planToolVerdict: off never refuses, shadow logs, enforce refuses
// Free). Same landing: one agent_action_log row (status proposed, the chat's
// action_type) + one Diary feed row, and a deep link to the in-app ticket
// where the user reviews and signs. NOTHING here executes or moves funds —
// these names sit in the app's NEVER_AUTO_EXECUTE set.
import { validateToolArgs } from "../agent-chat/arg-validate.ts";
import { rwaTradeLink } from "../agent-chat/rwa.ts";
import { planFeatureFor, planToolVerdict } from "../agent-chat/advanced-orders.ts";
import { planLegs } from "../agent-chat/strategy-plan.ts";
import { readEntitlements } from "../_shared/entitlements.ts";
import { parsePlansMode } from "../_shared/plans-contract.ts";
import {
  APP_ORIGIN,
  CHAT_CARD_ACTION_TYPE,
  type ChatCardName,
  dcaDeepLink,
  logServer,
  toolError,
  toolOk,
  type ToolCtx,
  twapDeepLink,
} from "./tools.ts";
import { recordProposal, type ProposalKind } from "./proposal-store.ts";

const text = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** In-app path a single card lands on; null when the card has no MCP-side landing. */
export function cardPath(name: string, args: Record<string, unknown>): string | null {
  if (name === "propose_rwa_trade") return rwaTradeLink(args);
  if (name === "propose_twap") return twapDeepLink(args);
  if (name === "propose_dca") return dcaDeepLink(args);
  return null;
}

/** Each leg of a plan / schedule with its own landing (null = open it from the Diary). */
export function legLinks(name: ChatCardName, args: Record<string, unknown>): Array<{ tool: string; deep_link: string | null }> {
  const legs = name === "propose_strategy_plan"
    ? planLegs(args)
    : name === "propose_schedule"
    ? planLegs({ legs: [args.leg] })
    : [];
  return legs.map((l) => {
    const p = cardPath(l.tool, l.args);
    return { tool: l.tool, deep_link: p ? APP_ORIGIN + p : null };
  });
}

/** The card's deep link: its own landing, else its first leg's, else the trading page (the app's fallback). */
export function cardDeepLink(name: ChatCardName, args: Record<string, unknown>): string {
  const own = cardPath(name, args);
  if (own) return APP_ORIGIN + own;
  const first = legLinks(name, args).find((l) => l.deep_link);
  return first?.deep_link ?? `${APP_ORIGIN}/dashboard/trading`;
}

/** agent_analyses.asset (NOT NULL): the card's subject. */
function cardAsset(name: ChatCardName, args: Record<string, unknown>): string {
  const subject = name === "propose_rwa_trade"
    ? text(args.asset, 32)
    : name === "propose_twap"
    ? text(args.market, 32)
    : name === "propose_dca"
    ? text(args.output_token, 64)
    : name === "propose_schedule"
    ? text(args.title, 64)
    : text(args.goal, 64);
  return subject || name;
}

export async function handleChatCard(
  ctx: ToolCtx,
  id: unknown,
  name: ChatCardName,
  args: Record<string, unknown>,
  corr: string,
): Promise<Response> {
  // trade:execute is the default scope for the user's own harness (JWT) —
  // PAT callers need trade:propose or trade:execute minted.
  if (ctx.viaPat && !ctx.scopes.includes("trade:propose") && !ctx.scopes.includes("trade:execute")) {
    return toolError(id, `auth: ${name} needs the trade:propose scope (mint it in Settings → Harness Access)`);
  }
  const verdict = validateToolArgs(name, args);
  if (!verdict.ok) return toolError(id, `validation: ${verdict.error}`, { hint: verdict.hint });

  const feature = planFeatureFor(name);
  const mode = parsePlansMode(Deno.env.get("PLANS_MODE"));
  if (feature && mode !== "off") {
    const ent = await readEntitlements(ctx.admin, ctx.userId).catch(() => null);
    const pv = planToolVerdict(feature, ent, mode);
    if (pv.ok && pv.shadow) console.log(`[mcp-server] plan_gate_shadow ${name} tier=${ent?.tier ?? "free"}`);
    if (!pv.ok) return toolError(id, `blocked: ${pv.reason}`);
  }

  const deepLink = cardDeepLink(name, args);
  const legs = legLinks(name, args);
  const kind = CHAT_CARD_ACTION_TYPE[name] as ProposalKind;
  const proposal = await recordProposal({
    admin: ctx.admin,
    userId: ctx.userId,
    kind,
    asset: cardAsset(name, args),
    sentiment: null,
    summary: text(args.rationale, 2000) || null,
    indicators: { source: ctx.viaPat ? "mcp-harness" : "mcp-jwt", tool: name, deep_link: deepLink },
    params: { tool: name, args },
  });
  if (!proposal.ok) {
    logServer(corr, `${name} insert failed:`, proposal.error);
    return toolError(id, "upstream: could not record proposal");
  }
  return toolOk(id, {
    proposal_id: proposal.record.action_id,
    status: "proposed",
    action_type: kind,
    deep_link: deepLink,
    ...(legs.length ? { legs } : {}),
    approve_in: legs.length
      ? "Open each leg in-app (deep_link per leg); the user reviews and signs every leg separately"
      : "Open deep_link: the in-app ticket opens prefilled; the user reviews the live quote and signs",
    note: "Approval card only: JW3 never executes it by itself and nothing moves until the user signs in-app.",
  });
}

/** Typed guard for the dispatcher. */
export function isChatCard(name: unknown): name is ChatCardName {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(CHAT_CARD_ACTION_TYPE, name);
}
