/**
 * `jw3 close --size` — the strict parse, mirrored from the MCP surface.
 *
 * The size is the number the positions tool published for THIS venue
 * (contracts on an OKX swap, the contract's own size on a Kraken perpetual,
 * base units elsewhere). The CLI must never convert it: it passes the row's
 * own number straight back, which is why the round trip is exact.
 *
 * The parse is strict for the same reason the server's is: `Number("1,5")`
 * and `parseFloat("5abc")` both read 1 / 5, so a typo would silently close
 * the wrong amount — the server can no longer catch it, because it receives a
 * valid number. `Number("0x10")` = 16 is the other lenient shape this refuses
 * (a pasted hex string is not a size).
 *
 * Mirrors `edge-functions/mcp-server/close-size.ts` and, through it,
 * `jw3_ai supabase/functions/_shared/close-size.ts`: same forms, same
 * decimal, same refusals. The decimal itself is `./strict-decimal.ts`, the
 * one the flag layer uses too, so a size cannot be strict here and lenient
 * on the way in.
 */
import { strictDecimal } from "./strict-decimal.js";

/** The caller's close size, normalised. */
export type CloseSizeAsk =
  /** `--size` was omitted: the documented full-close form. */
  | { omitted: true; size: null }
  /** A caller-supplied size, in the unit the positions tool published. */
  | { omitted: false; size: number };

/**
 * Parse the `--size` flag.
 *
 * Absent (`undefined`) → `{ omitted: true }` (the whole-position close).
 * A strict decimal string → `{ omitted: false, size }` when finite and above
 * zero. Everything else throws a message starting `Bad --size`, which the
 * dispatcher prints before anything is called (exit 2).
 */
export function parseCloseSizeFlag(raw: string | undefined): CloseSizeAsk {
  if (raw === undefined) return { omitted: true, size: null };
  // Trimmed, then STRICT: `Number()` alone accepts "0x10", "0b11" and " ",
  // and its NaN form is what let a prefix like "5abc" reach parseFloat paths.
  const n = strictDecimal(raw);
  if (n === null || n <= 0) {
    throw new Error(
      `Bad --size ${JSON.stringify(raw)}: must be a positive decimal number, e.g. --size 2.5 — nothing was called.`,
    );
  }
  return { omitted: false, size: n };
}
