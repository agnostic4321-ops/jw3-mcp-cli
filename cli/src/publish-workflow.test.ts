import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// CS-06: the npm publish job holds OIDC publish rights, so its supply chain
// is pinned: SHA-pinned actions, tag-only trigger, a protected environment,
// and the pnpm lockfile cli/ actually ships (npm ci needs package-lock.json).
// dist/publish-workflow.test.js → ../../.github/workflows/publish.yml
const raw = readFileSync(new URL("../../.github/workflows/publish.yml", import.meta.url), "utf8");
// Judge the YAML, not its comments (which name what was removed).
const wf = raw.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");

describe("publish workflow (CS-06)", () => {
  it("pins every action to a 40-hex commit SHA", () => {
    const uses = [...wf.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]!);
    assert.ok(uses.length >= 3, "checkout, pnpm and node setup");
    for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
  });
  it("publishes only from cli-v* tags, inside the npm-publish environment", () => {
    assert.equal(/workflow_dispatch/.test(wf), false, "no manual dispatch");
    assert.match(wf, /tags:\s*\n\s*-\s*"cli-v\*"/);
    assert.match(wf, /^\s+environment:\s*npm-publish\s*$/m);
    assert.match(wf, /GITHUB_REF_NAME/, "tag must match the package version");
  });
  it("installs with the pnpm lockfile, never npm ci", () => {
    assert.equal(/npm ci\b/.test(wf), false);
    assert.match(wf, /pnpm install --frozen-lockfile/);
  });
  it("grants id-token only to the publish job", () => {
    const top = wf.slice(0, wf.indexOf("jobs:"));
    assert.equal(/id-token/.test(top), false);
  });
});
