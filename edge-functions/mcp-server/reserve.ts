// mcp-server/reserve.ts — the reserve_sweep tool handler.
//
// Dry-run by default (plan only, zero bytes to the venue, no YOLO gate):
// reads balancesAll, computes the excess over keep, returns the two-leg
// plan. Live fire (dryRun:false, gated by writeGate in index.ts) chains
// cex-proxy transferReserve futures-to-main then main-to-trade for the
// SAME amount and audits the sweep.
//
// B4e-F4: a 2xx is not a completed transfer. Each leg's BODY is read, so
// `executed` is logged only when BOTH legs answered without an error and
// without ok:false; leg 1 failing stops before leg 2; leg 2 failing after
// leg 1 moved the funds reports a PARTIAL sweep naming where they are; no
// transfer is ever retried and no `sweeps` row is written for a sweep that
// did not complete.
import { resolveOrderTarget } from "../_shared/order-resolve.ts";
import type { ConnectionAdmin } from "../_shared/order-resolve.ts";
import {
  normalizeReserveCurrency,
  planReserveSweep,
  validateReserveSweepArgs,
} from "../_shared/reserve.ts";
import { toolError, toolOk, type ToolCtx } from "./tools.ts";
import { logServer, newCorrelationId, upstreamErrorText } from "./tools.ts";
// B4e-F4: each transfer leg's BODY is read, and a thrown leg is classified as
// a definite refusal vs an unknown outcome (S4a-5).
import { answerWriteThrow, classifyWriteThrow, payloadFailure } from "./write-outcome.ts";

type BalancesAll = {
  accounts?: Record<string, Array<{ asset?: unknown; free?: unknown; total?: unknown }>>;
};

