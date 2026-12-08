/**
 * `jw3 watch` (create_watch / list_watches / cancel_watch) and the 0.2.0
 * release pins: package version ↔ CHANGELOG ↔ the publish workflow's
 * `cli-v<version>` tag check.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { watchCall } from "./extra/watch.js";
import { runCli } from "../test-fixtures.js";

const ID = "11111111-2222-4333-8444-555555555555";

describe("watchCall (jw3 watch create|list|cancel)", () => {
  it("maps subcommands to the MCP watch tools", () => {
    assert.deepEqual(watchCall({ sub: "list" }), { tool: "list_watches", params: {} });
    assert.deepEqual(watchCall({ sub: "cancel", id: ID }), { tool: "cancel_watch", params: { id: ID } });
    assert.deepEqual(watchCall({ sub: "create", coin: "ETH", above: "3500", days: "3", note: " breakout ", locale: "ru", key: "k-1" }), {
      tool: "create_watch",
      params: { coin: "ETH", kind: "price_above", threshold: 3500, days: 3, note: "breakout", locale: "ru", idempotency_key: "k-1" },
    });
    assert.deepEqual(watchCall({ sub: "create", coin: "BTC", below: "90000" }), { tool: "create_watch", params: { coin: "BTC", kind: "price_below", threshold: 90000 } });
    assert.deepEqual(watchCall({ sub: "create", coin: "SOL", fundingFlip: true }), { tool: "create_watch", params: { coin: "SOL", kind: "funding_flip" } });
  });
  it("refuses bad input before any call", () => {
    for (const bad of [
      { sub: "buy" }, { sub: "cancel" }, { sub: "cancel", id: "nope" },
      { sub: "create", above: "1" }, { sub: "create", coin: "ETH" },
      { sub: "create", coin: "ETH", above: "1", below: "2" }, { sub: "create", coin: "ETH", above: "1", fundingFlip: true },
      { sub: "create", coin: "ETH", above: "-1" }, { sub: "create", coin: "ETH", above: "1e3" }, { sub: "create", coin: "ETH", above: "0" },
      { sub: "create", coin: "ETH/USD", above: "1" }, { sub: "create", coin: "ETH", above: "1", days: "0" },
      { sub: "create", coin: "ETH", above: "1", locale: "english" }, { sub: "create", coin: "ETH", above: "1", key: "bad key" },
    ]) {
      assert.ok("error" in watchCall(bad), JSON.stringify(bad));
    }
  });
  it("dispatch: fails closed without auth; bad input exits 2 with nothing sent", () => {
    for (const args of [["watch", "list"], ["watch", "create", "--coin", "ETH", "--above", "3500"], ["watch", "cancel", ID]]) {
      const r = runCli(args);
      assert.equal(r.exit, 1, args.join(" "));
      assert.match(r.stderr, /Not authenticated/);
    }
    const bad = runCli(["watch", "create", "--coin", "ETH"]);
    assert.equal(bad.exit, 2);
    assert.match(bad.stderr, /Bad watch: pass exactly one of --above PRICE, --below PRICE or --funding-flip — nothing was sent/);
  });
  it("help lists the watch commands", () => {
    const r = runCli(["--help"]);
    assert.match(r.stdout, /jw3 watch create --coin ETH/);
  });
});

describe("release 0.3.0", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  it("package version is 0.3.0 and heads the CHANGELOG", () => {
    assert.equal(pkg.version, "0.3.0");
    const log = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
    assert.match(log, new RegExp(`^## ${pkg.version.replace(/\./g, "\\.")} `, "m"));
    assert.equal(log.indexOf(`## ${pkg.version}`), log.indexOf("## "), "the newest entry is first");
    assert.match(readFileSync(new URL("../../README.md", import.meta.url), "utf8").split("\n")[0]!, new RegExp(`\\(v${pkg.version.replace(/\./g, "\\.")}\\)`));
  });
  it("the publish workflow's tag check passes for tag cli-v0.3.0 (and refuses others)", () => {
    const wf = readFileSync(new URL("../../../.github/workflows/publish.yml", import.meta.url), "utf8");
    const step = /- name: Tag must match cli\/package\.json version\n\s+run: \|\n([\s\S]*?)\n\s+- run:/.exec(wf)?.[1];
    assert.ok(step, "found the tag-check step");
    const script = step!.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
    const cwd = new URL("../../", import.meta.url);
    const run = (tag: string) => {
      try {
        execFileSync("sh", ["-c", script], { cwd, env: { ...process.env, GITHUB_REF_NAME: tag }, stdio: "pipe" });
        return 0;
      } catch (e) {
        return (e as { status?: number }).status ?? 1;
      }
    };
    assert.equal(run("cli-v0.3.0"), 0);
    assert.notEqual(run("cli-v0.2.0"), 0);
  });
});
