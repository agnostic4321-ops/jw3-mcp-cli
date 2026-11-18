/**
 * X4 (VKS5-F3) — NO CLI PATH RE-SENDS AN ENTRY OR A RESERVE TRANSFER ON ITS OWN.
 *
 * The defect this pins was a RETRY PATH: runLive re-sent an entry after a venue
 * leverage-cap refusal (fresh idempotency key, silently lowered leverage), and
 * a reserve sweep must never send a second transfer on its own either.
 *
 * Behavioural cells live in commands/live.test.ts (one send per failure kind);
 * this file keeps the STRUCTURE that makes the property hold, so a future
 * edit that reintroduces a re-send fails here even before it fails a cell:
 *   * the entry is sent from exactly ONE place (a re-send needs a second call);
 *   * the reserve sweep command has one call per branch and no loop;
 *   * the write transport never auto-retries a fund-moving tool.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Works both from src/ (ts) and dist/ (compiled js) layouts. */
function readSource(rel: string): string {
  const candidates = [join(here, rel), join(here, "..", "src", rel)];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return readFileSync(p, "utf8");
    } catch {
      // try next
    }
  }
  throw new Error(`no-resend guard: cannot locate source for ${rel}`);
}

describe("X4: no CLI path re-sends an entry or a reserve transfer on its own", () => {
  it("runLive sends the entry from exactly ONE place — a re-send needs a second call", () => {
    const live = readSource("commands/live.ts");
    const refs = live.match(/placeOrder/g) ?? [];
    assert.equal(
      refs.length,
      2,
      `placeOrder must be defined once and called once (found ${refs.length} references) — a second call site is a re-send`,
    );
    const calls = live.match(/await placeOrder\(\);/g) ?? [];
    assert.equal(calls.length, 1, `the entry send must exist exactly once: ${calls.length}`);
  });

  it("the live path decides execute_trade exactly once", () => {
    const live = readSource("commands/live.ts");
    const exec = live.match(/decide\("execute_trade"/g) ?? [];
    assert.equal(exec.length, 1, `execute_trade must be decided once (found ${exec.length})`);
  });

  it("the reserve sweep command sends at most one reserve_sweep call per branch, with no loop", () => {
    const reserve = readSource("commands/reserve.ts");
    const calls = reserve.match(/await callTool\("reserve_sweep"/g) ?? [];
    assert.equal(calls.length, 2, `one dry-run call + one live call, never a loop: ${calls.length}`);
    assert.doesNotMatch(reserve, /\bfor\s*\(|\bwhile\s*\(/, "no loop may wrap the sweep");
  });

  it("the write transport never auto-retries a fund-moving tool", () => {
    const mcp = readSource("mcp.ts");
    const start = mcp.indexOf("NO_RETRY_TOOLS");
    const list = mcp.slice(start, mcp.indexOf("]", start));
    for (const tool of ["execute_trade", "close_position", "set_exits", "cancel_order", "reserve_sweep"]) {
      assert.match(list, new RegExp(`"${tool}"`), `${tool} must be in NO_RETRY_TOOLS`);
    }
    assert.match(mcp, /const attempts = NO_RETRY_TOOLS\.has\(name\) \? 1 : 3;/);
  });
});
