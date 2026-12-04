// A global npm install runs the CLI through a bin SYMLINK. The entry guard
// must follow it, or every installed `jw3` command exits silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const entry = join(dirname(fileURLToPath(import.meta.url)), "index.js");
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;

test("runs when invoked through a bin symlink (npm -g layout)", () => {
  const dir = mkdtempSync(join(tmpdir(), "jw3-bin-"));
  const link = join(dir, "jw3");
  symlinkSync(entry, link);
  const out = execFileSync(process.execPath, [link, "help"], { encoding: "utf8" });
  assert.match(out, /JW3\.ai command line/);
});

test("--version, -v and version print the package version", () => {
  for (const flag of ["--version", "-v", "version"]) {
    const out = execFileSync(process.execPath, [entry, flag], { encoding: "utf8" }).trim();
    assert.equal(out, version);
  }
});
