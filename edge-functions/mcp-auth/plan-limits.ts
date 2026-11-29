// mcp-auth/plan-limits.ts — plan-tier limits on harness tokens.
//
// A new token (PAT create, OAuth approve) is checked against the user's plan:
// at most `limitsFor(tier).patMax` live tokens, and no scope above
// `limitsFor(tier).patScope` (mcp:read < trade:propose < trade:execute).
// Applied ONLY when PLANS_MODE=enforce; shadow logs the would-be refusal and
// mints anyway; off is today's behaviour. Existing tokens are never touched
// (a downgrade does not revoke anything), and rotate keeps its row count.
import type { AnyClient } from "../_shared/clients.ts";
import { readEntitlements } from "../_shared/entitlements.ts";
import { limitsFor, parsePlansMode, type PlansMode, type PlanTier } from "../_shared/plans-contract.ts";

const SCOPE_RANK: Readonly<Record<string, number>> = { "mcp:read": 0, "trade:propose": 1, "trade:execute": 2 };

/** Pure verdict: the refusal text, or null when the plan allows the mint. */
export function patPlanVerdict(tier: PlanTier, activeCount: number, scopes: readonly string[]): string | null {
  const lim = limitsFor(tier);
  const best = SCOPE_RANK[lim.patScope] ?? 0;
  const over = scopes.filter((s) => (SCOPE_RANK[s] ?? 0) > best);
  if (over.length) {
    return `plan: the ${tier} plan allows harness tokens up to ${lim.patScope}; ${over.join(" ")} needs a higher plan. Mint ${lim.patScope} instead, or upgrade.`;
  }
  if (activeCount >= lim.patMax) {
    return `plan: the ${tier} plan allows ${lim.patMax} active harness token${lim.patMax === 1 ? "" : "s"} (you have ${activeCount}). Revoke one first, or upgrade.`;
  }
  return null;
}

/** Live (unrevoked, unexpired) tokens; null when unreadable. */
async function activeTokenCount(admin: AnyClient, userId: string, nowMs: number): Promise<number | null> {
  const { data, error } = await admin.from("mcp_tokens").select("id,expires_at").eq("user_id", userId).eq("revoked", false);
  if (error || !Array.isArray(data)) return null;
  return (data as Array<{ expires_at?: string | null }>)
    .filter((r) => !r.expires_at || Date.parse(r.expires_at) > nowMs).length;
}

/**
 * The refusal for minting `scopes` now, or null to mint. Enforce fails
 * closed: an unreadable token count refuses (an unreadable plan already
 * reads as Free inside readEntitlements).
 */
export async function patPlanRefusal(
  admin: AnyClient,
  userId: string,
  scopes: readonly string[],
  mode: PlansMode = parsePlansMode(Deno.env.get("PLANS_MODE")),
  nowMs: number = Date.now(),
): Promise<string | null> {
  if (mode === "off") return null;
  const [ent, count] = await Promise.all([readEntitlements(admin, userId, nowMs), activeTokenCount(admin, userId, nowMs)]);
  const verdict = count == null
    ? "plan: could not verify your active harness tokens right now; try again."
    : patPlanVerdict(ent.tier, count, scopes);
  if (verdict && mode === "shadow") {
    console.log(`[mcp-auth] plan_gate_shadow pat tier=${ent.tier} active=${count ?? "?"} scopes=${scopes.join(" ")}`);
    return null;
  }
  return verdict;
}
