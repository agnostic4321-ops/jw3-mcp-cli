// mcp-server/write-outcome.ts — ONE vocabulary for what a WRITE tool's answer
// means (B4e-F4/F5, VKS15-F5, S4a-2/3/5).
//
// A 2xx is not a fill. cex-proxy answers three different things with HTTP 200:
//
//   * a real answer — `{ok:true, orderId, …}` or a venue body with no error;
//   * its outer-catch envelope — `{error, code:"upstream", fallback:true}`
//     (`cex-proxy/index.ts` outer catch): the venue call failed, and for a
//     WRITE that means the order may or may not have reached the venue;
//   * a Bitget hedge close report — `{ok:false, reason:"close_shortfall", …}`
//     (`positions-close.ts`): the venue ACCEPTED an order and the leg is still
//     open. Neither a fill nor a refusal.
//
// Before this module every write read only `.error`, so a 200 error body and a
// close_shortfall both fell through to `toolOk`, and a thrown 499 read as a
// generic "dependency failed" (or an uncaught 500).
//
// The rule here:
//   * a payload carrying a non-empty `error`, `ok:false` or `fallback:true` is
//     a FAILURE (`answerWrite` answers isError, never toolOk);
//   * a thrown transport/upstream failure (499, 5xx, rejected fetch) is an
//     UNKNOWN OUTCOME — the caller is sent to orders + positions, never told
//     the order failed or that nothing filled;
//   * a definite refusal (400/403/409/…) keeps its own status and message.
//
// Pure predicates + two answer builders; the builders are the only place a
// write's `isError` decision is made, so a new write tool has one call to make.
import { rpcOk, toolError, toolOk, toolText } from "./tools.ts";

export type PayloadFailure = {
  /** `reason` / `code` / `error_code` when the payload carries one. */
  code: string | null;
  /** Human-readable reason, already prefixed with the code when there is one. */
  message: string;
};

/** A non-empty string, trimmed — `""`, `null` and non-strings are nothing. */
function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** Bound a quoted venue string so one answer cannot blow the tool budget. */
export function bounded(value: string, max = 600): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/**
 * The failure marker in a write payload, or null when it carries none.
 *
 * Non-empty `error` (string, or an object with a non-empty `message`),
 * `ok:false` and `fallback:true` are failures (X1 / VKS5-F1: a 2xx whose
 * ONLY marker is `fallback:true` is cex-proxy's soft-fail envelope, and the
 * shared server rule — `_shared/cex-write-outcome.ts`, B4f — classes it as a
 * failure; the MCP must not read it as a fill). An EMPTY or null `error` is
 * not (a venue that echoes `error:""` succeeded), and a payload that is not
 * an object is not claimed either way — the caller keeps whatever the tool
 * would have said.
 */
export function payloadFailure(payload: unknown): PayloadFailure | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const code = nonEmptyString(p.reason) ?? nonEmptyString(p.code) ?? nonEmptyString(p.error_code);
  const nested = p.error !== null && typeof p.error === "object" ? (p.error as Record<string, unknown>) : null;
  const error = nonEmptyString(p.error) ?? (nested ? nonEmptyString(nested.message) : null);
  const withCode = (detail: string) => (code ? `${code}: ${detail}` : detail);
  if (error !== null) return { code, message: withCode(bounded(error)) };
  if (p.ok === false) {
    const detail = nonEmptyString(p.message) ?? code ?? "the server answered ok:false without a reason";
    return { code, message: withCode(bounded(detail)) };
  }
  if (p.fallback === true) {
    const detail = nonEmptyString(p.message) ?? code ?? "the server answered fallback:true without a reason";
    return { code, message: withCode(bounded(detail)) };
  }
  return null;
}

/**
 * The audit-log status a write payload earns: `executed` only with no failure
 * marker. A payload failure is the table's UNKNOWN class (X2 / VKS5-F2: a 2xx
 * error envelope, `fallback:true` or `ok:false` cannot prove the venue did
 * nothing), so it is audited `unknown` — never `executed`, never `failed`.
 */
export function writeLogStatus(payload: unknown): "executed" | "unknown" {
  return payloadFailure(payload) === null ? "executed" : "unknown";
}

/**
 * The one place a write's MCP result is decided. A failure payload becomes an
 * isError result that still carries the payload (the venue's own words), and
 * it answers with the table's UNKNOWN wording: the write may or may not have
 * reached the venue, so the caller is sent to orders + positions before
 * retrying — never told it "failed" or that nothing filled.
 */
export function answerWrite(id: unknown, tool: string, payload: unknown): Response {
  const failure = payloadFailure(payload);
  if (failure === null) return toolOk(id, payload);
  return toolError(
    id,
    `outcome unknown: ${tool} — ${failure.message}. ` +
      `The write may or may not have reached the venue: check open orders and positions before retrying. ` +
      `Nothing was retried here.`,
    payload,
  );
}

