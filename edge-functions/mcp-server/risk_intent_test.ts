/**
 * risk_intent_test — the MCP's VENDORED `_shared/risk-gate.ts` must carry
 * SHIP9's FIX-1/FIX-2: an exit or a cancel passes a risk row it cannot read.
 *
 * The harness vendors `_shared` from the jw3_ai production tree
 * (`scripts/sync-edge-shared.sh`), so this file is the pin that the vendored
 * copy keeps the D4 property end to end:
 *
 *  - the non-entry return sits ABOVE `loadRiskLimits`, so a DB outage can
 *    never TRAP a close (a close needing the row could only ever be refused
 *    by it);
 *  - an ENTRY on the same unreadable row still fails closed;
 *  - an unrecognised intent fails closed BEFORE any read.
 *
 * Before the S4a-1 re-sync the vendored copy had no `intent` field at all, so
 * every call below was judged as an entry and the exit cases failed.
 */
import { strict as assert } from "node:assert";
import { checkGate } from "../_shared/risk-gate.ts";

type Read = { table: string; op: "select" | "insert" };

/** Every risk_limits read fails: `data` is null and the insert is denied too. */
function unreadableAdmin() {
  const reads: Read[] = [];
  const chain = (data: unknown, error: unknown = { message: "relation unavailable" }) => {
    const self: Record<string, unknown> = { data, error, count: null };
    for (const m of ["select", "eq", "limit", "maybeSingle", "single", "order", "filter"]) {
      self[m] = (..._a: unknown[]) => self;
    }
    return self;
  };
  const admin = {
    reads,
    from(table: string) {
      return {
        select: (..._a: unknown[]) => {
          reads.push({ table, op: "select" });
          return chain(null);
        },
        insert: (..._a: unknown[]) => {
          reads.push({ table, op: "insert" });
          return chain(null);
        },
      };
    },
  };
  return admin;
}

const ENTRY = { pair: "BTC/USDT", notionalUsd: 100 };

Deno.test("risk-gate: an EXIT passes an unreadable risk_limits row — without reading it", async () => {
  const admin = unreadableAdmin();
  const res = await checkGate(admin as never, "u1", { ...ENTRY, intent: "exit" });
  assert.equal(res.ok, true, `an exit must never be trapped by the row it cannot read: ${res.reason}`);
  assert.equal(admin.reads.length, 0, `FIX-1 returns above loadRiskLimits — reads: ${JSON.stringify(admin.reads)}`);
});

Deno.test("risk-gate: a CANCEL passes an unreadable risk_limits row — without reading it", async () => {
  const admin = unreadableAdmin();
  const res = await checkGate(admin as never, "u1", { ...ENTRY, intent: "cancel" });
  assert.equal(res.ok, true, `a cancel moves no risk and must never be gated: ${res.reason}`);
  assert.equal(admin.reads.length, 0, `a cancel must not read the row: ${JSON.stringify(admin.reads)}`);
});

Deno.test("risk-gate: an ENTRY still fails closed on the same unreadable row", async () => {
  const admin = unreadableAdmin();
  const res = await checkGate(admin as never, "u1", { ...ENTRY, intent: "entry" });
  assert.equal(res.ok, false, "an entry must keep the fail-closed refusal");
  assert.match(String(res.reason), /Risk limits unavailable/, `entry reason: ${res.reason}`);
  assert.ok(admin.reads.length > 0, "an entry must actually attempt the read");
});

Deno.test("risk-gate: an ABSENT intent is an entry (the pre-D4 default), same refusal", async () => {
  const admin = unreadableAdmin();
  const res = await checkGate(admin as never, "u1", ENTRY);
  assert.equal(res.ok, false, "omitting the intent must not exempt an entry");
  assert.match(String(res.reason), /Risk limits unavailable/);
});

Deno.test("risk-gate: an UNKNOWN intent fails closed before any read", async () => {
  const admin = unreadableAdmin();
  const res = await checkGate(admin as never, "u1", { ...ENTRY, intent: "exit " as never });
  assert.equal(res.ok, false, "a typo must never be read as an exit (that would let an opener bypass the switch)");
  assert.match(String(res.reason), /Unknown order intent/, `reason: ${res.reason}`);
  assert.equal(admin.reads.length, 0, "an unknown intent must decide before any read");
});
