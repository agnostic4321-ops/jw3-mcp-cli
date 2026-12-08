/**
 * `jw3 ton …` — STON.fi liquidity and farms on TON over MCP.
 *
 *   jw3 ton positions                         read_ton_defi mode=positions
 *   jw3 ton pools [--tokens TON,USDT] [--limit 8]   read_ton_defi mode=pools
 *   jw3 ton pool <pool-address>               read_ton_defi mode=pool (+ farms)
 *   jw3 ton add <pool> --amount 1.5 --token TON [--side both|single] --rationale "…"
 *   jw3 ton withdraw <pool> --amount <lp|max> --rationale "…"
 *   jw3 ton stake <pool> [--amount <lp|max>] [--farm <minter>] --rationale "…"
 *   jw3 ton unstake|claim <pool> [--farm <minter>] --rationale "…"
 *
 * add / withdraw / stake / unstake / claim are APPROVAL CARDS (propose_ton_
 * liquidity / propose_ton_farm): the server checks the pool live and records
 * the card; the user opens Portfolio → TON DeFi in-app, reviews the live quote
 * and signs in their own TON wallet. Nothing here signs or moves funds. The
 * builders are pure so bad input fails (exit 2) before any network call; the
 * server re-validates everything.
 */
import { callTool } from "../../mcp.js";
import { fail, needPat } from "../market.js";

type Opts = { json: boolean; url?: string; pat?: string };
export type TonFlags = {
  target?: string; tokens?: string; limit?: string; amount?: string; token?: string; side?: string; farm?: string; rationale?: string;
};
type Built = { tool: string; params: Record<string, unknown> } | { error: string };

export const TON_READS = ["positions", "pools", "pool"] as const;
export const TON_LIQUIDITY = ["add", "withdraw"] as const;
export const TON_FARM = ["stake", "unstake", "claim"] as const;
export const TON_USAGE =
  "jw3 ton <positions|pools|pool|add|withdraw|stake|unstake|claim> … (see `jw3 help ton`)";

const ADDR = /^(?:[A-Za-z0-9_-]{48}|-?\d:[0-9a-fA-F]{64})$/;
const AMOUNT = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/;

/** Pure: sub-command + flags → the MCP call, or why not. */
export function tonCall(sub: string | undefined, f: TonFlags): Built {
  const s = (sub ?? "positions").trim().toLowerCase();
  const target = f.target?.trim();
  if (s === "positions") return { tool: "read_ton_defi", params: { mode: "positions" } };
  if (s === "pools") {
    const params: Record<string, unknown> = { mode: "pools" };
    if (f.tokens !== undefined) {
      const t = f.tokens.split(",").map((x) => x.trim()).filter(Boolean);
      if (t.length !== 2) return { error: "--tokens needs exactly two tokens, e.g. TON,USDT" };
      params.tokens = t;
    }
    if (f.limit !== undefined) {
      const n = Number(f.limit);
      if (!/^\d+$/.test(f.limit) || n < 1 || n > 15) return { error: "--limit must be 1..15" };
      params.limit = n;
    }
    return { tool: "read_ton_defi", params };
  }
  if (s === "pool") {
    if (!target || !ADDR.test(target)) return { error: "pool needs a STON.fi pool address: jw3 ton pool <address>" };
    return { tool: "read_ton_defi", params: { mode: "pool", pool: target } };
  }
  const isLiq = (TON_LIQUIDITY as readonly string[]).includes(s);
  const isFarm = (TON_FARM as readonly string[]).includes(s);
  if (!isLiq && !isFarm) return { error: `sub-command must be one of ${[...TON_READS, ...TON_LIQUIDITY, ...TON_FARM].join("|")}` };
  if (!target || !ADDR.test(target)) return { error: `${s} needs the pool address first: jw3 ton ${s} <pool-address> …` };
  const rationale = f.rationale?.trim();
  if (!rationale) return { error: "--rationale \"…\" is required (it is shown on the approval card)" };
  const amount = f.amount?.trim();
  const params: Record<string, unknown> = { action: s, pool: target, rationale };
  if (s === "add") {
    if (!amount || !AMOUNT.test(amount) || !(Number(amount) > 0)) return { error: "add needs --amount <positive decimal> (human units of --token)" };
    if (!f.token?.trim()) return { error: "add needs --token <symbol or jetton address> (one of the pool's two tokens)" };
    if (f.side !== undefined && f.side !== "both" && f.side !== "single") return { error: "--side must be both or single" };
    Object.assign(params, { amount, token: f.token.trim() }, f.side ? { side: f.side } : {});
    return { tool: "propose_ton_liquidity", params };
  }
  if (s === "withdraw") {
    if (!amount || (amount !== "max" && (!AMOUNT.test(amount) || !(Number(amount) > 0)))) return { error: "withdraw needs --amount <LP amount|max>" };
    params.amount = amount;
    return { tool: "propose_ton_liquidity", params };
  }
  if (f.farm !== undefined) {
    if (!ADDR.test(f.farm.trim())) return { error: "--farm must be a TON farm minter address" };
    params.farm = f.farm.trim();
  }
  if (s === "stake") {
    if (amount !== undefined && amount !== "max" && (!AMOUNT.test(amount) || !(Number(amount) > 0))) return { error: "stake --amount must be an LP amount or max" };
    if (amount) params.amount = amount;
  } else if (amount !== undefined) {
    return { error: `${s} takes no --amount (it acts on the staked position)` };
  }
  return { tool: "propose_ton_farm", params };
}

export async function cmdTon(sub: string | undefined, f: TonFlags, opts: Opts): Promise<void> {
  const built = tonCall(sub, f);
  if ("error" in built) {
    console.error(`Bad ton command: ${built.error} — nothing was sent.`);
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
  if (opts.json || built.tool === "read_ton_defi") {
    console.log(JSON.stringify(out, null, opts.json ? 0 : 2));
    return;
  }
  const r = (out ?? {}) as { proposal_id?: string; deep_link?: string; approve_in?: string };
  console.log(`Proposed (approval card, nothing executed): ${built.tool} ${String(built.params.action)} id=${r.proposal_id ?? "?"}`);
  if (r.deep_link) console.log(`Open to review and sign: ${r.deep_link}`);
  if (r.approve_in) console.log(r.approve_in);
}
