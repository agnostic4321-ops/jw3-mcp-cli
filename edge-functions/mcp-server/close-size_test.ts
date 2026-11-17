/**
 * close_position `size`: the strict parse and the unit label (MCP-UNITS).
 *
 * W0A2-VKS8 §5 found four mismatches between the MCP tool and the close the
 * server actually performs:
 *
 *  - `tools.ts` called size "Base units to close" while OKX swaps take
 *    CONTRACTS and Kraken takes the contract's own size. The round trip is
 *    exact (the positions tool publishes the venue unit unconverted and every
 *    caller passes that number straight back), so only the label was wrong —
 *    the server must NOT convert;
 *  - the refusal text repeated "in base units";
 *  - the parse was `parseFloat`, which reads `"1,5"` as 1 and `"5abc"` as 5.
 *    By the time the venue-side validator sees it, it is a valid number, so a
 *    5x under-close was unrefusable;
 *  - a JSON caller sending `size: 5` (a number) had it silently DROPPED, and
 *    the close then closed the WHOLE leg — the one failure mode a stop-loss
 *    loop must never have.
 *
 * This file pins the parse and the words. It mirrors
 * `jw3_ai supabase/functions/_shared/close-size.ts` field for field.
 */
import { strict as assert } from "node:assert";
import { parseCloseSizeArg } from "./close-size.ts";

/** The refusal message for a value, or "" when it was accepted. */
function refusal(raw: unknown): string {
  try {
    parseCloseSizeArg(raw);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
}

Deno.test("close size: an omitted size stays omitted", () => {
  for (const raw of [undefined, null]) {
    assert.deepEqual(parseCloseSizeArg(raw), { omitted: true, size: null });
  }
});

Deno.test("close size: finite numbers and strict decimal strings pass", () => {
  // A JSON caller may legitimately send a number; today that form is dropped
  // (and the call closes the whole leg), so this is a correctness case, not
  // a convenience one.
  assert.deepEqual(parseCloseSizeArg(5), { omitted: false, size: 5 });
  assert.deepEqual(parseCloseSizeArg(0.004), { omitted: false, size: 0.004 });
  const cases: Array<[string, number]> = [
    ["5", 5],
    ["0.004", 0.004],
    ["1e-3", 0.001],
    [".5", 0.5],
    ["+2", 2],
    [" 12 ", 12],
    ["3.0000001", 3.0000001],
  ];
  for (const [raw, want] of cases) {
    assert.deepEqual(parseCloseSizeArg(raw), { omitted: false, size: want }, `${JSON.stringify(raw)} must parse`);
  }
});

Deno.test("close size: a parseFloat prefix is never silently truncated", () => {
  // The regression this whole item exists for: '1,5' became 1 and '5abc'
  // became 5, and the server could no longer tell.
  const prefixes = ["1,5", "5abc", "1.2.3", "1 2", "0x10", "0b11", "0o17", "abc", "", "   ", "1e", "--5"];
  for (const raw of prefixes) {
    assert.notEqual(refusal(raw), "", `${JSON.stringify(raw)} must be refused, never truncated to a number`);
  }
});

Deno.test("close size: NaN, ±Infinity, zero, negatives, booleans, arrays, objects are refused", () => {
  const bad: unknown[] = [NaN, Infinity, -Infinity, 0, -0, -1, -0.5, "-2", "0", "-0", true, false, [], [1], {}, { size: 1 }];
  for (const raw of bad) {
    assert.notEqual(refusal(raw), "", `${String(raw)} must be refused`);
  }
});

Deno.test("close size: the refusal echoes the value, drops 'in base units' and says what to pass", () => {
  const msg = refusal("1,5");
  assert.notEqual(msg, "", "a non-decimal size must be refused");
  // Item 2: the size is in the unit the positions tool republished, so a
  // message that claims base units is wrong for OKX swaps and Kraken.
  assert.ok(!msg.includes("in base units"), `the refusal must not claim base units: ${msg}`);
  assert.ok(msg.includes("1,5"), `the refusal must echo the offending value: ${msg}`);
  assert.match(msg, /positions tool/i, `the refusal must name the size to pass instead: ${msg}`);
  assert.match(msg, /omit/i, `the refusal must keep the documented omitted form: ${msg}`);
});

Deno.test("close size: a boolean/array/object refusal never renders [object Object]", () => {
  for (const raw of [{}, [1], true]) {
    const msg = refusal(raw);
    assert.notEqual(msg, "", "want a refusal");
    assert.ok(!msg.includes("[object Object]"), `unbounded echo in: ${msg}`);
    assert.ok(msg.length < 200, `refusal must stay bounded: ${msg}`);
  }
});
