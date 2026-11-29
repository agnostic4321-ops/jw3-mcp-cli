// plan-limits_test — harness-token plan caps (PLANS_MODE=enforce only).
import { assertEquals, assertMatch } from "jsr:@std/assert@0.224.0";
import { patPlanRefusal, patPlanVerdict } from "./plan-limits.ts";
import { PLAN_LIMITS, PLAN_TIERS } from "../_shared/plans-contract.ts";

Deno.test("patPlanVerdict: scope ceiling and token count come from PLAN_LIMITS", () => {
  for (const tier of PLAN_TIERS) {
    const lim = PLAN_LIMITS[tier];
    assertEquals(patPlanVerdict(tier, 0, ["mcp:read", lim.patScope]), null, tier);
    assertEquals(patPlanVerdict(tier, lim.patMax - 1, ["mcp:read"]), null, tier);
    assertMatch(patPlanVerdict(tier, lim.patMax, ["mcp:read"]) ?? "", /^plan: .*active harness token/, tier);
  }
  assertMatch(patPlanVerdict("free", 0, ["mcp:read", "trade:propose"]) ?? "", /^plan: the free plan allows harness tokens up to mcp:read; trade:propose/);
  assertMatch(patPlanVerdict("pro", 0, ["mcp:read", "trade:execute"]) ?? "", /up to trade:propose; trade:execute/);
  assertEquals(patPlanVerdict("elite", 4, ["mcp:read", "trade:propose", "trade:execute"]), null);
});

type Row = { id: string; expires_at: string | null };
function fakeAdmin(tier: string, rows: Row[] | null) {
  const calls: string[] = [];
  const admin = {
    rpc: (fn: string) => {
      calls.push(`rpc:${fn}`);
      return Promise.resolve({ data: { tier }, error: null });
    },
    from: (table: string) => {
      calls.push(`from:${table}`);
      const q = {
        select: () => q,
        eq: () => q,
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          Promise.resolve(rows == null ? { data: null, error: { message: "down" } } : { data: rows, error: null }).then(res, rej),
      };
      return q;
    },
  };
  return { admin: admin as unknown as Parameters<typeof patPlanRefusal>[0], calls };
}

let seq = 0;
const uid = () => `plan-u-${++seq}`;
const NOW = Date.parse("2026-12-01T00:00:00Z");
const live = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, expires_at: null }));

Deno.test("patPlanRefusal: off is today's behaviour (no reads at all)", async () => {
  const f = fakeAdmin("free", live(9));
  assertEquals(await patPlanRefusal(f.admin, uid(), ["mcp:read", "trade:execute"], "off", NOW), null);
  assertEquals(f.calls, []);
});

Deno.test("patPlanRefusal: shadow logs and mints anyway", async () => {
  const f = fakeAdmin("free", live(3));
  assertEquals(await patPlanRefusal(f.admin, uid(), ["mcp:read", "trade:execute"], "shadow", NOW), null);
  assertEquals(await patPlanRefusal(fakeAdmin("free", null).admin, uid(), ["mcp:read"], "shadow", NOW), null);
});

Deno.test("patPlanRefusal: enforce counts only live tokens and checks the scope", async () => {
  const expired = { id: "old", expires_at: new Date(NOW - 1000).toISOString() };
  assertEquals(await patPlanRefusal(fakeAdmin("free", [expired]).admin, uid(), ["mcp:read"], "enforce", NOW), null);
  assertMatch(await patPlanRefusal(fakeAdmin("free", live(1)).admin, uid(), ["mcp:read"], "enforce", NOW) ?? "", /allows 1 active harness token \(you have 1\)/);
  assertMatch(await patPlanRefusal(fakeAdmin("free", []).admin, uid(), ["mcp:read", "trade:propose"], "enforce", NOW) ?? "", /up to mcp:read/);
  assertEquals(await patPlanRefusal(fakeAdmin("whale", live(9)).admin, uid(), ["mcp:read", "trade:execute"], "enforce", NOW), null);
  assertMatch(await patPlanRefusal(fakeAdmin("whale", live(10)).admin, uid(), ["mcp:read"], "enforce", NOW) ?? "", /allows 10 active/);
});

Deno.test("patPlanRefusal: enforce fails closed when the token count is unreadable", async () => {
  assertMatch(await patPlanRefusal(fakeAdmin("whale", null).admin, uid(), ["mcp:read"], "enforce", NOW) ?? "", /^plan: could not verify/);
});

Deno.test("token create + OAuth approve both run the plan check", async () => {
  const token = await Deno.readTextFile(new URL("./token.ts", import.meta.url));
  const oauth = await Deno.readTextFile(new URL("./oauth.ts", import.meta.url));
  assertMatch(token, /patPlanRefusal\(admin, userId, scopes\)/);
  assertMatch(oauth, /patPlanRefusal\(admin, auth\.userId, scopes\)/);
});

Deno.test("CS-05: PLANS_MODE is read like the app (trim + lowercase via plansModeFromEnv)", async () => {
  const prev = Deno.env.get("PLANS_MODE");
  try {
    for (const raw of ["enforce\n", " Enforce ", "ENFORCE"]) {
      Deno.env.set("PLANS_MODE", raw);
      // Default mode argument = the env: a free user over the cap is refused, not silently "off".
      assertMatch(await patPlanRefusal(fakeAdmin("free", live(1)).admin, uid(), ["mcp:read"]) ?? "", /allows 1 active harness token/, JSON.stringify(raw));
    }
  } finally {
    if (prev === undefined) Deno.env.delete("PLANS_MODE");
    else Deno.env.set("PLANS_MODE", prev);
  }
});

Deno.test("CS-05: no harness file parses the raw PLANS_MODE env (one reader: plansModeFromEnv)", async () => {
  for (const f of ["./plan-limits.ts", "../mcp-server/index.ts", "../mcp-server/chat-cards.ts"]) {
    const src = await Deno.readTextFile(new URL(f, import.meta.url));
    assertEquals(/parsePlansMode\(\s*Deno\.env/.test(src), false, f);
  }
});
