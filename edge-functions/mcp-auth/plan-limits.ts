// mcp-auth/plan-limits.ts — harness token limits (free terminal model).
//
// Subscription tiers were removed in favor of the free terminal + AI credits
// model, so harness token minting is no longer gated by subscription tier.
// Kept as a no-op helper so token.ts and oauth.ts retain their call sites.
import type { AnyClient } from "../_shared/clients.ts";

export function patPlanRefusal(
  _admin: AnyClient,
  _userId: string,
  _scopes: readonly string[],
): Promise<string | null> {
  return Promise.resolve(null);
}
