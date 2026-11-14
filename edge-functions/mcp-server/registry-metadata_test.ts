/**
 * registry-metadata_test — one server version, two files (C5-20).
 *
 * server.json is the MCP registry metadata; MCP_SERVER_INFO (tools.ts) is the
 * wire identity the `initialize` handshake returns and tools_test.ts pins.
 * They had drifted: the registry file said 0.1.1 while the wire said 1.0.0,
 * so a registry-driven client and a probing client disagreed about the server
 * they were talking to. The registry file follows the wire identity.
 *
 * Run: deno test --allow-all edge-functions/mcp-server/registry-metadata_test.ts
 */
import { assertEquals, assertMatch } from "jsr:@std/assert@0.224.0";
import { MCP_SERVER_INFO } from "./tools.ts";

const SERVER_JSON = new URL("../../server.json", import.meta.url);

Deno.test("server.json version matches the MCP wire identity", async () => {
  const meta = JSON.parse(await Deno.readTextFile(SERVER_JSON)) as {
    name?: unknown;
    version?: unknown;
    $schema?: unknown;
  };
  assertEquals(meta.version, MCP_SERVER_INFO.version);
  assertEquals(MCP_SERVER_INFO.version, "1.0.0");
  assertEquals(meta.name, "io.github.agnostic4321-ops/jw3-mcp-cli");
});

Deno.test("server.json keeps a modelcontextprotocol registry schema", async () => {
  const meta = JSON.parse(await Deno.readTextFile(SERVER_JSON)) as { $schema?: unknown };
  assertMatch(
    String(meta.$schema),
    /^https:\/\/static\.modelcontextprotocol\.io\/schemas\/[^/]+\/server\.schema\.json$/,
  );
});
