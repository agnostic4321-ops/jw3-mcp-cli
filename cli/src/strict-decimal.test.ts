/**
 * The CLI's one strict decimal.
 *
 * Same bug class as the server's (MCP-UNITS §8): `Number("0x10")` is 16,
 * `Number("1,5")` is NaN but `parseFloat("1,5")` is 1, and `Number("5abc")`
 * is NaN while `parseFloat` reads 5. Every place a flag becomes an amount,
 * size or price must refuse all of them instead of silently trading a number
 * the operator never typed.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { strictDecimal, strictDecimalOrNaN } from "./strict-decimal.js";
import { numAny, numOf, posAny, posOf } from "./args.js";

const REFUSED = ["5abc", "1,5", "0x10", "0b11", "0o17", "1_000", "", "   ", "NaN", "Infinity", "+Infinity", "-Infinity", "1e400", "5%", "abc"];

describe("strictDecimal", () => {
  it("refuses every lenient form", () => {
    for (const bad of REFUSED) {
      assert.equal(strictDecimal(bad), null, `${JSON.stringify(bad)} must be refused`);
    }
  });

  it("accepts a decimal or exponent literal, trimmed", () => {
    assert.equal(strictDecimal("5"), 5);
    assert.equal(strictDecimal("5.0"), 5);
    assert.equal(strictDecimal(".5"), 0.5);
    assert.equal(strictDecimal("0.00000001"), 1e-8);
    assert.equal(strictDecimal("1e-3"), 0.001);
    assert.equal(strictDecimal("+5"), 5);
    assert.equal(strictDecimal(" 5 "), 5);
    assert.equal(strictDecimal("-2"), -2);
  });

  it("strictDecimalOrNaN is the numeric form: null becomes NaN, never a default", () => {
    assert.equal(strictDecimalOrNaN("5"), 5);
    assert.ok(Number.isNaN(strictDecimalOrNaN("0x10")));
    assert.ok(Number.isNaN(strictDecimalOrNaN("")));
  });
});

describe("args.ts: numOf / numAny / posOf / posAny are strict", () => {
  it("numOf refuses a numeric prefix and hex instead of coercing them", () => {
    assert.ok(Number.isNaN(numOf(["--size", "5abc"], "--size", 15)), "5abc must not become 5");
    assert.ok(Number.isNaN(numOf(["--size", "0x10"], "--size", 15)), "0x10 must not become 16");
    assert.ok(Number.isNaN(numOf(["--size", "1,5"], "--size", 15)), "1,5 must not become 1");
    assert.ok(Number.isNaN(numOf(["--size", ""], "--size", 15)), "a blank must not become 0");
  });

  it("numOf keeps the documented forms", () => {
    assert.equal(numOf([], "--size", 15), 15);
    assert.equal(numOf(["--size", "20"], "--size", 15), 20);
    assert.equal(numOf(["--size", "1e3"], "--size", 15), 1000);
    assert.equal(numOf(["--size=0.5"], "--size", 15), 0.5);
  });

  it("numAny refuses the same forms across aliases", () => {
    assert.ok(Number.isNaN(numAny(["--lev", "0x10"], 1, "--lev", "--leverage")));
    assert.ok(Number.isNaN(numAny(["--lev", "2abc"], 1, "--lev", "--leverage")));
    assert.equal(numAny(["--leverage", "3"], 1, "--lev", "--leverage"), 3);
    assert.equal(numAny([], 1, "--lev", "--leverage"), 1);
  });

  it("posOf / posAny refuse zero, negatives and garbage", () => {
    assert.equal(posOf(["--size", "2"], "--size", 15), 2);
    assert.ok(Number.isNaN(posOf(["--size", "0"], "--size", 15)));
    assert.ok(Number.isNaN(posOf(["--size", "-5"], "--size", 15)));
    assert.ok(Number.isNaN(posOf(["--size", "0x10"], "--size", 15)));
    assert.ok(Number.isNaN(posAny(["--risk", "1,5"], 1, "--risk")));
  });
});

describe("cli close-size", () => {
  it("refuses the lenient forms and keeps the documented full-close form", async () => {
    const { parseCloseSizeFlag } = await import("./close-size.js");
    assert.deepEqual(parseCloseSizeFlag(undefined), { omitted: true, size: null });
    assert.deepEqual(parseCloseSizeFlag("2.5"), { omitted: false, size: 2.5 });
    for (const bad of ["5abc", "1,5", "0x10", "", "   ", "NaN", "Infinity"]) {
      assert.throws(() => parseCloseSizeFlag(bad), /Bad --size/, `${JSON.stringify(bad)} must throw`);
    }
  });
});
