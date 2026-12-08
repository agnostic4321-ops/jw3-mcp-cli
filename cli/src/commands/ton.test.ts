import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tonCall } from "./extra/ton.js";
import { helpFor } from "../help.js";
import { runCli } from "../test-fixtures.js";

const POOL = "EQCGScrZe1xbyWqWDvdI6mzP-GAcAWFv6ZXuaJOuSqemxku4";
const FARM = "EQCrq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq8Uk";

describe("tonCall (jw3 ton …) reads", () => {
  it("maps positions / pools / pool to read_ton_defi", () => {
    assert.deepEqual(tonCall(undefined, {}), { tool: "read_ton_defi", params: { mode: "positions" } });
    assert.deepEqual(tonCall("pools", { tokens: "TON, USDT", limit: "5" }), { tool: "read_ton_defi", params: { mode: "pools", tokens: ["TON", "USDT"], limit: 5 } });
    assert.deepEqual(tonCall("pool", { target: POOL }), { tool: "read_ton_defi", params: { mode: "pool", pool: POOL } });
  });
  it("refuses bad read input before any call", () => {
    for (const [sub, f] of [["pools", { tokens: "TON" }], ["pools", { limit: "0" }], ["pools", { limit: "99" }], ["pool", {}], ["pool", { target: "nope" }], ["farm", {}]] as const) {
      assert.ok("error" in tonCall(sub, f), `${sub} ${JSON.stringify(f)}`);
    }
  });
});

describe("tonCall approval cards", () => {
  it("add / withdraw → propose_ton_liquidity with the card args", () => {
    assert.deepEqual(tonCall("add", { target: POOL, amount: "1.5", token: "TON", side: "single", rationale: "fees" }), {
      tool: "propose_ton_liquidity",
      params: { action: "add", pool: POOL, rationale: "fees", amount: "1.5", token: "TON", side: "single" },
    });
    assert.deepEqual(tonCall("withdraw", { target: POOL, amount: "max", rationale: "exit" }), {
      tool: "propose_ton_liquidity",
      params: { action: "withdraw", pool: POOL, rationale: "exit", amount: "max" },
    });
  });
  it("stake / unstake / claim → propose_ton_farm (stake amount optional, farm optional)", () => {
    assert.deepEqual(tonCall("stake", { target: POOL, rationale: "farm" }), { tool: "propose_ton_farm", params: { action: "stake", pool: POOL, rationale: "farm" } });
    assert.deepEqual(tonCall("claim", { target: POOL, farm: FARM, rationale: "rewards" }), {
      tool: "propose_ton_farm",
      params: { action: "claim", pool: POOL, rationale: "rewards", farm: FARM },
    });
  });
  it("refuses incomplete cards before any call", () => {
    const cases: Array<[string, Record<string, string>]> = [
      ["add", { target: POOL, amount: "1", rationale: "r" }],
      ["add", { target: POOL, amount: "-1", token: "TON", rationale: "r" }],
      ["add", { target: POOL, amount: "1", token: "TON", side: "half", rationale: "r" }],
      ["add", { target: POOL, amount: "1", token: "TON" }],
      ["withdraw", { target: POOL, rationale: "r" }],
      ["withdraw", { amount: "max", rationale: "r" }],
      ["claim", { target: POOL, amount: "1", rationale: "r" }],
      ["stake", { target: POOL, farm: "x", rationale: "r" }],
    ];
    for (const [sub, f] of cases) assert.ok("error" in tonCall(sub, f), `${sub} ${JSON.stringify(f)}`);
  });
});

describe("jw3 ton (CLI)", () => {
  it("has help and exits 2 on a bad card without calling the server", () => {
    assert.ok(helpFor(["ton"])?.includes("jw3 ton pools"));
    const r = runCli(["ton", "add", POOL, "--amount", "1"]);
    assert.equal(r.exit, 2);
    assert.match(r.stderr, /nothing was sent/);
  });
});
