// mcp-server/watches.ts — one-shot market watches over MCP: create_watch,
// list_watches, cancel_watch.
//
// The in-app agent's watch (propose_watch) is saved by agent-jobs
// `watch_create` when the user approves the card. Over MCP the harness IS the
// user acting with a `trade:propose` token (owner decision 2026-12-05), so the
// watch is created directly — through the SAME handler (agent-jobs/watches.ts
// handleWatchAction, synced byte-for-byte): validateWatch, Hyperliquid coin
// resolution (k-markets ×1000), the already-met notice (stored unarmed), the
// per-plan active-watch cap (PLAN_LIMITS[tier].alerts / WATCH_HARD_MAX_ACTIVE)
// and the remembered locale. A watch only notifies (per the user's quiet
// mode); it never places an order or moves funds.
import { handleWatchAction } from "../agent-jobs/watches.ts";
import { toolError, toolOk, type ToolCtx, WATCH_TOOL_NAMES, type WatchToolName } from "./tools.ts";

export function isWatchTool(name: unknown): name is WatchToolName {
  return typeof name === "string" && (WATCH_TOOL_NAMES as readonly string[]).includes(name);
}

/** agent-jobs action body for one MCP watch call. Pure. */
export function watchActionBody(name: WatchToolName, args: Record<string, unknown>): { action: string; body: Record<string, unknown> } {
  if (name === "list_watches") return { action: "watch_list", body: {} };
  if (name === "cancel_watch") return { action: "watch_cancel", body: { id: args.id } };
  const key = typeof args.idempotency_key === "string" ? args.idempotency_key.trim().slice(0, 100) : "";
  return {
    action: "watch_create",
    body: {
      watch: { kind: args.kind, coin: args.coin, threshold: args.threshold, days: args.days, note: args.note },
      ...(typeof args.locale === "string" ? { locale: args.locale } : {}),
      // Namespaced so an MCP retry key can never collide with an in-app card id.
      ...(key ? { createdFrom: `mcp:${key}` } : {}),
    },
  };
}

/** agent-jobs error code → the MCP error label (plan refusals read as `blocked:`). */
function label(code: string): string {
  if (code === "validation") return "validation";
  if (code === "plan_limit" || code === "plan_unavailable") return "blocked";
  if (code === "not_found") return "not_found";
  return "upstream";
}

export async function handleWatchTool(ctx: ToolCtx, id: unknown, name: WatchToolName, args: Record<string, unknown>): Promise<Response> {
  if (name !== "list_watches" && ctx.viaPat && !ctx.scopes.includes("trade:propose") && !ctx.scopes.includes("trade:execute")) {
    return toolError(id, `auth: ${name} needs the trade:propose scope (mint it in Settings → Harness Access)`);
  }
  const { action, body } = watchActionBody(name, args);
  const res = await handleWatchAction(ctx.admin, ctx.userId, action, body);
  if (!res) return toolError(id, `internal: watch action ${action} unavailable`);
  const json = await res.json().catch(() => null) as { data?: unknown; error?: { code?: string; message?: string } } | null;
  if (!res.ok || !json || json.error) {
    const code = json?.error?.code ?? "upstream";
    return toolError(id, `${label(code)}: ${json?.error?.message ?? `watch ${action} failed (${res.status})`}`);
  }
  return toolOk(id, {
    ...(json.data as Record<string, unknown>),
    ...(name === "create_watch" ? { disclaimer: "Notify-only: the watch messages the user once when it fires; it never places an order." } : {}),
  });
}
