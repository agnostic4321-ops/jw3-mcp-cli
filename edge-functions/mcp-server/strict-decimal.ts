/**
 * The one strict decimal — every amount, size and price the mcp-server parses.
 *
 * `Number()` and `parseFloat()` are not parsers for money:
 *   `parseFloat("5abc")` → 5, `parseFloat("1,5")` → 1, `Number("0x10")` → 16,
 *   `Number("")` → 0, `Number("1e400")` → Infinity, `Number("Infinity")` → ∞.
 * Each of those is a valid ORDER VALUE by the time it reaches a venue, so the
 * venue's own validator cannot catch the typo. A silent 5x under-close or a
 * stop armed at a hexadecimal 16 is worse than a refusal.
 *
 * Accepts exactly two shapes:
 *   - a finite JS number (already typed as a number by a JSON caller), or
 *   - a string that is a decimal or exponent literal after trimming.
 * Everything else is refused with the offending value echoed back, bounded,
 * so a caller sees what it sent and never `[object Object]`.
 *
 * Sign and zero are the CALLER's rules, not the parser's: `close_position`
 * needs > 0, a proposed limit price needs > 0, and a PnL leg may be negative.
 * `allowZero` / `allowNegative` say which, so no site inherits a rule it did
 * not ask for.
 *
 * `close-size.ts` (the `close_position` `size`) is the historical home of this
 * parse; it now delegates here, keeping its own refusal wording. The
 * `jw3_ai` `_shared/close-size.ts` remains the canonical mirror for the
 * cex-proxy side — this module is the MCP surface's copy of the same rule.
 */

/** A decimal or exponent literal — `Number()` alone would accept "0x10". */
export const STRICT_DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export type DecimalRules = {
  /** Accept zero (default: refuse it — an order value of 0 is a typo). */
  allowZero?: boolean;
  /** Accept a negative value (default: refuse). Implies nothing about zero. */
  allowNegative?: boolean;
};

export type DecimalRefusal =
  | { ok: true; value: number }
  | { ok: false; echo: string; reason: "not-a-decimal" | "not-finite" | "zero" | "negative" };

/** How a bad value is echoed — bounded, never `[object Object]`. */
export function describeRaw(raw: unknown): string {
  if (typeof raw === "number") return String(raw);
  if (typeof raw === "string") return JSON.stringify(raw.length > 40 ? `${raw.slice(0, 40)}…` : raw);
  if (raw === null) return "null";
  const t = typeof raw;
  if (t === "object") return Array.isArray(raw) ? "array" : "object";
  if (t === "boolean") return `${raw} (boolean)`;
  return String(raw);
}

/**
 * Parse `raw` as a strict decimal under the caller's sign/zero rules.
 *
 * A numeric STRING is trimmed first (a JSON caller may pad it); a number is
 * taken as-is. `" 5 "` → 5, `""` / `"   "` → refused (a blank is not a zero).
 */
export function parseStrictDecimal(raw: unknown, rules: DecimalRules = {}): DecimalRefusal {
  const echo = describeRaw(raw);
  if (typeof raw !== "number" && typeof raw !== "string") {
    return { ok: false, echo, reason: "not-a-decimal" };
  }
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else {
    const text = raw.trim();
    // A numeric string is trimmed; `Number()` alone is NOT enough, it accepts
    // "0x10", "0b11", "0o17" and "".
    if (!STRICT_DECIMAL.test(text)) return { ok: false, echo, reason: "not-a-decimal" };
    value = Number(text);
  }
  if (!Number.isFinite(value)) return { ok: false, echo, reason: "not-finite" };
  if (value < 0 && rules.allowNegative !== true) return { ok: false, echo, reason: "negative" };
  if (value === 0 && rules.allowZero !== true) return { ok: false, echo, reason: "zero" };
  return { ok: true, value };
}

/** The string-only form: `null` when `text` is not a strict decimal. */
export function strictDecimalText(text: string): number | null {
  const out = parseStrictDecimal(text, { allowZero: true, allowNegative: true });
  return out.ok ? out.value : null;
}
