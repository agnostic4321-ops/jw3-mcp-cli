/**
 * CLI ↔ J parity: every approval card J proposes has a `propose-card` word,
 * launchpads reads exist, prediction venues match the app registry, and an
 * on-chain perps venue never trips the CEX connection pre-check. The registry
 * pins read the synced edge sources (edge-functions/, materialised by
 * scripts/sync-edge-shared.sh) when they are present.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { CARD_TOOLS, cardCall } from "./extra/propose-card.js";
import { launchpadsParams } from "./extra/c2-reads.js";
import { PREDICTION_VENUE_IDS, validateProposePredict } from "./propose-cards.js";
import { cmdPositions, noTargetsError, PERPS_VENUE_ALIASES, perpsVenueOf } from "./market.js";
import { runCli } from "../test-fixtures.js";

const EDGE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "edge-functions");
const edgeText = (rel: string): string | null => {
  const p = join(EDGE, rel);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
};

describe("propose-card covers every MCP approval card", () => {
  it("maps each parity word to its MCP card tool", () => {
    const want: Record<string, string> = {
      swap: "propose_swap", bridge: "propose_bridge", cex: "propose_trade_cex", perps: "propose_trade_perps",
      limit: "propose_limit_order", cancel: "propose_cancel_order", transfer: "propose_transfer",
      close: "propose_close_position", reduce: "propose_reduce_position", "stop-be": "propose_move_stop_be",
      exits: "propose_set_exits", connect: "propose_connect", launchpad: "propose_launchpad_action", chart: "navigate_trading",
    };
    for (const [w, t] of Object.entries(want)) {
      assert.deepEqual(cardCall(w, '{"rationale":"r"}'), { tool: t, params: { rationale: "r" } }, w);
    }
  });
  it("prototype names are not card words", () => {
    for (const w of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      assert.ok("error" in cardCall(w, "{}"), w);
    }
  });
  it("matches the server's card registry (CHAT_CARD_ACTION_TYPE) when edge sources are synced", () => {
    const src = edgeText("mcp-server/tools.ts");
    if (!src) return; // not synced in this checkout
    const block = /export const CHAT_CARD_ACTION_TYPE = \{([\s\S]*?)\} as const;/.exec(src)?.[1] ?? "";
    const serverCards = [...block.matchAll(/^\s*([a-z_]+):/gm)].map((m) => m[1]).sort();
    assert.ok(serverCards.length >= 19, "parsed the server registry");
    assert.deepEqual([...new Set(Object.values(CARD_TOOLS))].sort(), serverCards);
  });
  it("a parity card without auth exits 1 and sends nothing", () => {
    const r = runCli(["propose-card", "swap", "--args", '{"chain":"base","from_token":"USDC","to_token":"ETH","amount":"5","rationale":"r"}']);
    assert.equal(r.exit, 1);
    assert.match(r.stderr, /Not authenticated/);
  });
});

describe("launchpadsParams (jw3 launchpads)", () => {
  it("maps modes and flags to read_launchpads args", () => {
    assert.deepEqual(launchpadsParams({}), { params: { mode: "briefing" } });
    assert.deepEqual(launchpadsParams({ mode: "board", stage: "graduating", venue: "pumpfun", minScore: "60", limit: "5", showRisky: true, query: " dog -inu " }), {
      params: { mode: "board", stage: "graduating", venue: "pumpfun", min_score: 60, limit: 5, show_risky: true, query: "dog -inu" },
    });
    const id = "pumpfun:8JE8SbNyVeBfF5BYpEyk5zdXxUYkQjxyyh4VuiDYpump";
    assert.deepEqual(launchpadsParams({ mode: id }), { params: { mode: "token", token: id } });
    assert.deepEqual(launchpadsParams({ mode: "token", token: id }), { params: { mode: "token", token: id } });
  });
  it("refuses bad input before any call", () => {
    for (const bad of [
      { mode: "everything" }, { mode: "token" }, { mode: "token", token: "nope" }, { stage: "old" },
      { venue: "Pump Fun!" }, { minScore: "101" }, { minScore: "-1" }, { limit: "0" }, { limit: "16" },
    ]) {
      assert.ok("error" in launchpadsParams(bad), JSON.stringify(bad));
    }
  });
  it("dispatch: fails closed without auth; bad input exits 2", () => {
    const r = runCli(["launchpads", "briefing"]);
    assert.equal(r.exit, 1);
    assert.match(r.stderr, /Not authenticated/);
    const bad = runCli(["launchpads", "everything"]);
    assert.equal(bad.exit, 2);
    assert.match(bad.stderr, /Bad launchpads read: mode must be one of/);
  });
});

describe("prediction venues", () => {
  const base = { marketId: "o123", side: "yes", jevVerdict: "edge", rationale: "r" };
  it("propose-predict accepts every registry venue and nothing else", () => {
    for (const v of PREDICTION_VENUE_IDS) assert.equal(validateProposePredict({ ...base, venue: v }), null, v);
    assert.match(String(validateProposePredict({ ...base, venue: "kalshi" })), /venue must be polymarket\|opinion\|hl-hip4\|predictfun/);
  });
  it("matches the app registry (PREDICTION_VENUE_IDS) when edge sources are synced", () => {
    const src = edgeText("_shared/prediction-venue-contract.ts");
    if (!src) return;
    const block = /export const PREDICTION_VENUE_IDS[^=]*=\s*\[([\s\S]*?)\]/.exec(src)?.[1] ?? "";
    assert.deepEqual([...block.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]), [...PREDICTION_VENUE_IDS]);
  });
});

describe("on-chain perps venues in --exchange", () => {
  it("alias table matches the server's (perps-market.ts VENUE_ALIASES) when synced", () => {
    assert.equal(perpsVenueOf("HL"), "hyperliquid");
    assert.equal(perpsVenueOf("dydx-v4"), "dydx");
    assert.equal(perpsVenueOf("kucoin"), null);
    assert.equal(perpsVenueOf("toString"), null);
    const src = edgeText("_shared/perps-market.ts");
    if (!src) return;
    const block = /const VENUE_ALIASES[^=]*=\s*\{([\s\S]*?)\};/.exec(src)?.[1] ?? "";
    const server = Object.fromEntries([...block.matchAll(/"?([a-z0-9-]+)"?:\s*"([a-z]+)"/g)].map((m) => [m[1], m[2]]));
    assert.deepEqual(server, { ...PERPS_VENUE_ALIASES });
  });
  it("positions --exchange hyperliquid skips the CEX pre-check and reads the venue", async () => {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const log = console.log;
    console.log = () => {};
    try {
      await cmdPositions({ exchange: "hl", json: true, pat: "jw3_mcp_test_token" }, {
        list: async () => { throw new Error("the CEX pre-check must not run for a perps venue"); },
        call: async (tool, args) => { calls.push({ tool, args }); return { kind: "positions", venue: "hyperliquid", venues: [], onchainPerps: { positions: [] } }; },
      });
    } finally {
      console.log = log;
    }
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.tool, "read_live_datum");
    assert.equal(calls[0]!.args.exchange, "hl");
  });
  it("the no-connections hint names the perps route", () => {
    assert.match(noTargetsError(undefined), /--exchange hyperliquid\|dydx\|aster\|pacifica/);
  });
  it("market without --exchange is allowed (server default hyperliquid); still needs --pair", () => {
    const r = runCli(["market", "--pair", "BTC"]);
    assert.equal(r.exit, 1);
    assert.match(r.stderr, /Not authenticated/);
  });
});
