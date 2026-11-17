/**
 * Route-level numeric flags: a malformed amount/size/price must be refused
 * loudly (exit 2, "nothing was called"), never coerced.
 *
 * These run the BUILT CLI in a child process with a throwaway config home and
 * the test-env network guard preloaded, so a case that reaches the transport
 * fails as a guard error rather than passing on a network answer. Every case
 * below must stop at validation: `Number("0x10")` is 16, `Number("1,5")` is
 * NaN and `parseFloat("5abc")` is 5 — each used to slip past the route.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCli } from "./test-fixtures.js";

describe("numeric flags: exits", () => {
  it("refuses --sl 0x10 instead of armed a stop at 16", () => {
    const r = runCli(["exits", "--exchange", "kucoin", "--pair", "BTC/USDT", "--sl", "0x10", "--yes", "--json"]);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit}); stderr: ${r.stderr}`);
    assert.match(r.stderr, /Bad --sl/);
    assert.ok(!r.stderr.includes("[jw3 test network guard]"), "nothing may reach the network");
  });

  it("refuses --tp 1,5 instead of a take-profit at 1", () => {
    const r = runCli(["exits", "--exchange", "kucoin", "--pair", "BTC/USDT", "--tp", "1,5", "--yes", "--json"]);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit}); stderr: ${r.stderr}`);
    assert.match(r.stderr, /Bad --tp/);
  });

  it("refuses --quantity 0x10", () => {
    const r = runCli(["exits", "--exchange", "kucoin", "--pair", "BTC/USDT", "--tp", "110", "--quantity", "0x10", "--yes", "--json"]);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit}); stderr: ${r.stderr}`);
    assert.match(r.stderr, /Bad --quantity/);
  });
});

describe("numeric flags: execute", () => {
  // A --pat is passed only so cmdExecute gets PAST the auth guard and reaches
  // the ticket validation (validateExecute). It never reaches a transport: the
  // ticket is refused first, and the child's network guard would fail the case
  // if it did.
  const PAT = ["--pat", "jw3_mcp_testonly"];

  it("refuses --amount 0x10 at the ticket, not the venue", () => {
    const r = runCli(["execute", ...PAT, "--exchange", "kucoin", "--pair", "BTC/USDT", "--side", "buy", "--amount", "0x10", "--yes"]);
    assert.match(r.stderr, /Bad ticket: amount must be > 0/, `stderr: ${r.stderr}`);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit})`);
    assert.ok(!r.stderr.includes("[jw3 test network guard]"), "nothing may reach the network");
  });

  it("refuses --price 5abc", () => {
    const r = runCli(["execute", ...PAT, "--exchange", "kucoin", "--pair", "BTC/USDT", "--side", "buy", "--amount", "1", "--price", "5abc", "--yes"]);
    assert.match(r.stderr, /Bad ticket: price must be > 0/, `stderr: ${r.stderr}`);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit})`);
    assert.ok(!r.stderr.includes("[jw3 test network guard]"), "nothing may reach the network");
  });
});

describe("numeric flags: trail / bounce / paper", () => {
  it("refuses trail --size 0x10", () => {
    const r = runCli(["trail", "--pair", "SOL/USDT", "--side", "long", "--size", "0x10"]);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit}); stderr: ${r.stderr}`);
    assert.match(r.stderr, /Bad --size/);
  });

  it("refuses bounce --size 0b11", () => {
    const r = runCli(["bounce", "--pair", "SOL/USDT", "--side", "short", "--size", "0b11"]);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit}); stderr: ${r.stderr}`);
    assert.match(r.stderr, /Bad --size/);
  });

  it("refuses paper create --equity 0x10 instead of opening a 16 USD account", () => {
    const r = runCli(["paper", "create", "--account", "d4strictonly", "--equity", "0x10"]);
    assert.equal(r.exit, 2, `exit must be 2 (got ${r.exit}); stderr: ${r.stderr}`);
    assert.match(r.stderr, /Bad --equity/);
  });
});