export type WriteThrow =
  | { kind: "unknown"; status: number | null; detail: string }
  | { kind: "refused"; status: number; detail: string };

/**
 * Classify a throw from `callEdge` for a WRITE.
 *
 * `callEdge` throws `"<slug> <status>: <body>"` for a non-2xx and lets a
 * transport rejection through as-is. 499 (cex-proxy's clamp for an upstream
 * failure) and every 5xx are UNKNOWN: the venue may have accepted the order
 * before the response was lost. A 4xx is a decision — 400/403/409 happen
 * before any venue write, and an auth/credential rejection is the venue saying
 * no — so it keeps its own message.
 */
export function classifyWriteThrow(error: unknown): WriteThrow {
  const message = error instanceof Error ? error.message : String(error);
  const m = message.match(/^[\w.-]+ (\d{3}): ([\s\S]*)$/);
  if (!m) return { kind: "unknown", status: null, detail: bounded(message, 300) };
  const status = Number(m[1]);
  const detail = bounded(m[2] ?? "", 300);
  if (status === 499 || status >= 500) return { kind: "unknown", status, detail };
  return { kind: "refused", status, detail };
}

/**
 * The MCP result for a write whose transport threw.
 *
 * UNKNOWN must never tell the caller the order failed or that nothing filled:
 * a lost response is not a lost order. REFUSED keeps the refusal verbatim.
 */
export function answerWriteThrow(id: unknown, tool: string, error: unknown, corr: string): Response {
  const verdict = classifyWriteThrow(error);
  if (verdict.kind === "unknown") {
    const where = verdict.status === null ? "the request did not complete" : `cex-proxy ${verdict.status}`;
    return toolError(
      id,
      `outcome unknown: ${tool} — ${where}: ${verdict.detail}. ` +
        `The write may or may not have reached the venue: check open orders and positions before retrying. ` +
        `Nothing was retried here.`,
    );
  }
  return toolError(id, `refused: ${tool} — cex-proxy ${verdict.status}: ${verdict.detail} (ref ${corr})`);
}

/* ── X7 (W0A9-K F1) — a close that lost its protection says so ───────────── */

/** The protection states that do NOT warn: the close kept its protection. */
const CLEAN_PROTECTION_STATES = new Set(["not_needed", "intact", "rearmed"]);

/** The `protection` object of a close payload, when it carries one. */
function protectionOf(payload: unknown): Record<string, unknown> | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const prot = (payload as Record<string, unknown>).protection;
  return prot !== null && typeof prot === "object" && !Array.isArray(prot)
    ? prot as Record<string, unknown>
    : null;
}

/** TRUE when the payload carries `unverifiedFill: true`. */
function unverifiedFill(payload: unknown): boolean {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload) &&
    (payload as Record<string, unknown>).unverifiedFill === true;
}

/**
 * The protection state a close payload reports, or null when it reports none.
 * `unverifiedFill:true` with no state reads as `unverified` — the flag is the
 * shipped client's own warning signal, so it must not be state-less here.
 */
export function closeProtectionState(payload: unknown): string | null {
  const prot = protectionOf(payload);
  const state = prot ? nonEmptyString(prot.state) : null;
  if (state !== null) return state;
  return unverifiedFill(payload) ? "unverified" : null;
}

/**
 * The WARNING a close payload earns, or null when there is nothing to warn
 * about (X7 / W0A9-K F1).
 *
 * A close that executed but lost its protection — `unverifiedFill:true`, or a
 * `protection.state` outside {not_needed, intact, rearmed} — is NOT an error
 * (the close DID happen), but it must not read as a plain success either. The
 * payload's own `protection.message` leads the answer.
 */
export function closeProtectionWarning(payload: unknown): string | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const prot = protectionOf(payload);
  const state = closeProtectionState(payload);
  const warns = unverifiedFill(payload) || (state !== null && !CLEAN_PROTECTION_STATES.has(state));
  if (!warns) return null;
  const message = prot ? nonEmptyString(prot.message) : null;
  return message ?? `the close executed but its protection was not proven${state ? ` (protection ${state})` : ""}`;
}

/**
 * The MCP result for a `close_position` write.
 *
 * A failure payload answers the table's unknown wording (answerWrite); a
 * SUCCESS whose protection was lost stays a success result but LEADS with the
 * protection warning, so the caller cannot read "closed" without reading that
 * the stop/target was not proven (X7).
 */
export function answerCloseWrite(id: unknown, tool: string, payload: unknown): Response {
  const failure = payloadFailure(payload);
  if (failure !== null) return answerWrite(id, tool, payload);
  const warning = closeProtectionWarning(payload);
  if (warning === null) return toolOk(id, payload);
  return rpcOk(id, { content: [{ type: "text", text: `warning: ${warning} ${toolText(payload)}` }] });
}
