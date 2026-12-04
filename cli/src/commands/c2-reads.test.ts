import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compareParams, rwaParams } from "./extra/c2-reads.js";
import { cardCall } from "./extra/propose-card.js";
import { runCli } from "../test-fixtures.js";

describe("compareParams (jw3 compare <side> <asset> <usd>)", () => {
  it("maps to the compare_execution args", () => {
    assert.deepEqual(compareParams({ side: "buy", asset: "eth", usd: "500" }), { params: { side: "buy", base: "ETH", size_usd: 500 } });
    assert.deepEqual(compareParams({ side: "short", asset: "BTC", usd: "1000.5", scope: "cex,perps,cex", holdDays: "3", connectedOnly: true }), {
      params: { side: "sell", base: "BTC", size_usd: 1000.5, scope: ["cex", "perps"], hold_days: 3, connected_only: true },
    });
  });
  it("refuses bad input before any call", () => {
    for (const bad of [
      { side: "hold", asset: "ETH", usd: "5" },
      { side: "buy", asset: "", usd: "5" },
      { side: "buy", asset: "ETH", usd: "0" },
      { side: "buy", asset: "ETH", usd: "0x10" },
      { side: "buy", asset: "ETH", usd: "5", scope: "cex,dex" },
      { side: "buy", asset: "ETH", usd: "5", holdDays: "-1" },
    ]) {
      assert.ok("error" in compareParams(bad), JSON.stringify(bad));
    }
  });
});

describe("rwaParams (jw3 rwa [query])", () => {
  it("maps query / cls / ids / sort to read_rwa args", () => {
    assert.deepEqual(rwaParams({}), { params: {} });
    assert.deepEqual(rwaParams({ query: " tesla ", cls: "stock", ids: "tsla, nvda", sort: "prem" }), {
      params: { query: "tesla", cls: "stock", ids: ["TSLA", "NVDA"], sort: "prem" },
    });
  });
  it("refuses unknown enums and too many ids", () => {
    assert.ok("error" in rwaParams({ cls: "bond" }));
    assert.ok("error" in rwaParams({ sort: "name" }));
    assert.ok("error" in rwaParams({ ids: Array.from({ length: 11 }, (_, i) => `T${i}`).join(",") }));
  });
});

describe("dispatch: profile / compare / rwa", () => {
  it("reads fail closed without auth (exit 1)", () => {
    for (const args of [["profile"], ["rwa", "tesla"], ["compare", "buy", "ETH", "500"]]) {
      const r = runCli(args);
      assert.equal(r.exit, 1, args.join(" "));
      assert.match(r.stderr, /Not authenticated/, args.join(" "));
    }
  });
  it("bad compare input exits 2 with nothing called", () => {
    const r = runCli(["compare", "buy", "ETH"]);
    assert.equal(r.exit, 2);
    assert.match(r.stderr, /Bad compare: usd must be a USD size > 0 — nothing was called/);
  });
});

describe("propose-card (cycle-2 approval cards)", () => {
  it("maps card words to the MCP card tools with the JSON args as-is", () => {
    assert.deepEqual(cardCall("twap", '{"market":"ETH-USD","side":"long"}'), { tool: "propose_twap", params: { market: "ETH-USD", side: "long" } });
    for (const [w, t] of [["rwa", "propose_rwa_trade"], ["dca", "propose_dca"], ["schedule", "propose_schedule"], ["plan", "propose_strategy_plan"]]) {
      assert.equal((cardCall(w, "{}") as { tool: string }).tool, t);
    }
  });
  it("refuses unknown cards and non-object args before any call", () => {
    for (const [w, a] of [["withdraw", "{}"], ["twap", undefined], ["twap", "nope"], ["twap", "[1]"], [undefined, "{}"]] as const) {
      assert.ok("error" in cardCall(w, a), `${w} ${a}`);
    }
    const r = runCli(["propose-card", "twap", "--args", "[]"]);
    assert.equal(r.exit, 2);
    assert.match(r.stderr, /Bad card: --args must be a JSON object — nothing was sent/);
    const auth = runCli(["propose-card", "rwa", "--args", '{"asset":"TSLA"}']);
    assert.equal(auth.exit, 1);
    assert.match(auth.stderr, /Not authenticated/);
  });
});
