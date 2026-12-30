// plan-limits_test — harness-token limits under the free terminal model.
import { assertEquals, assertMatch } from "jsr:@std/assert@0.224.0";
import { patPlanRefusal } from "./plan-limits.ts";

Deno.test("patPlanRefusal: free terminal allows any valid scope without tier caps", async () => {
  const admin = {} as Parameters<typeof patPlanRefusal>[0];
  assertEquals(await patPlanRefusal(admin, "user-1", ["mcp:read"]), null);
  assertEquals(await patPlanRefusal(admin, "user-1", ["mcp:read", "trade:propose", "trade:execute"]), null);
});

Deno.test("token create + OAuth approve keep their patPlanRefusal call sites", async () => {
  const token = await Deno.readTextFile(new URL("./token.ts", import.meta.url));
  const oauth = await Deno.readTextFile(new URL("./oauth.ts", import.meta.url));
  assertMatch(token, /patPlanRefusal\(admin, userId, scopes\)/);
  assertMatch(oauth, /patPlanRefusal\(admin, auth\.userId, scopes\)/);
});
