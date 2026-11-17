/**
 * The one strict decimal — every numeric order argument on the MCP surface.
 *
 * `Number()` / `parseFloat()` read `"5abc"` as 5, `"1,5"` as 1, `"0x10"` as
 * 16 and `""` as 0. Each of those is a silent wrong ORDER SIZE, not a typo
 * the venue can catch, because by then it is already a valid number. So every
 * amount/size/price the mcp-server parses goes through `parseStrictDecimal`,
 * which accepts exactly two shapes: a finite number, or a strict decimal
 * string. Zero, negatives, blanks, whitespace, hex, locale commas, `NaN` and
 * ±Infinity are refused with the offending value echoed.
 *
 * Site coverage (the 7 mcp-server sites of MCP-UNITS §8):
 *   execute.ts:223 (price)  :324/:343/:415 (amount)  — driven through the
 *   real `handleExecuteTrade`, so a refusal is proven to happen BEFORE any
 *   order reaches cex-proxy;
 *   index.ts:822 (propose_bracket amount) and :968 (close-all limit_price)
 *   — driven at the handler seam in `d4-gate_test.ts`;
 *   tools.ts:764 (`validatePositiveNumber`) — unit-tested here.
 */
import { strict as assert } from "node:assert";
import { parseStrictDecimal, strictDecimalText } from "./strict-decimal.ts";
import { validatePositiveNumber } from "./tools.ts";
import { handleExecuteTrade } from "./execute.ts";

/* ── the helper itself ──────────────────────────────────────────────────── */

const REFUSED = [
  "5abc", // prefix truncation → 5
  "1,5", // locale decimal → 1
  "0x10", // hex → 16
  "0b11", // binary → 3
  "0o17", // octal → 15
  "1_000", // numeric separator → NaN today, but not a decimal either
  "", // blank
  "   ", // whitespace only
  "NaN",
  "Infinity",
  "+Infinity",
  "-Infinity",
  "1e400", // parses, then overflows to Infinity
  "1.2.3",
  "5%",
  "abc",
  "1,000.5",
];

const ACCEPTED: Array<[string, number]> = [
  ["5", 5],
  ["5.0", 5],
  [".5", 0.5],
  ["0.00000001", 1e-8],
  ["1e-3", 0.001],
  ["2.5e3", 2500],
  ["+5", 5],
  [" 5 ", 5], // a JSON caller may pad it; trimmed, then strict
  ["-2", -2], // the helper reports the value; the SIGN RULE is the site's
];

Deno.test("strict decimal: refuses every lenient form with the value echoed", () => {
  for (const bad of REFUSED) {
    const out = parseStrictDecimal(bad, { allowZero: true, allowNegative: true });
    assert.equal(out.ok, false, `${JSON.stringify(bad)} must be refused`);
    if (!out.ok) assert.equal(out.echo, JSON.stringify(bad), `echo of ${JSON.stringify(bad)}`);
  }
});

Deno.test("strict decimal: accepts a finite number or a strict decimal string", () => {
  for (const [text, want] of ACCEPTED) {
    const out = parseStrictDecimal(text, { allowZero: true, allowNegative: true });
    assert.equal(out.ok, true, `${JSON.stringify(text)} must parse`);
    if (out.ok) assert.equal(out.value, want, `${JSON.stringify(text)} → ${want}`);
  }
  for (const [n, want] of [[5, 5], [0.5, 0.5], [1e-3, 0.001]] as Array<[number, number]>) {
    const out = parseStrictDecimal(n, {});
    assert.equal(out.ok, true);
    if (out.ok) assert.equal(out.value, want);
  }
});

Deno.test("strict decimal: NaN and ±Infinity numbers are refused", () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const out = parseStrictDecimal(bad, { allowZero: true, allowNegative: true });
    assert.equal(out.ok, false, `${String(bad)} must be refused`);
    if (!out.ok) assert.equal(out.reason, "not-finite");
  }
});

