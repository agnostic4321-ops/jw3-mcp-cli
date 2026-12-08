import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorizeUrl, base64url, browserOpener, openBrowser, parseCallback, pkcePair } from "./browser-auth.js";

describe("pkce", () => {
  it("matches the RFC 7636 vector", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    assert.equal(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
  it("generates verifiers with 256 bits of entropy", () => {
    const a = pkcePair();
    const b = pkcePair();
    assert.notEqual(a.verifier, b.verifier);
    assert.equal(Buffer.from(a.verifier.replaceAll("-", "+").replaceAll("_", "/"), "base64").length, 32);
  });
});

describe("parseCallback", () => {
  it("accepts code with matching state", () => {
    assert.deepEqual(parseCallback({ code: "jw3code_x", state: "s1" }, "s1"), { code: "jw3code_x" });
  });
  it("rejects state mismatch (CSRF)", () => {
    const r = parseCallback({ code: "x", state: "evil" }, "s1") as { invalid: string };
    assert.match(r.invalid, /state mismatch/);
  });
  it("surfaces provider denial", () => {
    assert.deepEqual(parseCallback({ error: "access_denied", state: "s1" }, "s1"), {
      oauthError: "access_denied",
    });
  });
  it("rejects code-less callbacks", () => {
    const r = parseCallback({ state: "s1" }, "s1") as { invalid: string };
    assert.match(r.invalid, /no code/);
  });
});

describe("authorizeUrl", () => {
  it("carries PKCE + state to the public endpoint", () => {
    const u = authorizeUrl({
      clientId: "jw3cli_x",
      redirectUri: "http://127.0.0.1:9/callback",
      challenge: "ch",
      state: "st",
      scope: "mcp:read",
    });
    assert.ok(u.startsWith("https://www.jw3.ai/mcp/authorize?"));
    for (const part of ["client_id=jw3cli_x", "code_challenge=ch", "code_challenge_method=S256", "state=st"]) {
      assert.ok(u.includes(part), part);
    }
  });
});

describe("openBrowser (SITECLI-02)", () => {
  it("picks an opener that is a real executable on every platform (win32 'start' is a cmd builtin)", () => {
    assert.deepEqual(browserOpener("darwin", "https://x/y?a=1&b=2"), { cmd: "open", args: ["https://x/y?a=1&b=2"] });
    assert.deepEqual(browserOpener("linux", "https://x/y?a=1&b=2"), { cmd: "xdg-open", args: ["https://x/y?a=1&b=2"] });
    const win = browserOpener("win32", "https://x/y?a=1&b=2");
    assert.notEqual(win.cmd, "start");
    // No cmd.exe in the path: `&` in the query would split the command line.
    assert.notEqual(win.cmd.toLowerCase(), "cmd");
    assert.ok(win.args.includes("https://x/y?a=1&b=2"));
  });

  it("a missing opener does not crash the process; it prints the URL to open by hand", async () => {
    const lines: string[] = [];
    const opened = await openBrowser("https://www.jw3.ai/mcp/authorize?x=1", {
      opener: { cmd: "jw3-definitely-missing-opener", args: ["https://www.jw3.ai/mcp/authorize?x=1"] },
      log: (s: string) => lines.push(s),
    });
    assert.equal(opened, false);
    assert.ok(lines.some((l) => l.includes("https://www.jw3.ai/mcp/authorize?x=1")), lines.join("\n"));
  });
});
