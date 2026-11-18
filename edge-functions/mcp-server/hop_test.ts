// MCP-SHIP3 item (2) — the internal hop (`x-jw3-hop`) from `mcp-server`.
//
// The relay that gates countries reads `cf-connecting-ip`. A call that starts on
// JW3's own edge reaches `cex-proxy` from a Supabase/AWS egress address, so the
// CLI's entries were judged on the FUNCTION's region (W0B-VKS8: okx+gateio from
// Mumbai, bitget+gateio from Frankfurt). W0B-FIX9 shipped the signed hop and the
// relay side of it; this file pins the `mcp-server` half:
//
//   * the published INTERNAL-HOP SPEC v1 vector still reproduces from the
//     synced `_shared/internal-hop.ts` (byte-for-byte, 188 chars, sha256
//     5feb4539…), so the emitter and the verifier cannot drift;
//   * EVERY `callEdge` invocation sends a hop for a gated callee whose `ip` is
//     mcp-server's inbound `cf-connecting-ip` (chain rule b), whose `sub` is the
//     authenticated user and whose `target` is the callee slug;
//   * a client-supplied `x-jw3-hop` on the INBOUND MCP request is never
//     propagated (it cannot be valid, and it is not trusted if it looks valid);
//   * no hop rides a callee that does not gate, and none rides `x-forwarded-for`;
//   * a source pin: every call site passes the hop, so a new tool cannot be
//     added without one.
//
// Run: deno test --allow-all edge-functions/mcp-server/hop_test.ts
import { strict as assert } from "node:assert";
import { sha256Hex } from "../_shared/hmac-sha256.ts";
import {
  GATED_FUNCTIONS,
  HOP_HEADER,
  type HopIdentity,
  outboundHopHeader,
  signInternalHop,
  verifyInternalHop,
} from "../_shared/internal-hop.ts";
import { callEdge, hopFor, hopHeadersFor } from "./tools.ts";

const USER = "00000000-0000-0000-0000-000000000001";
const OTHER = "11111111-1111-4111-8111-111111111111";
const SERVICE_KEY = "test-service-role-key";
const CLIENT_IP = "203.0.113.7";

// The hop key is derived from the function's own service-role secret
// (`hopKeyBytes`), so the emitter needs it in the environment exactly as the
// deployed function has it. Without a key NOTHING is minted (fail-closed), which
// is why every assertion below would otherwise see an empty header.
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);

/** The inbound MCP request as the platform delivers it: the CLI's own address. */
function inbound(over: { ip?: string | null; hop?: string; authorization?: string } = {}): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: over.authorization ?? `Bearer jw3_mcp_fixture`,
  };
  if (over.ip !== null) headers["cf-connecting-ip"] = over.ip ?? CLIENT_IP;
  if (over.hop) headers[HOP_HEADER] = over.hop;
  return new Request("https://nzhbfeahymmyqerzjgbt.supabase.co/functions/v1/mcp-server", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
  });
}

type Sent = { url: string; headers: Record<string, string>; body: string };

/** Run `fn` with `fetch` stubbed; return every request it made. */
async function capture(fn: () => Promise<unknown>): Promise<Sent[]> {
  const original = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    const h = new Headers(init?.headers as HeadersInit | undefined);
    h.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    sent.push({ url, headers, body: String(init?.body ?? "") });
    return Promise.resolve(Response.json({ ok: true }));
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return sent;
}

/** The hop a request carried, verified the way the callee verifies it. */
function verified(
  sent: Sent,
  target: string,
  identity: HopIdentity,
): { ip: string | null; sub: string } {
  const header = sent.headers[HOP_HEADER];
  assert.ok(header, `no ${HOP_HEADER} on the wire to ${sent.url}`);
  const verdict = verifyInternalHop(header, { target, identity, serviceKey: SERVICE_KEY, now: Math.floor(Date.now() / 1000) });
  assert.ok(verdict.ok, `the callee must accept it (${verdict.ok ? "" : verdict.reason})`);
  return { ip: verdict.ip, sub: verdict.sub };
}

// ── (1) the published vector ────────────────────────────────────────────────

