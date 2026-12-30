// mcp-server/execute.ts — the execute_trade tool handler (moved out of index.ts).
//
// Live CEX order via stored exchange keys (real money): same resolution as
// chat YOLO (model speaks {exchange, pair, amount}; cex-proxy needs
// {connectionId, symbol, quantity, type}), fee-aware sizing from risk_usd,
// and a full diary trail. Behavior identical to the inline block.
import { resolveOrderTarget, toProxyOrder } from "../_shared/order-resolve.ts";
import type { ConnectionAdmin } from "../_shared/order-resolve.ts";
import { atr, checkMinMove, estimateRoundTrip, sizeFromRisk, stopFromAtr } from "../_shared/trade-economics.ts";
// The ONE limit-vs-mark rule: the app's autonomous path enforces it at
// agent-chat/execute.ts, and the harness inherits the same module rather than
// forking a second threshold (C5-05, audit F3).
import { limitTooFarFromMark, orderNotional, MAX_AUTONOMOUS_LIMIT_DEVIATION } from "../_shared/order-pricing.ts";
import {
  logServer,
  newCorrelationId,
  normalizeIdempotencyKey,
  validateActor,
  validateAgentId,
  validateClientOid,
  validateLeverage,
  validateMarginMode,
  validateOrderType,
  validatePairSymbol,
  validateTradeSide,
  validateVenueSlug,
  toolError,
  toolOk,
  type ToolCtx,
} from "./tools.ts";
import { claimExecuteIdempotency, isDedupedFill } from "../_shared/execute-guard.ts";
import { resolveEffectivePolicy, type TokenPolicyOverlay } from "../_shared/risk-gate.ts";
// B4e-F5 / S4a-5: one vocabulary for what a write's answer means.
import { answerWrite, answerWriteThrow, classifyWriteThrow, payloadFailure, writeLogStatus } from "./write-outcome.ts";
import { recordExecutionTrail } from "./proposal-store.ts";
import { parseStrictDecimal } from "./strict-decimal.ts";
import { canonicalBaseAssets, listMatchedBase } from "../_shared/symbol-match.ts";

/** Idempotency window: replays within 10 minutes of the first attempt. */
export const IDEMPOTENCY_WINDOW_MS = 10 * 60_000;

export type ValidatedExecuteFields = {
  side: string;
  pair: string;
  exchange: string | null;
  actor: "machine" | "owner" | null;
  leverage: number | null;
  marginMode: string | null;
  clientOid: string | null;
  orderType: string | null;
  idempotencyKey: string | null;
  agentId: string | null;
};

/**
 * Validate every declared execute_trade field up front. Unknown enum
 * values are REJECTED here: toProxyOrder silently drops values it does
 * not recognize, so without this an invalid actor or marginMode would
 * vanish instead of failing loudly.
 */
export function validateExecuteTradeFields(
  args: Record<string, unknown>,
): { ok: true; fields: ValidatedExecuteFields } | { ok: false; error: string } {
  const side = validateTradeSide(args.side);
  if (!side.ok) return { ok: false, error: side.error };
  const pair = validatePairSymbol(args.pair);
  if (!pair.ok) return { ok: false, error: pair.error };
  let exchange: string | null = null;
  if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
    const v = validateVenueSlug(args.exchange);
    if (!v.ok) return { ok: false, error: v.error };
    exchange = v.venue;
  }
  const actor = validateActor(args.actor);
  if (!actor.ok) return { ok: false, error: actor.error };
  const leverage = validateLeverage(args.leverage);
  if (!leverage.ok) return { ok: false, error: leverage.error };
  const marginMode = validateMarginMode(args.marginMode);
  if (!marginMode.ok) return { ok: false, error: marginMode.error };
  const clientOid = validateClientOid(args.clientOid);
  if (!clientOid.ok) return { ok: false, error: clientOid.error };
  const orderType = validateOrderType(args.type);
  if (!orderType.ok) return { ok: false, error: orderType.error };
  let idempotencyKey: string | null = null;
  if (args.idempotency_key !== undefined && args.idempotency_key !== null && String(args.idempotency_key).trim() !== "") {
    const norm = normalizeIdempotencyKey(args.idempotency_key);
    if (!norm) return { ok: false, error: "idempotency_key must be 1..160 chars of [A-Za-z0-9_:.=-]" };
    idempotencyKey = norm;
  }
  // C5-06: the session's agent id rides the order so cex-proxy can apply the
  // agent's own caps. Shape-checked here; ownership is the proxy's call.
  const agent = validateAgentId(args.agentId);
  if (!agent.ok) return { ok: false, error: agent.error };
  return {
    ok: true,
    fields: {
      side: side.side, pair: pair.value, exchange,
      actor: actor.actor, leverage: leverage.leverage,
      marginMode: marginMode.marginMode, clientOid: clientOid.clientOid,
      orderType: orderType.type, idempotencyKey, agentId: agent.agentId,
    },
  };
}

