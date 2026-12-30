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
  const raw = (out && typeof out === "object" && "effective_policy" in (out as Record<string, unknown>)
    ? (out as { effective_policy?: unknown }).effective_policy
    : out) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return "effective policy unreadable";
  // Tolerate both unwrapped EffectivePolicySnapshot and legacy `{ ok, policy }` wrapper.
  const p = ("policy" in raw && raw.policy && typeof raw.policy === "object"
    ? raw.policy
    : raw) as Record<string, unknown>;
  if ("ok" in raw && raw.ok === false) {
    return `effective policy unavailable: ${String(raw.reason ?? "unknown error")}`;
  }
  const caps = (p.effective_caps && typeof p.effective_caps === "object"
    ? p.effective_caps
    : {}) as Record<string, unknown>;
  const usage = (p.usage_today && typeof p.usage_today === "object"
    ? p.usage_today
    : {}) as Record<string, unknown>;
  const perms = (p.permissions && typeof p.permissions === "object"
    ? p.permissions
    : {}) as Record<string, unknown>;
  const fmt = (v: unknown) => (v === null || v === undefined ? "—" : Array.isArray(v) ? (v.length ? v.join(",") : "any") : String(v));
  const usd = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? `$${v}` : "—");
  const autonomy = p.autonomy_level ?? p.autonomyLevel;
  const kill = p.kill_switch_enabled ?? p.killSwitchEnabled;
  const agentKill = p.agent_kill_switch_enabled;
  const breaker = p.circuit_breaker_tripped ?? p.circuitBreakerTripped;
  const autonomousEnabled = autonomy !== "propose_only" && kill !== true && agentKill !== true && breaker !== true;
  const agentId = p.agent_id ?? p.agentId;
  return [
    `autonomy=${fmt(autonomy)} autonomous_enabled=${fmt(autonomousEnabled)} kill_switch=${fmt(kill)} breaker=${fmt(breaker)}`,
    `per_order_cap=${usd(caps.max_position_usd ?? p.maxPositionUsd)} ask_above=${usd(caps.ask_above_threshold_usd)} daily_notional=${usd(usage.daily_notional_usd ?? p.dailyNotionalUsedUsd)}/${usd(caps.max_daily_notional_usd ?? p.maxDailyNotionalUsd)} daily_loss=${usd(usage.daily_realized_loss_usd ?? p.dailyLossUsedUsd)}/${usd(caps.max_daily_loss_usd ?? p.maxDailyLossUsd)}`,
    `daily_trades=${fmt(usage.daily_trade_count ?? p.dailyTradesUsed)}/${fmt(caps.max_trades_per_day ?? p.maxTradesPerDay)} max_leverage=${fmt(caps.max_leverage ?? p.maxLeverage)}x require_sl=${fmt(caps.require_stop_loss ?? p.requireStopLoss)}`,
    `markets=${fmt(perms.allowed_markets ?? p.allowedMarkets)} actions=${fmt(perms.allowed_actions ?? p.allowedActions)} venues=${fmt(perms.venue_allowlist ?? p.venueAllowlist)} symbols=${fmt(perms.symbol_allowlist ?? p.symbolAllowlist)}`,
    ...(agentId ? [`agent_id=${fmt(agentId)}`] : []),
    ...(agentKill === true ? ["agent_kill_switch=true"] : []),
  ].join("\n");
}