Deno.test("hop: the synced module still reproduces the published INTERNAL-HOP SPEC v1 vector", () => {
  const header = signInternalHop(
    { v: 1, sub: USER, ts: 1763380800, ip: CLIENT_IP, target: "cex-proxy" },
    SERVICE_KEY,
  );
  assert.ok(header, "signInternalHop must mint with a key");
  assert.equal(header.length, 188, "the spec pins 188 characters");
  assert.equal(sha256Hex(new TextEncoder().encode(header)), "5feb4539ed5470efff20ea1b2c80cc91f93433e1f0b5fbaf21f6c10609858e7d");
});

// ── (2) every callEdge sends the hop (chain rule b) ─────────────────────────

Deno.test("hop: callEdge sends the user's own address to a gated callee", async () => {
  const req = inbound();
  const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer jw3_mcp_fixture", "cex-proxy", { action: "ticker" }, 1000, hopFor(req, USER, true)));
  assert.equal(sent.length, 1);
  const hop = verified(sent[0]!, "cex-proxy", { kind: "pat", sub: USER });
  assert.equal(hop.ip, CLIENT_IP, "chain rule (b): the CLI user's cf-connecting-ip");
  assert.equal(hop.sub, USER, "the hop names the authenticated user");
});

Deno.test("hop: a PAT caller and a JWT caller both mint (the callee re-resolves each)", async () => {
  for (const viaPat of [true, false]) {
    const req = inbound();
    const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer t", "cex-proxy", {}, 1000, hopFor(req, USER, viaPat)));
    verified(sent[0]!, "cex-proxy", viaPat ? { kind: "pat", sub: USER } : { kind: "jwt", sub: USER });
  }
});

Deno.test("hop: no hop rides a callee that does not gate", async () => {
  const req = inbound();
  for (const slug of ["diary-day", "daily-brief", "jev-analyze", "mcp-server"]) {
    const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer t", slug, {}, 1000, hopFor(req, USER, true)));
    assert.equal(sent[0]!.headers[HOP_HEADER], undefined, `${slug} is not gated: no hop may ride it`);
  }
});

// ── (2b) no emitter mints for THIS function (VKS3-F7) ───────────────────────

/**
 * VKS3-F7: `outboundHopHeader` verifies an inbound hop against the INBOUND
 * request's own slug (chain rule (a)), so a hop minted for `target:"mcp-server"`
 * would be propagated with its `ip` — and `ip:null` included. Only a key holder
 * can craft one (minting needs the service key and this function is not in
 * `GATED_FUNCTIONS`), but rule (a) must not be reachable from anything mcp-server
 * itself emits. Pin both halves: the emitter REFUSES this slug, and no module
 * hands it a literal target.
 */
