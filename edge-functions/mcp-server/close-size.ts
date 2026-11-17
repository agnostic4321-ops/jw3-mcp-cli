/**
 * The `size` a caller hands the `close_position` tool, normalised.
 *
 * Mirrors `jw3_ai` `supabase/functions/_shared/close-size.ts` (the validator
 * the cex-proxy `closePosition` action runs): the same two forms, the same
 * strict decimal, the same refusals. It is duplicated here on purpose —
 * `_shared` is materialized from the jw3_ai checkout at deploy time
 * (`scripts/sync-edge-shared.sh`) and the shared module is not on the base
 * this repo's CI checks against, so importing it would pin the harness to a
 * commit it cannot resolve.
 *
 * The forms:
 *  - `size` present: close that much of the named leg, in the unit
 *    `getPositions` publishes for the venue;
 *  - `size` omitted (`undefined` / `null`): the documented full-close form.
 *
 * The server must not convert units: the positions tool publishes the venue
 * unit unconverted (contracts on OKX swaps, the contract's own size on
 * Kraken, base units elsewhere) and every caller — CLI, app, harness — hands
 * that number straight back. A base→contracts division here would break every
 * correct caller. Only the label was wrong; the round trip is exact.
 *
 * The parse is strict because `parseFloat` is not: it reads `"1,5"` as 1 and
 * `"5abc"` as 5, and the venue-side validator can no longer catch the
 * mistake, because by then it is already a valid number. A silent 5x
 * under-close is worse than a refusal.
 */

/** The caller's close size, normalised. */
export type CloseSizeAsk =
  /** `size` was omitted: the documented full-close form. */
  | { omitted: true; size: null }
  /** A caller-supplied size, in the unit the positions tool published. */
  | { omitted: false; size: number };

/** A decimal or exponent literal — `Number()` alone would accept "0x10". */
const NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/** How a bad value is echoed in the refusal — bounded, never `[object Object]`. */
function describe(raw: unknown): string {
  if (typeof raw === "number") return String(raw);
  if (typeof raw === "string") return JSON.stringify(raw.length > 40 ? `${raw.slice(0, 40)}…` : raw);
  if (raw === null) return "null";
  const t = typeof raw;
  if (t === "object") return Array.isArray(raw) ? "array" : "object";
  if (t === "boolean") return `${raw} (boolean)`;
  return String(raw);
}

/**
 * Normalise the caller's `size`.
 *
 * `null` / `undefined` → `{ omitted: true }`.
 * A finite number, or a strict decimal string, → `{ omitted: false, size }`
 * when it is above zero. Everything else throws: `NaN`, `±Infinity`, zero, a
 * negative, a boolean/array/object, or a non-numeric string (`""`, `"abc"`,
 * `"0x10"`, `"1,5"`, `"5abc"`).
 */
export function parseCloseSizeArg(raw: unknown): CloseSizeAsk {
  if (raw == null) return { omitted: true, size: null };
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw new Error(
      `size must be a positive finite decimal — got ${describe(raw)}; omit size to close the whole position, or pass the size the positions tool reported for this venue`,
    );
  }
  // A numeric string is trimmed (a JSON caller may pad it); a number is taken
  // as-is. `Number()` alone is NOT enough: it accepts "0x10" and " ".
  const text = typeof raw === "string" ? raw.trim() : null;
  const numeric = typeof raw === "number"
    ? Number.isFinite(raw)
    : NUMERIC.test(text as string) && Number.isFinite(Number(text));
  if (!numeric || Number(raw) <= 0) {
    throw new Error(
      `size must be a positive finite decimal — got ${describe(raw)}; omit size to close the whole position, or pass the size the positions tool reported for this venue`,
    );
  }
  return { omitted: false, size: Number(raw) };
}
