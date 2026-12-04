/**
 * sync-allowlist_test — the vendored agent-chat closure stays what the
 * harness imports (C5-04). Runs the REAL scripts/sync-edge-shared.sh (with
 * JW3_AI_DIR set) and asserts edge-functions/agent-chat holds exactly the
 * four files mcp-server reaches: read-tools.ts, news-brief.ts, predictions.ts,
 * jev-gate.ts. Before C5-04 the copy loop vendored the whole directory
 * (23 files / 6,920 lines, incl. index.ts and tools.ts).
 *
 * Second case pins PV-20's failure mode: a missing source dir must fail
 * loudly (non-zero + "missing source dir"), never sync a silent partial tree.
 *
 * The app checkout is resolved from JW3_AI_DIR (falling back to the
 * $ROOT/../jw3_ai sibling the script assumes). When neither exists the sync
 * case skips WITH A PRINTED REASON (never silently); the fail-loud case needs
 * no checkout and always runs.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/sync-allowlist_test.ts
 */
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@0.224.0";
import { existsSync } from "node:fs";

const ROOT = new URL("../../", import.meta.url).pathname;
const SCRIPT = `${ROOT}scripts/sync-edge-shared.sh`;
const APP = Deno.env.get("JW3_AI_DIR") ?? `${ROOT}../jw3_ai`;
const APP_PRESENT = existsSync(`${APP}/supabase/functions/agent-chat`);
// Cycle 2: + rwa / user-profile / compare-execution (shared readers), the
// advanced-order + strategy-plan cards, and arg-validate.ts + tools.ts (the
// chat's own validateToolArgs, so MCP cards share the chat args contract)
// with launchpads.ts, which read-tools.ts and tools.ts import.
// coerce.ts: the app moved the shared number/string coercions there, and
// rwa.ts + compare-execution.ts import it.
const ALLOWLIST = [
  "advanced-orders.ts", "arg-validate.ts", "coerce.ts", "compare-execution.ts", "jev-gate.ts", "launchpads.ts",
  "news-brief.ts", "predictions.ts", "read-tools.ts", "rwa.ts", "strategy-plan.ts", "tools.ts", "user-profile.ts",
];

if (!APP_PRESENT) {
  console.log(
    `skip: no jw3_ai checkout at ${APP} — set JW3_AI_DIR to run the sync-allowlist pin`,
  );
}

async function runSync(jw3AiDir: string) {
  const out = await new Deno.Command("sh", {
    args: [SCRIPT],
    cwd: ROOT,
    env: { ...Deno.env.toObject(), JW3_AI_DIR: jw3AiDir },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return {
    code: out.code,
    output: `${dec.decode(out.stdout)}\n${dec.decode(out.stderr)}`,
  };
}

Deno.test({
  name: `agent-chat sync vendors exactly ${ALLOWLIST.join(" ")}`,
  ignore: !APP_PRESENT,
  fn: async () => {
    const res = await runSync(APP);
    assertEquals(res.code, 0, `sync failed:\n${res.output}`);
    const names = [...Deno.readDirSync(`${ROOT}edge-functions/agent-chat`)]
      .map((e) => e.name)
      .sort();
    assertEquals(names, ALLOWLIST);
    // The trimmed tree must not carry the chat entrypoints that used to ride
    // along with the full copy (they would drag the whole module graph in).
    for (const gone of ["index.ts", "execute.ts", "prompts.ts"]) {
      assert(!names.includes(gone), `agent-chat sync must not vendor ${gone}`);
    }
    // agent-jobs: the pure contract advanced-orders.ts imports, plus the
    // watch actions MCP create_watch / list_watches / cancel_watch reuse.
    const jobs = [...Deno.readDirSync(`${ROOT}edge-functions/agent-jobs`)].map((e) => e.name).sort();
    assertEquals(jobs, ["contract.ts", "watches.ts"]);
  },
});

Deno.test("sync fails loudly when JW3_AI_DIR is not a jw3_ai checkout (PV-20)", async () => {
  const res = await runSync("/nonexistent-jw3-ai-checkout");
  assert(res.code !== 0, `sync exited 0 against a missing source dir:\n${res.output}`);
  assertStringIncludes(res.output, "missing source dir");
});
