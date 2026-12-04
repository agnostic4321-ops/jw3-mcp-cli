/**
 * `jw3 propose-card <word> --args '<json>'` — every chat approval card J
 * proposes in-app, over MCP: the cycle-2 cards (rwa, twap, dca, schedule,
 * plan) and the parity cards (swap, bridge, cex, perps, limit, cancel,
 * transfer, close, reduce, stop-be, exits, connect, launchpad, chart). The
 * args object is the chat card's own schema; the server validates it exactly
 * like the chat does (plus strict venue / chain / pair checks; cex and perps
 * also need the analyze_market verdict as jev_verdict). Approval card only:
 * the result carries the in-app deep_link where the user reviews and signs.
 * Never executes, never moves funds.
 */
import { callTool } from "../../mcp.js";
import { fail, needPat } from "../market.js";

export const CARD_TOOLS: Readonly<Record<string, string>> = {
  rwa: "propose_rwa_trade",
  twap: "propose_twap",
  dca: "propose_dca",
  schedule: "propose_schedule",
  plan: "propose_strategy_plan",
  swap: "propose_swap",
  bridge: "propose_bridge",
  cex: "propose_trade_cex",
  perps: "propose_trade_perps",
  limit: "propose_limit_order",
  cancel: "propose_cancel_order",
  transfer: "propose_transfer",
  close: "propose_close_position",
  reduce: "propose_reduce_position",
  "stop-be": "propose_move_stop_be",
  exits: "propose_set_exits",
  connect: "propose_connect",
  launchpad: "propose_launchpad_action",
  chart: "navigate_trading",
};

/** Pure: card word + JSON args -> the MCP call, or why not (exit 2, nothing sent). */
export function cardCall(card: string | undefined, argsJson: string | undefined): { tool: string; params: Record<string, unknown> } | { error: string } {
  const tool = card && Object.prototype.hasOwnProperty.call(CARD_TOOLS, card) ? CARD_TOOLS[card] : undefined;
  if (!tool) return { error: `card must be one of ${Object.keys(CARD_TOOLS).join("|")}` };
  if (!argsJson) return { error: "--args '<json object>' is required (the card's own arguments)" };
  let params: unknown;
  try {
    params = JSON.parse(argsJson);
  } catch {
    return { error: "--args is not valid JSON" };
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) return { error: "--args must be a JSON object" };
  return { tool, params: params as Record<string, unknown> };
}

export async function cmdProposeCard(
  o: { card?: string; args?: string },
  opts: { json: boolean; url?: string; pat?: string },
): Promise<void> {
  const built = cardCall(o.card, o.args);
  if ("error" in built) {
    console.error(`Bad card: ${built.error} — nothing was sent.`);
    process.exitCode = 2;
    return;
  }
  const pat = needPat(opts.pat);
  if (!pat) return;
  let out: unknown;
  try {
    out = await callTool(built.tool, built.params, pat, opts.url);
  } catch (e) {
    fail(e);
    return;
  }
  if (typeof out === "string") {
    try {
      out = JSON.parse(out) as unknown;
    } catch {
      console.log(out);
      return;
    }
  }
  if (opts.json) {
    console.log(JSON.stringify(out));
    return;
  }
  const r = (out ?? {}) as { proposal_id?: string; deep_link?: string; approve_in?: string };
  console.log(`Proposed (approval card, nothing executed): ${built.tool} id=${r.proposal_id ?? "?"}`);
  if (r.deep_link) console.log(`Open to review and sign: ${r.deep_link}`);
  if (r.approve_in) console.log(r.approve_in);
}