export async function handleReserveSweep(
  ctx: ToolCtx,
  id: unknown,
  args: Record<string, unknown>,
): Promise<Response> {
  const corr = newCorrelationId();
  const { admin, userId, supaUrl, authHeader, callEdge, hop } = ctx;
  const keepRaw = args.keep === undefined ? 10 : Number(args.keep);
  const vErr = validateReserveSweepArgs({ keep: args.keep ?? 10, currency: args.currency ?? "USDT" });
  const currency = normalizeReserveCurrency(args.currency ?? "USDT");
  if (!currency || vErr) {
    return toolError(id, `validation: reserve_sweep ${vErr ?? "needs a supported currency (USDT, USDC, BTC, ETH)"}`);
  }
  if (!Number.isFinite(keepRaw) || keepRaw < 0) {
    return toolError(id, "validation: reserve_sweep keep must be a non-negative number");
  }
  const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, {
    exchange: args.exchange,
    connectionId: args.connectionId,
  });
  if (!target.ok) return toolError(id, `not_found: order target failed: ${target.error}`);
  if (target.exchange !== "kucoin") {
    return toolError(id, `validation: reserve_sweep is KuCoin-only (got ${target.exchange})`);
  }
  let all: BalancesAll;
  try {
    all = (await callEdge(supaUrl, authHeader, "cex-proxy", {
      action: "balancesAll",
      connectionId: target.connectionId,
    }, 45000, hop)) as BalancesAll;
  } catch (e) {
    logServer(corr, "reserve_sweep balances read failed:", e instanceof Error ? e.message : e);
    return toolError(id, upstreamErrorText(corr));
  }
  const rows = all?.accounts?.futures ?? [];
  let free = 0;
  for (const r of rows) {
    const asset = String(r?.asset ?? "").trim().toUpperCase();
    const canon = asset === "XBT" ? "BTC" : asset;
    if (canon === currency) free += Number(r?.free) || 0;
  }
  const plan = planReserveSweep(free, keepRaw, currency);
  const base = { connectionId: target.connectionId, exchange: target.exchange };
  if (args.dryRun !== false || plan.noop) {
    return toolOk(id, { dryRun: true, ...base, ...plan });
  }
  // ── LIVE: two legs, and each leg's BODY is read (B4e-F4) ────────────────
  //
  // A 2xx is not a completed transfer: cex-proxy's outer catch answers an
  // upstream failure with HTTP 200 + {error, code:"upstream", fallback:true},
  // so `callEdge` resolving proves only that an answer arrived. The order and
  // the honesty rules:
  //
  //   * leg 1 (futures-to-main) is sent alone. If it fails — thrown OR a
  //     failure body — leg 2 is NEVER sent: a second transfer on an unproven
  //     first could move funds twice;
  //   * if leg 2 fails after leg 1 succeeded, the sweep is PARTIAL and the
  //     answer says where the funds are (the KuCoin MAIN wallet), never
  //     "executed";
  //   * a transfer is never retried, and the `sweeps` row — the record of a
  //     COMPLETED sweep — is written only when BOTH legs answered clean.
  const legs: Array<{ leg: string; answer: unknown }> = [];
  const sentLegs: string[] = [];

  const sendLeg = (leg: "futures-to-main" | "main-to-trade") => {
    sentLegs.push(leg);
    return callEdge(supaUrl, authHeader, "cex-proxy", {
      action: "transferReserve",
      connectionId: target.connectionId,
      leg,
      currency,
      amount: plan.sweepAmount,
      dryRun: false,
    }, 45000, hop);
  };

  /** One audit row per sweep attempt; best-effort, never throws. */
  const audit = async (status: "executed" | "failed" | "unknown", result: Record<string, unknown>) => {
    try {
      await admin.from("agent_action_log").insert({
        user_id: userId,
        action_type: "trade_cex",
        status,
        params: {
          mcp_reserve_sweep: true,
          ticket: args,
          resolved: base,
          plan,
        },
        result,
        decided_via: "mcp-yolo",
      });
    } catch { /* audit is best-effort; the transfers already happened */ }
  };

  let first: unknown;
  try {
    first = await sendLeg("futures-to-main");
  } catch (e) {
    logServer(corr, "reserve_sweep leg futures-to-main rejected (second leg NOT sent):", e instanceof Error ? e.message : e);
    // A 499/5xx may have moved the funds; a 4xx refusal definitely did not.
    await audit(classifyWriteThrow(e).kind === "unknown" ? "unknown" : "failed", { legs, sentLegs, completed: false });
    return answerWriteThrow(id, "reserve_sweep", e, corr);
  }
  legs.push({ leg: "futures-to-main", answer: first });
  const firstFailure = payloadFailure(first);
  if (firstFailure !== null) {
    logServer(corr, "reserve_sweep leg futures-to-main answered a failure (second leg NOT sent):", firstFailure.message);
    // X2: a leg's payload failure is the table's UNKNOWN class — the transfer
    // may or may not have reached the venue.
    await audit("unknown", { legs, sentLegs, completed: false });
    return toolError(
      id,
      `outcome unknown: reserve_sweep — leg futures-to-main did not complete: ${firstFailure.message}. ` +
        `The second leg (main-to-trade) was NOT sent. ` +
        `The write may or may not have reached the venue: check the futures and main wallet balances before retrying. ` +
        `Nothing was retried here.`,
      { legs, sentLegs },
    );
  }

  let second: unknown;
  try {
    second = await sendLeg("main-to-trade");
  } catch (e) {
    logServer(corr, "reserve_sweep leg main-to-trade rejected (futures-to-main already moved):", e instanceof Error ? e.message : e);
    const verdict = classifyWriteThrow(e);
    // A thrown leg 2: a definite 4xx refusal moved nothing further, so the
    // funds sit in MAIN. A 499/5xx may have reached the venue, so both
    // wallets are possible and neither is claimed. X2: the audit status
    // follows the same split — `failed` for a refusal, `unknown` otherwise.
    const where = verdict.kind === "unknown"
      ? "the KuCoin MAIN wallet unless that transfer reached the trade wallet"
      : "the KuCoin MAIN wallet";
    await audit(verdict.kind === "unknown" ? "unknown" : "failed", { legs, sentLegs, partial: true, where });
    const why = verdict.kind === "unknown"
      ? "did not answer (its transfer may or may not have reached the trade wallet)"
      : `was refused (cex-proxy ${verdict.status}: ${verdict.detail})`;
    return toolError(
      id,
      `partial: reserve_sweep — leg futures-to-main moved ${plan.sweepAmount} ${currency} into the KuCoin MAIN wallet, ` +
        `and leg main-to-trade ${why}. The funds are in ${where}. ` +
        `The sweep is NOT complete and was not retried: check the main and trade balances before acting.`,
      { legs, sentLegs },
    );
  }
  legs.push({ leg: "main-to-trade", answer: second });
  const secondFailure = payloadFailure(second);
  if (secondFailure !== null) {
    logServer(corr, "reserve_sweep leg main-to-trade answered a failure (partial sweep):", secondFailure.message);
    const where = "the KuCoin MAIN wallet unless that transfer reached the trade wallet";
    // X2: the failed leg's payload is the UNKNOWN class; the sweep stays partial.
    await audit("unknown", { legs, sentLegs, partial: true, where });
    return toolError(
      id,
      `partial: reserve_sweep — leg futures-to-main moved ${plan.sweepAmount} ${currency} into the KuCoin MAIN wallet, ` +
        `and leg main-to-trade did not complete: ${secondFailure.message}. Its outcome is unknown — ` +
        `the transfer may or may not have reached the trade wallet. The funds are in ${where}. ` +
        `The sweep is NOT complete and was not retried: check the main and trade balances before acting.`,
      { legs, sentLegs },
    );
  }
  // Both legs answered clean: THIS is the only place the sweep is a sweep.
  await audit("executed", { legs, sentLegs, completed: true });
  // The `sweeps` row records a COMPLETED sweep; both legs clean is what earns it.
  try {
    await admin.from("sweeps").insert({
      user_id: userId,
      venue: target.exchange,
      asset: currency,
      amount: plan.sweepAmount,
      from_loc: "futures",
      to_loc: "trade",
      trigger: "manual",
      tx_refs: { legs },
    });
  } catch { /* audit is best-effort; execution already recorded */ }
  return toolOk(id, { dryRun: false, ...base, ...plan, legs });
}