type PriorOutcome =
  | { status: string; result: unknown }
  | null
  | "unreadable";

/**
 * Look up a (user, idempotency_key) pair in the execute log. The log
 * insert below stores the key at params top level so this lookup
 * (params->>idempotency_key) actually matches. FAIL-CLOSED: an
 * unreadable read returns "unreadable" so callers refuse rather than
 * risk a double-fill. Never throws.
 */
export async function findPriorExecuteOutcome(
  admin: ToolCtx["admin"],
  userId: string,
  key: string,
): Promise<PriorOutcome> {
  try {
    const since = new Date(Date.now() - IDEMPOTENCY_WINDOW_MS).toISOString();
    const res = await (admin.from("agent_action_log")
      .select("status,result,created_at")
      .eq("user_id", userId)
      .gte("created_at", since)
      .filter("params->>idempotency_key", "eq", key)
      .order("created_at", { ascending: false })
      .limit(1) as unknown as Promise<{
        data: Array<{ status?: unknown; result?: unknown }> | null;
        error: { message?: string } | null;
      }>);
    if (res.error) return "unreadable";
    const row = (res.data ?? [])[0];
    if (!row) return null;
    return { status: String(row.status ?? ""), result: row.result ?? null };
  } catch {
    return "unreadable";
  }
}

