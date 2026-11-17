/**
 * The CLI's one strict decimal — every flag that becomes an amount, size,
 * price or risk figure.
 *
 * `Number()` and `parseFloat()` are not parsers for money:
 *   `Number("0x10")` → 16, `Number("0b11")` → 3, `Number("")` → 0,
 *   `parseFloat("5abc")` → 5, `parseFloat("1,5")` → 1,
 *   `Number("1e400")` → Infinity.
 * Each of those is a valid ticket by the time it reaches the venue, so the
 * server can no longer catch the typo. This module mirrors the server's
 * `edge-functions/mcp-server/strict-decimal.ts`: a decimal or exponent
 * literal after trimming, and nothing else.
 *
 * `null` means "not a strict decimal"; callers turn that into NaN (which
 * `needNum` / the ticket validators reject loudly, exit 2) — never into a
 * silent default.
 */

/** A decimal or exponent literal — `Number()` alone would accept "0x10". */
export const STRICT_DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** The parsed value, or `null` when `text` is not a strict finite decimal. */
export function strictDecimal(text: string): number | null {
  const trimmed = text.trim();
  if (!STRICT_DECIMAL.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

/** The numeric form: `null` becomes NaN so a downstream `needNum` rejects it. */
export function strictDecimalOrNaN(text: string): number {
  const n = strictDecimal(text);
  return n === null ? NaN : n;
}
