/**
 * `jw3 close --size` — strict parse + the wording the flag carries (MCP-UNITS).
 *
 * The size is the number the positions tool published for this venue
 * (contracts on an OKX swap, the contract's own size on a Kraken perpetual,
 * base units elsewhere). Two failure modes make a strict parse mandatory:
 *
 *  - `Number("1,5")` and `parseFloat("5abc")` both read 1 / 5, so a typo
 *    silently becomes a different size and the server cannot catch it (it
 *    receives a valid number);
 *  - `Number("0x10")` = 16 — a pasted hex string is not a size.
 *
 * The dispatch case runs the real built CLI as a child: it must refuse at
 * parse time, exit 2, and touch no network (the child loads test-env, whose
 * guard prints `[jw3 test network guard]` on any attempt — this suite must
 * show 0 such lines).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseCloseSizeFlag } from "./close-size.js";
import { runCli } from "./test-fixtures.js";

describe("close --size: strict parse", () => {
  it("an omitted flag is the documented whole-position close", () => {
    assert.deepEqual(parseCloseSizeFlag(undefined), { omitted: true, size: null });
  });

  it("strict decimals pass", () => {
    const cases: Array<[string, number]> = [
      ["5", 5],
      ["0.004", 0.004],
      ["1e-3", 0.001],
      [".5", 0.5],
      ["+2", 2],
      [" 12 ", 12],
      ["3.0000001", 3.0000001],
      ["10", 10],
    ];
    for (const [raw, want] of cases) {
      assert.deepEqual(parseCloseSizeFlag(raw), { omitted: false, size: want }, `${JSON.stringify(raw)} must parse`);
    }
  });

  it("a numeric prefix is refused, never truncated", () => {
    for (const raw of ["1,5", "5abc", "1.2.3", "1 2", "0x10", "0b11", "0o17", "abc", "", "   ", "1e", "--5"]) {
      assert.throws(() => parseCloseSizeFlag(raw), /Bad --size/, `${JSON.stringify(raw)} must be refused`);
    }
  });

  it("zero, negatives and non-finite values are refused", () => {
    for (const raw of ["0", "-0", "-1", "-0.5", "Infinity", "-Infinity", "NaN"]) {
      assert.throws(() => parseCloseSizeFlag(raw), /Bad --size/, `${raw} must be refused`);
    }
  });

  it("the refusal echoes the value and says nothing was called", () => {
    assert.throws(
      () => parseCloseSizeFlag("1,5"),
      (e: Error) => {
        assert.ok(e.message.includes('"1,5"'), `must echo the value: ${e.message}`);
        assert.ok(e.message.includes("nothing was called"), `must state nothing ran: ${e.message}`);
        return true;
      },
    );
  });
});

describe("close --size: the dispatcher refuses before any call", () => {
  // No PAT in the child (runCli blanks it): a refusal that reached auth
  // would report "Not authenticated" and exit 1 instead.
  for (const bad of ["1,5", "5abc", "0x10"]) {
    it(`jw3 close --size ${bad} exits 2 on the parse, not on auth`, () => {
      const r = runCli(["close", "--exchange", "kucoin", "--pair", "BTC/USDT", "--side", "long", "--size", bad]);
      assert.equal(r.exit, 2, `want exit 2, got ${r.exit}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /Bad --size/, `want the strict refusal, got: ${r.stderr}`);
      assert.ok(!r.stderr.includes("Not authenticated"), `the parse must refuse before auth: ${r.stderr}`);
      assert.equal(r.stdout, "", "nothing is printed on a refused ticket");
    });
  }
});

describe("close --size: HELP states the omitted-size contract (ship-after-W0A-3)", () => {
  it("names the eight close-path venues and both refusing venues", async () => {
    const { COMMANDS } = await import("./help.js");
    const entry = COMMANDS.find((c) => c.paths.includes("close"));
    assert.ok(entry, "the registry must carry a close entry");
    const usage = entry.usage.join("\n");
    assert.match(usage, /omit it to close the whole leg/i, `help must document the omitted form: ${usage}`);
    for (const venue of ["okx", "binance", "bybit", "bitget", "gateio", "kucoin", "bingx", "kraken"]) {
      assert.ok(usage.includes(venue), `help must name ${venue}: ${usage}`);
    }
    // VKS-D4-4: coinbase has no closePosition branch either, so MEXC alone
    // made coinbase look like it would close.
    assert.match(usage, /mexc and coinbase refuse/i, `help must name BOTH refusing venues: ${usage}`);
  });
});

describe("close --size: the flag is documented in the unit it really takes", () => {
  it("HELP names the positions tool's unit instead of claiming base units", async () => {
    const { COMMANDS } = await import("./help.js");
    const entry = COMMANDS.find((c) => c.paths.includes("close"));
    assert.ok(entry, "the registry must carry a close entry (that IS `jw3 close --help`)");
    const usage = entry.usage.join("\n");
    assert.ok(!usage.includes("in base units"), `close help must not claim base units everywhere: ${usage}`);
    assert.ok(usage.includes("positions tool"), `close help must name the reported size: ${usage}`);
    assert.ok(usage.includes("OKX"), `close help must say OKX swaps take contracts: ${usage}`);
    assert.ok(usage.includes("Kraken"), `close help must say Kraken takes the contract's own size: ${usage}`);
    assert.ok(usage.includes("base units elsewhere"), `close help must keep base units for the rest: ${usage}`);
  });
});
