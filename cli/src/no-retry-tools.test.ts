/**
 * SITECLI-07 — tools that CREATE something server-side (approval cards,
 * watches) are never auto-retried on 5xx / timeout: the server may already
 * have inserted the row, and a blind re-send makes a second approvable card
 * (a swap approved twice) or a second watch (counts toward the plan cap).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { callTool } from "./mcp.js";
import { CARD_TOOLS } from "./commands/extra/propose-card.js";

async function hitsOn502(tool: string): Promise<number> {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.writeHead(502, { "Content-Type": "text/plain" }).end("bad gateway");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    await assert.rejects(callTool(tool, {}, "pat-test", `http://127.0.0.1:${port}/mcp`));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  return hits;
}

describe("SITECLI-07: create-type tools are sent once", () => {
  for (const tool of [...new Set(Object.values(CARD_TOOLS))]) {
    it(`${tool} is not re-sent after a 502`, async () => {
      assert.equal(await hitsOn502(tool), 1);
    });
  }
  for (const tool of ["create_watch", "cancel_watch", "propose_ton_liquidity", "propose_ton_farm", "apply_strategy"]) {
    it(`${tool} is not re-sent after a 502`, async () => {
      assert.equal(await hitsOn502(tool), 1);
    });
  }
  it("reads still retry (control)", async () => {
    assert.equal(await hitsOn502("list_watches"), 3);
    assert.equal(await hitsOn502("read_ton_defi"), 3);
  });
});