Deno.test("strict decimal: zero and negatives are refused unless the site allows them", () => {
  assert.equal(parseStrictDecimal("0", {}).ok, false, "zero refused by default");
  assert.equal(parseStrictDecimal(0, {}).ok, false);
  assert.equal(parseStrictDecimal("-2", {}).ok, false, "negative refused by default");
  assert.equal(parseStrictDecimal("-2", { allowZero: true }).ok, false, "allowZero does not imply negatives");
  assert.equal(parseStrictDecimal("0", { allowZero: true }).ok, true);
  assert.equal(parseStrictDecimal("-2", { allowNegative: true }).ok, true);
  // A site that allows negatives must also allow zero explicitly: a bare
  // allowNegative is about the sign, never about "any number".
  assert.equal(parseStrictDecimal("-0.5", { allowNegative: true }).ok, true);
});

Deno.test("strict decimal: non-string, non-number values are refused", () => {
  for (const bad of [true, false, [], {}, [5], null, undefined]) {
    const out = parseStrictDecimal(bad, { allowZero: true, allowNegative: true });
    assert.equal(out.ok, false, `${JSON.stringify(bad)} must be refused`);
  }
});

Deno.test("strict decimal: strictDecimalText is the string-only form ('' is not a number)", () => {
  assert.equal(strictDecimalText("5"), 5);
  assert.equal(strictDecimalText(" 5 "), 5);
  assert.equal(strictDecimalText(""), null);
  assert.equal(strictDecimalText("   "), null);
  assert.equal(strictDecimalText("0x10"), null);
  assert.equal(strictDecimalText("1e400"), null);
});

/* ── tools.ts:764 — validatePositiveNumber ──────────────────────────────── */

Deno.test("validatePositiveNumber refuses the lenient forms the propose tools lean on", () => {
  for (const bad of ["5abc", "1,5", "0x10", "0b11", "", "   ", "NaN", "Infinity", "-Infinity", "1e400"]) {
    const out = validatePositiveNumber(bad, "entry_price");
    assert.equal(out.ok, false, `${JSON.stringify(bad)} must be refused`);
    if (!out.ok) assert.match(out.error, /^entry_price must be > 0/, "keeps the field-named refusal");
  }
  assert.equal(validatePositiveNumber(0, "entry_price").ok, false);
  assert.equal(validatePositiveNumber(-1, "entry_price").ok, false);
  const ok = validatePositiveNumber("110.5", "take_profits[0].price");
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.value, 110.5);
});

/* ── execute.ts:223, :324, :343, :415 — through the real handler ────────── */

type Row = Record<string, unknown>;

function fakeAdmin() {
  const inserts: Array<{ table: string; payload: Row }> = [];
  const chain = (data: unknown, error: unknown = null): Record<string, unknown> => {
    const self: Record<string, unknown> = { data, error };
    for (const m of ["select", "eq", "gte", "filter", "order", "limit", "single", "maybeSingle", "in"]) {
      self[m] = (..._a: unknown[]) => self;
    }
    return self;
  };
  return {
    inserts,
    from(table: string) {
      return {
        select: (..._a: unknown[]) =>
          table === "exchange_connections"
            ? chain([{ id: "c1", exchange: "kucoin", status: "active" }])
            : chain([]),
        insert: (payload: Row) => {
          inserts.push({ table, payload });
          return chain({ id: `${table}-1` });
        },
        update: (payload: Row) => {
          inserts.push({ table, payload });
          return chain([]);
        },
      };
    },
  };
}

function fakeEdge() {
  const calls: Array<{ slug: string; body: Row }> = [];
  const callEdge = (_b: string, _a: string, slug: string, body: Row, _ms?: number) => {
    calls.push({ slug, body });
    if (String(body.action ?? "") === "ticker") return Promise.resolve({ price: 100 });
    return Promise.resolve({ ok: true, orderId: "order-1" });
  };
  return {
    calls,
    callEdge,
    dispatched: () => calls.filter((c) => String(c.body.action ?? "") === "placeOrder"),
  };
}

function ctxFor(admin: ReturnType<typeof fakeAdmin>, edge: ReturnType<typeof fakeEdge>) {
  return {
    admin: admin as never,
    userId: "u1",
    supaUrl: "https://x",
    authHeader: "Bearer t",
    viaPat: false,
    scopes: [],
    callEdge: edge.callEdge as never,
  };
}