export async function handleExecuteTrade(
  ctx: ToolCtx, id: unknown, args: Record<string, unknown>,
): Promise<Response> {
  const corr = newCorrelationId();
  const { admin, userId, supaUrl, authHeader, viaPat, patPolicy, callEdge, hop } = ctx;
  // writeGate lives in index.ts (shared by all write tools) — the caller
  // re-checks trade:execute + YOLO eligibility before delegating here.
  // Every declared field is validated AND forwarded here (or rejected):
  // toProxyOrder drops what it does not recognize, so validation is the
  // only place an unknown actor, marginMode, or key can fail loudly.
  const fv = validateExecuteTradeFields(args);
  if (!fv.ok) return toolError(id, `validation: execute_trade ${fv.error}`);
  const { side: validSide, pair: validPair, exchange: validExchange } = fv.fields;
  const { actor, leverage, marginMode, clientOid } = fv.fields;
  const { orderType: explicitType, idempotencyKey, agentId } = fv.fields;
  // PAT policy binding: pinned agentId cannot be overridden by caller.
  if (patPolicy?.agentId && agentId && agentId !== patPolicy.agentId) {
    return toolError(id, "blocked: this PAT is pinned to a specific agent and cannot execute on a different agentId");
  }
  const effectiveAgentId = patPolicy?.agentId ?? agentId;
  // Per-INTENT dedupe: a retry under the same key replays the recorded
  // fill instead of dispatching again. Unknown prior outcomes fail
  // closed so a retry can never double-fill after an ambiguous attempt.
  const replayPrior = (prior: PriorOutcome, key: string): Response | null => {
    if (prior === "unreadable") {
      logServer(corr, "idempotency lookup unreadable; failing closed");
      return toolError(id, `blocked: execute_trade idempotency unavailable (ref ${corr})`);
    }
    if (prior && prior.status === "executed") {
      const prev = (prior.result && typeof prior.result === "object" ? prior.result as Record<string, unknown> : { result: prior.result });
      return toolOk(id, { ...prev, deduped: true, idempotency_key: key });
    }
    if (prior && prior.status === "unknown") {
      logServer(corr, `idempotency key ${key} has an ambiguous prior attempt; failing closed`);
      return toolError(id, `blocked: execute_trade already attempted under this idempotency key (ref ${corr})`);
    }
    return null;
  };
  if (idempotencyKey) {
    const priorReplay = replayPrior(await findPriorExecuteOutcome(admin, userId, idempotencyKey), idempotencyKey);
    if (priorReplay) return priorReplay;
    // C5-07: the lookup above is read-then-act — two isolates that both read a
    // miss would both dispatch. The UNIQUE-table first-claim is the arbiter
    // the app path already uses (claimExecuteIdempotency); a rival claim is a
    // HINT, not a verdict: replay its recorded fill, fail closed on its
    // ambiguous one, and otherwise fall through — it may still be in-flight
    // or blocked before the venue, and the venue-level claim arbitrates the
    // dispatch itself. Never throws (fail-open on store trouble, where the
    // lookup above already fails closed).
    const claim = await claimExecuteIdempotency(admin, idempotencyKey, "mcp-server");
    if (claim.deduped) {
      const racedReplay = replayPrior(await findPriorExecuteOutcome(admin, userId, idempotencyKey), idempotencyKey);
      if (racedReplay) return racedReplay;
    }
  }
  // Same resolution as chat YOLO: model speaks {exchange, pair,
  // amount}; cex-proxy needs {connectionId, symbol, quantity, type}.
  const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, {
    exchange: validExchange ?? args.exchange,
    connectionId: args.connectionId,
  });
  if (!target.ok) return toolError(id, `not_found: order target failed: ${target.error}`);
  const pairStr = validPair;
  if (patPolicy?.venueAllowlist && patPolicy.venueAllowlist.length > 0) {
    const allowedVenues = patPolicy.venueAllowlist.map((v) => v.toLowerCase());
    if (!allowedVenues.includes(target.exchange.toLowerCase())) {
      return toolError(id, `blocked: execute_trade blocked: PAT venue allowlist does not permit ${target.exchange}`);
    }
  }
  if (patPolicy?.symbolAllowlist && patPolicy.symbolAllowlist.length > 0) {
    const bases = canonicalBaseAssets(pairStr);
    const matched = listMatchedBase(patPolicy.symbolAllowlist, bases);
    if (!matched) {
      return toolError(id, `blocked: execute_trade blocked: PAT symbol allowlist does not permit ${pairStr}`);
    }
  }
  const marketKind = typeof args.market === "string" && args.market === "futures" ? "futures" : "spot";
  const stopArg = typeof args.stop === "number" && args.stop > 0 ? args.stop : null;
  const riskArg = typeof args.risk_usd === "number" && args.risk_usd > 0 ? args.risk_usd : null;
  if (typeof args.stop === "number" && !(args.stop > 0)) {
    return toolError(id, "validation: execute_trade stop must be > 0 when provided");
  }
  const tpArg = typeof args.tp === "number" ? args.tp
    : typeof args.tpPrice === "number" ? args.tpPrice : null;
  if (args.tp != null && !(tpArg != null && tpArg > 0)) {
    return toolError(id, "validation: execute_trade tp must be > 0 when provided");
  }
  if (args.tpPrice != null && !(tpArg != null && tpArg > 0)) {
    return toolError(id, "validation: execute_trade tp must be > 0 when provided");
  }
  if (args.risk_usd != null && !(riskArg != null)) {
    return toolError(id, "validation: execute_trade risk_usd must be > 0 when provided");
  }
  let amount = typeof args.amount === "string" ? args.amount : "";
  // Fee-aware sizing: risk_usd sizes the order from the stop distance
  // instead of trusting a hand-picked amount. Needs a reference price
  // (limit price or live ticker) and a stop (explicit, else ATR from
  // venue klines with the fee floor on top). Fail-closed: every
  // unverifiable leg refuses with the cause named — never a guess.
  let sizing: Record<string, unknown> | null = null;
  let entryPx: number | null = null;
  let markPx: number | null = null;
  const priceParsed = args.price === undefined || args.price === null ? null : parseStrictDecimal(args.price, {});
  if (priceParsed !== null && !priceParsed.ok) {
    // STRICT and NOT optional-when-blank: a price that is present but is not
    // a decimal (blank, "5abc", "1,5", "0x10", ±Infinity) is refused. Omit
    // the field for a market order — a blank must never read as "omitted",
    // and `Number("0x10")` must never arm a limit at 16.
    return toolError(id, `validation: execute_trade price must be a positive decimal when provided (got ${priceParsed.echo})`);
  }
  const priceArg = priceParsed !== null && priceParsed.ok ? priceParsed.value : NaN;
  if (Number.isFinite(priceArg) && priceArg > 0) entryPx = priceArg;
  // Live mark via cex-proxy — the reference for the ATR stop, the limit-vs-mark
  // guard and the notional estimate. Null when unreadable (never a guess).
  const readMark = async (): Promise<number | null> => {
    try {
      const tk = await callEdge(supaUrl, authHeader, "cex-proxy", {
        action: "ticker", exchange: target.exchange, symbol: pairStr,
        category: marketKind === "futures" ? "linear" : "spot",
      }, 20000, hop) as { price?: unknown };
      const live = Number((tk as { price?: unknown })?.price);
      return Number.isFinite(live) && live > 0 ? live : null;
    } catch {
      return null;
    }
  };
  if (riskArg != null || stopArg != null) {
    // Reference price for economics math (limit price preferred).
    if (entryPx == null) {
      const live = await readMark();
      if (live != null) {
        entryPx = live;
        markPx = live;
      }
    }
    if (entryPx == null) {
      return toolError(id, "upstream: execute_trade cannot price fee economics — live ticker unreadable and no limit price given");
    }
  }
  let gateStop: number | null = stopArg;
  if (riskArg != null && gateStop == null) {
    // No explicit stop: derive one from recent volatility (1h ATR ×
    // 1.5, fee floor on top) via the venue klines cex-proxy serves.
    const px = entryPx;
    if (px == null) {
      return toolError(id, "upstream: execute_trade cannot price fee economics — live ticker unreadable and no limit price given");
    }
    try {
      const kl = await callEdge(supaUrl, authHeader, "cex-proxy", {
        action: "ohlcv", exchange: target.exchange, symbol: pairStr,
        interval: "1h", limit: 30, category: marketKind === "futures" ? "linear" : "spot",
      }, 25000, hop) as { candles?: Array<{ high?: unknown; low?: unknown; close?: unknown }> };
      const rows = ((kl as { candles?: unknown })?.candles ?? []) as Array<Record<string, unknown>>;
      const feeProbe = estimateRoundTrip({
        venue: target.exchange, market: marketKind, notionalUsd: px, price: px,
      });
      const a = atr(rows.map((c) => ({
        h: Number(c.high), l: Number(c.low), c: Number(c.close),
      })));
      const s = a != null && feeProbe
        ? stopFromAtr({
          entryPrice: px, side: validSide === "sell" ? "sell" : "buy",
          atrValue: a, feeRateRoundTrip: feeProbe.roundTripRate,
        })
        : null;
      if (s) {
        gateStop = s.stopPrice;
        sizing = { atrStop: true, atrValue: a, stopPrice: s.stopPrice, feeFloored: s.floored };
      }
    } catch { /* fall through to fail-closed below */ }
    if (gateStop == null) {
      return toolError(id, "upstream: execute_trade risk_usd needs a stop — pass stop explicitly (venue klines for an ATR stop were unreadable)");
    }
  }
  if (riskArg != null) {
    // Existing effective cap (min(global, agent, token)) + lot discipline bound the risk-sized quantity.
    let maxNotional: number | null = null;
    try {
      const tokenOverlay: TokenPolicyOverlay | null = patPolicy
        ? {
          agentId: patPolicy.agentId,
          executionMode: patPolicy.executionMode === "inherit" ? null : patPolicy.executionMode,
          venueAllowlist: patPolicy.venueAllowlist,
          symbolAllowlist: patPolicy.symbolAllowlist,
          maxOrderNotionalUsd: patPolicy.maxOrderNotionalUsd,
        }
        : null;
      const effective = await resolveEffectivePolicy(
        admin as unknown as Parameters<typeof resolveEffectivePolicy>[0],
        userId,
        effectiveAgentId ?? undefined,
        tokenOverlay,
      );
      const cap = effective.ok ? Number(effective.policy.effective_caps.max_position_usd) : NaN;
      if (Number.isFinite(cap) && cap > 0) maxNotional = cap;
    } catch { /* uncapped — sizeFromRisk handles null */ }
    let lot: { qtyStep: number; minQty: number } | null = null;
    try {
      const sf = await callEdge(supaUrl, authHeader, "cex-proxy", {
        action: "symbolFilters", exchange: target.exchange,
        category: marketKind === "futures" ? "linear" : "spot",
      }, 20000, hop) as { filters?: Array<{ symbol?: unknown; qtyStep?: unknown; minQty?: unknown }> };
      const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
      const want = norm(pairStr);
      const hit = (((sf as { filters?: unknown })?.filters ?? []) as Array<Record<string, unknown>>)
        .find((f) => { const n = norm(String(f.symbol ?? "")); return n === want || (marketKind === "futures" && n === `${want}M`); });
      const step = Number(hit?.qtyStep), min = Number(hit?.minQty);
      if (Number.isFinite(step) && step > 0) {
        lot = { qtyStep: step, minQty: Number.isFinite(min) && min > 0 ? min : 0 };
      }
    } catch { /* unknown lot — no snapping, venue enforces */ }
    const sized = sizeFromRisk({
      riskUsd: riskArg, entryPrice: entryPx as number, stopPrice: gateStop as number,
      ...(maxNotional != null ? { maxNotionalUsd: maxNotional } : {}),
      ...(lot ? { lot } : {}),
    });
    if (!sized.ok) return toolError(id, `validation: execute_trade sizing refused: ${sized.message}`);
    amount = String(sized.quantityBase);
    sizing = {
      ...(sizing ?? {}), riskUsd: riskArg, quantityBase: sized.quantityBase,
      notionalUsd: sized.notionalUsd, stopDistPct: sized.stopDistPct,
      capped: sized.capped, ...(sized.note ? { note: sized.note } : {}),
    };
  }
  // STRICT: a size is a decimal. `parseFloat` reads "5abc" as 5 and "1,5" as
  // 1 — a silent 5x under-order (or worse, a whole-leg close) the venue can
  // no longer catch, because it receives a valid number.
  const amountParsed = parseStrictDecimal(amount, {});
  if (!amount || !amountParsed.ok) {
    return toolError(id, "validation: execute_trade needs amount > 0 in base units (or risk_usd to size from risk)");
  }
  const amountNum = amountParsed.value;
  // C5-05: an autonomous limit priced far from the mark is a cap bypass in
  // waiting — the venue fills at the book, not at the limit (security audit
  // F3). Same rule, same module and same wording as the app's autonomous
  // path (agent-chat/execute.ts). A null mark is not "too far": the venue's
  // own price checks still run, and refusing every limit on a ticker blip
  // would block legitimate entries.
  if (explicitType === "limit") {
    if (markPx == null) markPx = await readMark();
    if (limitTooFarFromMark(priceArg > 0 ? priceArg : null, markPx)) {
      const pct = Math.round(MAX_AUTONOMOUS_LIMIT_DEVIATION * 100);
      return toolError(id, `validation: execute_trade limit price is more than ${pct}% from the live mark — autonomous execution refuses it`);
    }
  }
  // Risk-priced notional: the WORSE of the limit and the live mark, so a
  // marketable limit cannot under-state exposure (the same orderNotional the
  // app sizes caps with). Null price → null estimate, never a guess.
  const qtyNum = amountNum;
  const notionalUsd = orderNotional(qtyNum, priceArg > 0 ? priceArg : null, markPx);
  if (patPolicy?.maxOrderNotionalUsd != null && notionalUsd != null && notionalUsd > patPolicy.maxOrderNotionalUsd) {
    return toolError(id, `blocked: execute_trade blocked: order notional $${notionalUsd.toFixed(2)} exceeds PAT per-order cap $${patPolicy.maxOrderNotionalUsd}`);
  }
  // TP side check (fail-closed when the entry price is known): a TP on the
  // wrong side of the entry would trigger instantly as a market st-order.
  // When entryPx is unknown here, cex-proxy re-checks against its own
  // pricing before anything is placed.
  if (tpArg != null && entryPx != null) {
    const isBuy = validSide !== "sell";
    if ((isBuy && !(tpArg > entryPx)) || (!isBuy && !(tpArg < entryPx))) {
      return toolError(id, `validation: execute_trade tp ${tpArg} sits on the wrong side of the entry ${entryPx} for a ${isBuy ? "buy" : "sell"} — arm it on the profit side instead`);
    }
  }
  if (Array.isArray(args.tpLegs) && entryPx != null) {
    const isBuy = validSide !== "sell";
    for (const rawLeg of args.tpLegs) {
      const lpx = Number((rawLeg as { price?: unknown } | null)?.price);
      if (Number.isFinite(lpx) && lpx > 0) {
        if ((isBuy && !(lpx > entryPx)) || (!isBuy && !(lpx < entryPx))) {
          return toolError(id, `validation: execute_trade tpLeg ${lpx} sits on the wrong side of the entry ${entryPx} for a ${isBuy ? "buy" : "sell"} — arm it on the profit side instead`);
        }
      }
    }
  }
  const shaped = toProxyOrder({
    ...args,
    pair: pairStr,
    side: validSide,
    ...(validExchange ? { exchange: validExchange } : {}),
    amount,
    // Every declared field rides explicitly: actor, leverage, marginMode,
    // clientOid, idempotency_key, and type are validated above and win
    // over the raw spread (which may carry untrimmed case variants).
    ...(actor ? { actor } : {}),
    ...(leverage != null ? { leverage } : {}),
    ...(marginMode ? { marginMode } : {}),
    ...(clientOid ? { clientOid } : {}),
    ...(explicitType ? { type: explicitType } : {}),
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    ...(gateStop != null ? { stop: gateStop } : {}),
    ...(tpArg != null ? { tp: tpArg } : {}),
    ...(Array.isArray(args.tpLegs) ? { tpLegs: args.tpLegs } : {}),
  });
  if (!shaped.ok) return toolError(id, `validation: order shape failed: ${shaped.error}`);
  let out: unknown;
  try {
    out = await callEdge(supaUrl, authHeader, "cex-proxy", {
      ...shaped.body, connectionId: target.connectionId,
      // The agent binding rides the order so the proxy can apply that agent's
      // caps; it verifies ownership itself (403 on a foreign id) — the ONE
      // implementation of that rule (C5-06).
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
    }, 45000, hop);
  } catch (e) {
    logServer(corr, "execute_trade order rejected:", e instanceof Error ? e.message : e);
    // S4a-5: a 499 / transport failure is an UNKNOWN outcome — the order may
    // have reached the venue. A 4xx refusal keeps its own message.
    const verdict = classifyWriteThrow(e);
    try {
      await admin.from("agent_action_log").insert({
        user_id: userId, action_type: "trade_cex",
        status: verdict.kind === "unknown" ? "unknown" : "failed",
        params: {
          mcp_execute: true, ticket: args,
          resolved: { connectionId: target.connectionId, exchange: target.exchange },
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        },
        result: { outcome: verdict.kind, status: verdict.status, error: e instanceof Error ? e.message : String(e) },
        decided_via: "mcp-yolo",
      });
    } catch { /* the honest answer must not depend on the audit row */ }
    return answerWriteThrow(id, "execute_trade", e, corr);
  }
  // B4e-F5: the payload decides. A 200 `{error}` envelope (or an ok:false) is
  // not a fill — the LOG below already says failed, and the MCP result must
  // agree instead of answering toolOk with a failure body.
  const failure = payloadFailure(out);
  // A venue-level deduped stub is NOT a fill (app doctrine, `isDedupedFill`):
  // cex-proxy's UNIQUE claim already dispatched this intent. Logging it as
  // `executed` and trailing it would show a phantom fill in the Diary, so
  // answer `deduped` and write nothing — the winner's own row is the record.
  if (failure === null && isDedupedFill(out)) {
    return toolOk(id, {
      deduped: true,
      idempotency_key: idempotencyKey ?? null,
      result: out,
    });
  }
  // Fee estimate + min-move ride the result: the proxy attaches
  // feeEconomics on placeOrder; recompute locally only when it did
  // not (older deploy) and the reference price is known.
  let feeEconomics: unknown = (out as { feeEconomics?: unknown })?.feeEconomics ?? null;
  if (feeEconomics == null && entryPx != null) {
    const qtyNum = amountNum;
    if (Number.isFinite(qtyNum) && qtyNum > 0) {
      const est = estimateRoundTrip({
        venue: target.exchange, market: marketKind,
        notionalUsd: qtyNum * entryPx, price: entryPx,
      });
      if (est) {
        const mm = gateStop != null
          ? checkMinMove({ entryPrice: entryPx, stopPrice: gateStop, feeRateRoundTrip: est.roundTripRate })
          : null;
        feeEconomics = {
          venue: est.venue, market: est.market, roundTripRate: est.roundTripRate,
          roundTripPct: est.roundTripRate * 100, feeQuote: est.feeQuote, feeBase: est.feeBase,
          minMovePct: est.roundTripRate * 200, minMoveFactor: 2,
          ...(est.fallback ? { feeFallback: true } : {}),
          // A local min-move failure here is reported as FAILED-LOCAL, never
          // "passed": this branch only runs when the proxy attached no
          // feeEconomics, so no proxy gate can be claimed — the note carries
          // the shortfall wording.
          ...(mm ? (mm.ok ? { stopGate: "passed" } : { stopGate: "failed-local", note: mm.message }) : { stopGate: "skipped-no-stop" }),
        };
      }
    }
  }
  // callEdge throws on HTTP non-OK, so reaching here means an answer arrived —
  // but an in-payload error flag / ok:false / fallback:true still means the
  // order is NOT a confirmed fill, so the log and the MCP result both say
  // unknown (X2: the payload-failure class is the table's UNKNOWN class).
  const execStatus = writeLogStatus(out);
  const actionRes = await (admin.from("agent_action_log").insert({
    user_id: userId, action_type: "trade_cex", status: execStatus,
    params: {
      mcp_execute: true, ticket: args,
      resolved: { connectionId: target.connectionId, exchange: target.exchange },
      // Top level on purpose: the idempotency lookup keys on
      // params->>idempotency_key, and a key nested under ticket would
      // never match: the second submit would dispatch again.
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    }, result: out, decided_via: "mcp-yolo",
  }).select("id").single() as unknown as Promise<{ data: { id?: string } | null; error?: { message?: string } | null }>);
  const actionId = actionRes?.data?.id ?? null;
  // Diary trail: ONE linked analysis row so the trade enters the Diary feed
  // and the learning-history block. The setups table is gone (dropped
  // 2026-10-29) — the execution itself is the action row above, and
  // indicators.proposal_action_id joins this analysis back to it. The store
  // never throws: execution is already recorded.
  await recordExecutionTrail(admin, {
    userId,
    asset: pairStr,
    actionId,
    summary: `MCP execute_trade ${validSide ?? ""} ${pairStr} amount ${amount}`,
    indicators: {
      source: viaPat ? "mcp-harness" : "mcp-jwt",
      mcp_execute: true,
      result: JSON.stringify(out).slice(0, 1000),
      jev_verdict: null, invalidation: null,
      kronos_direction: null, kronos_expected_move_pct: null,
      kronos_horizon: null, kronos_captured_at: null,
    },
  });
  // Fee estimate + min-move (+ risk sizing when used) ride the
  // result — the agent sees what the trade costs without a re-read. A failure
  // payload is answered as an MCP error first (B4e-F5): the money-moving
  // caller must never read a 200 error body as a fill.
  if (failure !== null) return answerWrite(id, "execute_trade", out);
  return toolOk(id, {
    ...(typeof out === "object" && out !== null ? out as Record<string, unknown> : { result: out }),
    ...(feeEconomics != null ? { feeEconomics } : {}),
    ...(sizing ? { sizing } : {}),
    notionalEstimate: {
      notionalUsd,
      limitPrice: priceArg > 0 ? priceArg : null,
      livePrice: markPx,
    },
  });
}
