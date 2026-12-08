// mcp-server/ton-defi-tools.ts — tool definitions for STON.fi (TON) liquidity
// and farms over MCP: one read (read_ton_defi) and two approval cards
// (propose_ton_liquidity, propose_ton_farm). Pure data: no imports from
// tools.ts (which spreads these into TOOLS), so there is no import cycle.
// Handler: ./ton-defi.ts.
//
// The app has these actions on Portfolio → TON DeFi (the `ton-defi` edge fn
// builds unsigned TonConnect messages; harness PATs are refused there by
// design). Over MCP a card therefore only PROPOSES: it is recorded, and the
// user opens the TON DeFi row in-app, reviews the live quote and signs in
// their own TON wallet. Nothing here builds, signs or moves funds.

export const TON_DEFI_READ = "read_ton_defi";
export const TON_DEFI_CARD_NAMES = ["propose_ton_liquidity", "propose_ton_farm"] as const;
export type TonDefiCardName = typeof TON_DEFI_CARD_NAMES[number];
export const TON_DEFI_TOOL_NAMES = [TON_DEFI_READ, ...TON_DEFI_CARD_NAMES] as const;
export type TonDefiToolName = typeof TON_DEFI_TOOL_NAMES[number];

/** agent_action_log.action_type per card action (existing enum values: no migration). */
export const TON_DEFI_ACTION_TYPE = {
  add: "invest",
  stake: "invest",
  withdraw: "exit_invest",
  unstake: "exit_invest",
  claim: "exit_invest",
} as const;

const ADDR = "TON address (user-friendly EQ…/UQ… or raw 0:…)";
const RATIONALE = { type: "string", description: "Why this action, in one or two sentences (shown on the card)." };

export const TON_DEFI_TOOLS = [
  {
    name: TON_DEFI_READ,
    title: "Read STON.fi liquidity and farms (TON)",
    annotations: { readOnlyHint: true, openWorldHint: true },
    description:
      "READ-ONLY: STON.fi liquidity on TON (TON is also called GRAM). mode=positions: the user's own LP / farm / stake positions across their linked TON wallets (same reader as the in-app agent and Portfolio; amounts are human units, apr in %/yr, null = unknown, never 0; an LP token may also appear in balances, never count it twice). mode=pools: the most popular STON.fi v2 pools that take new liquidity (or the pools of one pair with tokens=[A,B], symbols such as TON/USDT or jetton addresses), with TVL, APR, fee and whether JW3 can add liquidity there. mode=pool: one pool by address plus its operational farms (farm minter, APR, reward tokens). Never builds, signs or moves funds.",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["positions", "pools", "pool"], description: "positions (default) | pools | pool" },
        pool: { type: "string", description: `mode=pool: the pool ${ADDR}.` },
        tokens: {
          type: "array", items: { type: "string" }, minItems: 2, maxItems: 2,
          description: "mode=pools: exactly two tokens (symbol from JW3's TON list, e.g. TON, USDT, STON, or a jetton address) to list that pair's pools.",
        },
        limit: { type: "number", minimum: 1, maximum: 15, description: "mode=pools: rows to return (1..15, default 8)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "propose_ton_liquidity",
    title: "Propose a STON.fi liquidity action (TON)",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      "APPROVAL CARD ONLY — NEVER auto-executed: propose adding liquidity to, or withdrawing it from, a STON.fi v2 pool on TON. The pool is checked live on STON.fi (an add is refused when the pool does not take new liquidity here). Recorded as a proposed card; the result carries deep_link (Portfolio → TON DeFi), where the user opens the pool row, reviews the live quote (min LP out, share, price impact, gas, the entry cap) and signs in their own TON wallet. Nothing moves until they sign. Needs the trade:propose scope (PAT).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "withdraw"], description: "add = provide liquidity; withdraw = burn LP tokens for the two pool tokens." },
        pool: { type: "string", description: `The STON.fi pool ${ADDR} (from read_ton_defi).` },
        amount: { type: "string", description: "add: amount of `token` to deposit (human units, e.g. \"1.5\"). withdraw: LP tokens to burn (human units) or \"max\"." },
        token: { type: "string", description: "add only: which of the pool's two tokens `amount` is in (symbol such as TON/USDT, or the jetton address)." },
        side: { type: "string", enum: ["both", "single"], description: "add only: both = a balanced deposit of both tokens (default); single = one-sided from `token`." },
        rationale: RATIONALE,
      },
      required: ["action", "pool", "amount", "rationale"],
      additionalProperties: false,
    },
  },
  {
    name: "propose_ton_farm",
    title: "Propose a STON.fi farm action (TON)",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      "APPROVAL CARD ONLY — NEVER auto-executed: propose staking LP tokens in a STON.fi farm, unstaking them, or claiming farm rewards. The pool is checked live on STON.fi (a stake needs an operational farm on that pool). Recorded as a proposed card; the result carries deep_link (Portfolio → TON DeFi), where the user opens the pool row, reviews and signs in their own TON wallet. Nothing moves until they sign. Needs the trade:propose scope (PAT).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["stake", "unstake", "claim"], description: "stake LP tokens, unstake them, or claim rewards." },
        pool: { type: "string", description: `The STON.fi pool ${ADDR} the farm belongs to.` },
        farm: { type: "string", description: `Optional farm minter ${ADDR} (from read_ton_defi mode=pool); default = the pool's operational farm.` },
        amount: { type: "string", description: "stake only: LP tokens to stake (human units) or \"max\" (default max)." },
        rationale: RATIONALE,
      },
      required: ["action", "pool", "rationale"],
      additionalProperties: false,
    },
  },
];

/** Rate budget for the read (pools mode fans out ~2 asset reads per pool). */
export const TON_DEFI_READ_RATE_LIMIT = { limit: 20, windowSec: 60, bucket: "mcp-server:read_ton_defi" };

export function isTonDefiTool(name: unknown): name is TonDefiToolName {
  return typeof name === "string" && (TON_DEFI_TOOL_NAMES as readonly string[]).includes(name);
}
