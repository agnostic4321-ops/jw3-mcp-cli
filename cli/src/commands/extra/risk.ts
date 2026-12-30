/**
 * Risk-limits reads (split from extra.ts). Read-only except propose/diary-note, which queue Diary
 * approvals for in-app approve-and-sign — never execute.
 */
import { callTool } from "../../mcp.js";
import { fail, needPat } from "../market.js";

export async function cmdRisk(opts: { json: boolean; state?: boolean; url?: string; pat?: string }): Promise<void> {
  const pat = needPat(opts.pat);
  if (!pat) return;
  let out: unknown;
  try {
    out = await callTool("read_risk_limits", {}, pat, opts.url);
  } catch (e) {
    fail(e);
    return;
  }
  if (opts.state && !opts.json) {
    console.log(formatRiskState(out));
    return;
  }
  console.log(JSON.stringify(out, null, opts.json ? 0 : 2));
}

/**
 * Pure one-screen risk-state summary (same posture the app's Risk settings
 * display reads: kill switch, autonomy, breaker, caps vs daily usage).
 * Tolerates both the `{ risk_limits }` envelope and a bare row — unknown
 * fields read as unknown, never as safe.
 */
export function formatRiskState(out: unknown): string {
  const row = (out && typeof out === "object" && "risk_limits" in (out as Record<string, unknown>)
    ? (out as { risk_limits?: unknown }).risk_limits
    : out) as Record<string, unknown> | null;
  if (!row || typeof row !== "object") return "risk state unreadable (no row)";
  const str = (v: unknown): string =>
    v === null || v === undefined ? "?" : typeof v === "string" ? v : JSON.stringify(v);
  const num = (v: unknown): string =>
    typeof v === "number" && Number.isFinite(v) ? String(v) : "?";
  const left = (cap: unknown, used: unknown): string => {
    if (typeof cap !== "number" || !Number.isFinite(cap)) return "uncapped";
    if (typeof used !== "number" || !Number.isFinite(used)) return `cap ${cap}`;
    return `${cap - used} left of ${cap}`;
  };
  return [
    `kill_switch=${str((row as Record<string, unknown>).kill_switch_enabled)} autonomy=${str((row as Record<string, unknown>).autonomy_level)}`,
    `breaker=${str(row.circuit_breaker_enabled)} tripped_at=${str(row.circuit_breaker_tripped_at)}`,
    `loss: ${str((row as Record<string, unknown>).daily_realized_loss_usd)}/${str((row as Record<string, unknown>).max_daily_loss_usd)} trades: ${str((row as Record<string, unknown>).daily_trade_count)}/${str((row as Record<string, unknown>).max_trades_per_day)}`,
    `notional: ${left((row as Record<string, unknown>).max_daily_notional_usd, (row as Record<string, unknown>).daily_notional_usd)} position_cap=${num((row as Record<string, unknown>).max_position_usd)} leverage_cap=${num((row as Record<string, unknown>).max_leverage)}`,
  ].join("\n");
}

export async function cmdPolicy(opts: {
  agentId?: string;
  json: boolean;
  url?: string;
  pat?: string;
}): Promise<void> {
  const pat = needPat(opts.pat);
  if (!pat) return;
  const args: Record<string, unknown> = {};
  if (opts.agentId && opts.agentId.trim()) args.agentId = opts.agentId.trim();
  let out: unknown;
  try {
    out = await callTool("read_effective_policy", args, pat, opts.url);
  } catch (e) {
    fail(e);
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify(out));
    return;
  }
  console.log(formatEffectivePolicy(out));
}

export function formatEffectivePolicy(out: unknown): string {
  const p = (out && typeof out === "object" && "effective_policy" in (out as Record<string, unknown>)
    ? (out as { effective_policy?: unknown }).effective_policy
    : out) as Record<string, unknown> | null;
  if (!p || typeof p !== "object") return "effective policy unreadable";
  const fmt = (v: unknown) => (v === null || v === undefined ? "—" : Array.isArray(v) ? (v.length ? v.join(",") : "any") : String(v));
  const usd = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? `$${v}` : "—");
  return [
    `autonomy=${fmt(p.autonomyLevel)} autonomous_enabled=${fmt(p.autonomousEnabled)} kill_switch=${fmt(p.killSwitchEnabled)} breaker=${fmt(p.circuitBreakerTripped)}`,
    `per_order_cap=${usd(p.maxPositionUsd)} daily_notional=${usd(p.dailyNotionalUsedUsd)}/${usd(p.maxDailyNotionalUsd)} daily_loss=${usd(p.dailyLossUsedUsd)}/${usd(p.maxDailyLossUsd)}`,
    `daily_trades=${fmt(p.dailyTradesUsed)}/${fmt(p.maxTradesPerDay)} max_leverage=${fmt(p.maxLeverage)}x require_sl=${fmt(p.requireStopLoss)}`,
    `markets=${fmt(p.allowedMarkets)} actions=${fmt(p.allowedActions)} venues=${fmt(p.venueAllowlist)} symbols=${fmt(p.symbolAllowlist)}`,
    ...(p.agentId ? [`agent_id=${fmt(p.agentId)}`] : []),
    ...(p.blockedReason ? [`blocked_reason=${fmt(p.blockedReason)}`] : []),
  ].join("\n");
}