Deno.test("hop: nothing in mcp-server mints a hop for target 'mcp-server'", () => {
  const req = inbound();

  // A positive control first: with the same key and subject, a GATED callee DOES
  // mint — so the empty result below is a refusal, not a broken fixture.
  assert.notDeepEqual(hopHeadersFor(hopFor(req, USER, true), "cex-proxy"), {}, "the fixture must be able to mint at all");

  for (const viaPat of [true, false]) {
    assert.deepEqual(
      hopHeadersFor(hopFor(req, USER, viaPat), "mcp-server"),
      {},
      "the emitter must never mint a hop whose target is this function (chain rule (a) stays unreachable)",
    );
  }
  assert.equal(
    GATED_FUNCTIONS.includes("mcp-server"),
    false,
    "mcp-server must not be a gated slug: nothing would verify a self-targeted hop",
  );

  // The target is the CALLEE SLUG AT THE CALL SITE, never a constant: the one
  // minting helper takes it as a parameter equal to `callEdge`'s `slug`.
  const tools = Deno.readTextFileSync(new URL("./tools.ts", import.meta.url));
  assert.match(
    tools,
    /return outboundHopHeader\(hop\.req, \{\s*\n\s*target,/,
    "hopHeadersFor must pass its own `target` argument to the emitter, never a literal slug",
  );
  for (const file of sourceFiles()) {
    const src = Deno.readTextFileSync(new URL(`./${file}`, import.meta.url));
    assert.doesNotMatch(
      src,
      /(?:target:\s*|hopHeadersFor\([^)]*|hopFor\([^)]*)"mcp-server"/,
      `${file}: a hop is minted with the literal target "mcp-server" — this function never gates, so nothing may`,
    );
    assert.doesNotMatch(src, /signInternalHop\(/, `${file}: no mcp-server module may sign a hop itself`);
  }
});

// ── (3) a client-supplied hop is never propagated ───────────────────────────

Deno.test("hop: a client-sent x-jw3-hop on the inbound MCP request is NOT propagated", async () => {
  // A hop minted for THIS user and target `mcp-server` — the strongest shape an
  // attacker could assemble if he knew the key. It still must not be trusted:
  // `mcp-server` re-mints from `cf-connecting-ip`, and the claim it carries
  // (here a CH address) must never reach the callee.
  const forged = signInternalHop({ v: 1, sub: USER, ts: Math.floor(Date.now() / 1000), ip: "5.9.1.1", target: "cex-proxy" }, SERVICE_KEY) ?? "";
  const req = inbound({ hop: forged });
  const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer t", "cex-proxy", {}, 1000, hopFor(req, USER, true)));
  const hop = verified(sent[0]!, "cex-proxy", { kind: "pat", sub: USER });
  assert.equal(hop.ip, CLIENT_IP, "the emitted ip is the CLI's own address, never the inbound header's claim");
});

Deno.test("hop: an unsigned/garbage inbound hop changes nothing either", async () => {
  for (const junk of ["", "abc", "a.b", "Bearer x"]) {
    const req = inbound({ hop: junk });
    const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer t", "cex-proxy", {}, 1000, hopFor(req, USER, true)));
    const hop = verified(sent[0]!, "cex-proxy", { kind: "pat", sub: USER });
    assert.equal(hop.ip, CLIENT_IP, `junk "${junk}" must not displace the real address`);
  }
});

Deno.test("hop: x-forwarded-for is never read (only cf-connecting-ip is a client address)", async () => {
  const req = new Request("https://nzhbfeahymmyqerzjgbt.supabase.co/functions/v1/mcp-server", {
    method: "POST",
    headers: {
      Authorization: "Bearer jw3_mcp_fixture",
      "cf-connecting-ip": CLIENT_IP,
      "x-forwarded-for": "8.8.8.8, 1.1.1.1",
      "x-real-ip": "5.9.1.1",
      "cf-ipcountry": "CH",
    },
  });
  const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer t", "cex-proxy", {}, 1000, hopFor(req, USER, true)));
  const hop = verified(sent[0]!, "cex-proxy", { kind: "pat", sub: USER });
  assert.equal(hop.ip, CLIENT_IP, "no forwarded/geo header may become the hop's address");
});

Deno.test("hop: no client address at all → the hop carries ip null (unknown, not a guess)", async () => {
  const req = inbound({ ip: null });
  const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer t", "cex-proxy", {}, 1000, hopFor(req, USER, true)));
  const hop = verified(sent[0]!, "cex-proxy", { kind: "pat", sub: USER });
  assert.equal(hop.ip, null, "unresolvable → null (allowed-and-recorded), never a made-up country");
});

Deno.test("hop: a header that cannot be verified by the callee is still only an ip claim for THIS user", async () => {
  const req = inbound();
  const sent = await capture(() => callEdge("https://x.supabase.co", "Bearer t", "cex-proxy", {}, 1000, hopFor(req, USER, true)));
  // Same header, verified against ANOTHER user's identity: the callee ignores it.
  const verdict = verifyInternalHop(sent[0]!.headers[HOP_HEADER]!, {
    target: "cex-proxy", identity: { kind: "pat", sub: OTHER }, serviceKey: SERVICE_KEY,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.ok === false ? verdict.reason : "", "subject");
});

// ── (4) the source pins ─────────────────────────────────────────────────────

/**
 * Every non-test `.ts` module in this function — DISCOVERED, never listed.
 *
 * The pin this replaces named three files by hand and asserted `>= 20`, so it
 * reported "20/20" while `reserve.ts` shipped three un-hopped `callEdge` calls
 * (VKS3-F1: the real count was 20/23). A hand-written list cannot see a module
 * that did not exist when it was written, and an open-ended `>=` cannot notice
 * one that was added. Discovery plus an exact count can.
 */
function sourceFiles(): string[] {
  const files = [...Deno.readDirSync(new URL("./", import.meta.url))]
    .filter((e) => e.isFile && e.name.endsWith(".ts") && !e.name.endsWith("_test.ts"))
    .map((e) => e.name)
    .sort();
  // The discovery itself is load-bearing: if it saw nothing, the pin would pass
  // vacuously, so assert it sees the modules that MUST be there.
  for (const must of ["tools.ts", "index.ts", "execute.ts", "daily-prep.ts", "reserve.ts"]) {
    assert.ok(files.includes(must), `source discovery missed ${must} — the pin would be vacuous`);
  }
  return files;
}

/** Every `callEdge(` invocation's text, from one module. */
function callSites(file: string): string[] {
  const src = Deno.readTextFileSync(new URL(`./${file}`, import.meta.url));
  const out: string[] = [];
  let at = src.indexOf("callEdge(");
  while (at >= 0) {
    // Skip the definition and the type member.
    const lineStart = src.lastIndexOf("\n", at) + 1;
    const line = src.slice(lineStart, src.indexOf("\n", at));
    if (!line.includes("function") && !line.includes("callEdge:") && !line.includes("import")) {
      let depth = 0;
      let i = at + "callEdge".length;
      for (; i < src.length; i++) {
        if (src[i] === "(") depth += 1;
        else if (src[i] === ")") { depth -= 1; if (depth === 0) break; }
      }
      out.push(src.slice(at, i + 1));
    }
    at = src.indexOf("callEdge(", at + 1);
  }
  return out;
}

Deno.test("hop: EVERY callEdge invocation in EVERY non-test module passes the hop", () => {
  const perFile: Record<string, number> = {};
  const calls: Array<{ file: string; call: string }> = [];
  for (const file of sourceFiles()) {
    for (const call of callSites(file)) {
      perFile[file] = (perFile[file] ?? 0) + 1;
      calls.push({ file, call });
    }
  }
  // 22 invocations on this head: index.ts 11, daily-prep.ts 5, execute.ts 4,
  // reserve.ts 2. A NEW call site (hopped or not) changes this count, so the
  // developer must come here and say so deliberately. S4a-2 took reserve.ts
  // from 3 to 2: the two transfer legs now share ONE `sendLeg` helper, which
  // is what lets leg 1's failure stop before leg 2 — the count moved DOWN by
  // design, not by a site losing its hop.
  assert.deepEqual(
    perFile,
    { "index.ts": 11, "daily-prep.ts": 5, "execute.ts": 4, "reserve.ts": 2 },
    `callEdge sites moved: ${JSON.stringify(perFile)} — update this pin deliberately if a new tool is intended`,
  );
  assert.equal(calls.length, 22, `expected exactly 22 callEdge invocations, found ${calls.length}`);
  for (const { file, call } of calls) {
    assert.match(
      call,
      /,\s*hop\s*\)$/,
      `${file}: a callEdge invocation does not pass the hop — every site must:\n${call}`,
    );
    assert.doesNotMatch(call, /,\s*null\s*\)$/, `${file}: a production site passes null instead of the request's hop`);
  }
});

Deno.test("hop: the ReadDeps binder is wired so the shared prediction legs carry it too", () => {
  const src = Deno.readTextFileSync(new URL("./index.ts", import.meta.url));
  assert.match(src, /hopHeaders:\s*\(target: string\)\s*=>\s*hopHeadersFor\(hop, target\)/, "readDeps must expose hopHeaders(target) bound to THIS request");
  assert.match(src, /const hop = hopFor\(req, userId, viaPat\);/, "one binder per request, built where auth resolved the user");
});

Deno.test("hop: exactly ONE module mints (tools.ts) — no handler signs its own hop", () => {
  const files = ["index.ts", "execute.ts", "daily-prep.ts", "reserve.ts", "proposal-store.ts", "onchain-reads.ts", "close-size.ts", "strict-decimal.ts"];
  const importers: string[] = [];
  for (const f of files) {
    const src = Deno.readTextFileSync(new URL(`./${f}`, import.meta.url));
    if (src.includes("_shared/internal-hop.ts")) importers.push(f);
    assert.doesNotMatch(src, /signInternalHop\(/, `${f} must not sign a hop itself`);
  }
  assert.deepEqual(importers, [], "only tools.ts imports the hop module directly");
  const tools = Deno.readTextFileSync(new URL("./tools.ts", import.meta.url));
  assert.match(tools, /import \{ outboundHopHeader \} from "\.\.\/_shared\/internal-hop\.ts";/);
});