async function payload(res: Response): Promise<Row> {
  const body = await res.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
  const text = body.result.content[0]?.text ?? "";
  let parsed: Row;
  try {
    parsed = JSON.parse(text) as Row;
  } catch {
    parsed = { message: text };
  }
  return { ...parsed, __isError: body.result.isError === true };
}

const TICKET = { exchange: "kucoin", pair: "BTC/USDT", side: "buy", market: "futures" };

Deno.test("execute_trade amount: lenient forms are refused before any venue contact", async () => {
  for (const bad of ["5abc", "1,5", "0x10", "0b11", "", "   ", "NaN", "Infinity", "-Infinity", "1e400", "-2", "0"]) {
    const admin = fakeAdmin();
    const edge = fakeEdge();
    const res = await handleExecuteTrade(ctxFor(admin, edge), "id-a", { ...TICKET, amount: bad }) as Response;
    const out = await payload(res);
    assert.equal(out.__isError, true, `amount ${JSON.stringify(bad)} must be a tool error`);
    assert.match(String(out.message ?? out.error ?? ""), /^validation: execute_trade needs amount > 0/, `amount ${JSON.stringify(bad)}`);
    assert.equal(edge.dispatched().length, 0, `amount ${JSON.stringify(bad)} must reach no venue`);
  }
});

Deno.test("execute_trade amount: a strict decimal dispatches the exact value", async () => {
  // The canonical `_shared/order-resolve.ts` (synced, MCP-SHIP3) re-emits the
  // caller's own decimal but TRIMS surrounding whitespace, so " 5 " dispatches
  // as "5" — the same number, and a size is never re-rendered (0.00000001 must
  // not become "1e-8", which venues refuse).
  for (const [good, want] of [["0.5", "0.5"], [" 5 ", "5"], ["1e-3", "1e-3"], ["2.5", "2.5"]] as Array<[string, string]>) {
    const admin = fakeAdmin();
    const edge = fakeEdge();
    const res = await handleExecuteTrade(ctxFor(admin, edge), "id-b", { ...TICKET, amount: good }) as Response;
    const out = await payload(res);
    assert.equal(out.__isError, false, `amount ${JSON.stringify(good)} must dispatch: ${out.message ?? ""}`);
    const sent = edge.dispatched();
    assert.equal(sent.length, 1);
    // The wire keeps the caller's own decimal text (outer whitespace trimmed by
    // the canonical shaper): a base-unit size must never be re-rendered.          
    assert.equal(sent[0].body.quantity, want, "the dispatched quantity is the caller's own decimal");
  }
});

Deno.test("execute_trade price: lenient forms are refused, a blank is not 'omitted'", async () => {
  for (const bad of ["0x10", "5abc", "1,5", "", "   ", "NaN", "-Infinity", "1e400", "-1"]) {
    const admin = fakeAdmin();
    const edge = fakeEdge();
    const res = await handleExecuteTrade(ctxFor(admin, edge), "id-c", { ...TICKET, amount: "1", price: bad }) as Response;
    const out = await payload(res);
    assert.equal(out.__isError, true, `price ${JSON.stringify(bad)} must be a tool error`);
    assert.match(String(out.message ?? out.error ?? ""), /^validation: execute_trade price must be a positive decimal/, `price ${JSON.stringify(bad)}`);
    assert.equal(edge.dispatched().length, 0, `price ${JSON.stringify(bad)} must reach no venue`);
  }
});

Deno.test("execute_trade price: a strict decimal reaches the venue as a limit", async () => {
  const admin = fakeAdmin();
  const edge = fakeEdge();
  const res = await handleExecuteTrade(ctxFor(admin, edge), "id-d", { ...TICKET, amount: "1", price: "100" }) as Response;
  const out = await payload(res);
  assert.equal(out.__isError, false, `a strict price must dispatch: ${out.message ?? ""}`);
  const sent = edge.dispatched();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.type, "limit");
  assert.equal(sent[0].body.price, "100");
});
