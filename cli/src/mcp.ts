/** Minimal JSON-RPC 2.0 client for the mcp-server Streamable HTTP surface. */
import { mcpEndpoint } from "./config.js";
import { fetchText, HttpError, scrubBearer } from "./http.js";

export class McpError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(scrubBearer(message));
    this.name = "McpError";
    this.code = code;
  }
}

type RpcOk = { jsonrpc: string; id: unknown; result: unknown };
type RpcErr = { jsonrpc: string; id: unknown; error: { code: number; message: string; data?: unknown } };

async function post(
  url: string,
  pat: string | null,
  body: unknown,
  timeoutMs = 25000,
  attempts = 3,
): Promise<unknown> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (pat) headers.Authorization = `Bearer ${pat}`;
  let text: string;
  try {
    text = await fetchText(
      url,
      { method: "POST", headers, body: JSON.stringify(body) },
      { timeoutMs, attempts },
    );
  } catch (e) {
    // A non-2xx may still carry a JSON-RPC error envelope (readable
    // venue refusal) — surface that instead of a bare HTTP status.
    if (e instanceof HttpError && e.body) {
      try {
        const json = JSON.parse(e.body) as unknown;
        if (json && typeof json === "object" && "jsonrpc" in json) return json;
      } catch {
        // fall through to the HTTP error
      }
      throw new McpError(-32603, `http ${e.status} from mcp-server (no JSON-RPC envelope)`);
    }
    throw e;
  }
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new McpError(-32603, `non-JSON response (http 200-class)`);
  }
  if (!json || typeof json !== "object" || !("jsonrpc" in json)) {
    throw new McpError(-32603, `malformed JSON-RPC envelope (no jsonrpc member)`);
  }
  return json;
}

export async function rpc(
  method: string,
  params: Record<string, unknown>,
  pat: string | null,
  urlOverride?: string,
  id = 1,
  timeoutMs = 25000,
  attempts = 3,
): Promise<unknown> {
  const json = (await post(mcpEndpoint(urlOverride), pat, { jsonrpc: "2.0", id, method, params }, timeoutMs, attempts)) as
    | RpcOk
    | RpcErr
    | null;
  if (!json || typeof json !== "object" || !("jsonrpc" in json)) {
    throw new McpError(-32603, "malformed JSON-RPC envelope");
  }
  if ("error" in json && json.error) {
    const e = (json as RpcErr).error;
    throw new McpError(e.code, e.message);
  }
  return (json as RpcOk).result;
}

export async function initialize(
  pat: string | null,
  urlOverride?: string,
): Promise<{ protocolVersion: string; server: { name: string; version: string } }> {
  const result = (await rpc("initialize", {}, pat, urlOverride)) as {
    protocolVersion: string;
    serverInfo: { name: string; version: string };
  };
  return { protocolVersion: result.protocolVersion, server: result.serverInfo };
}

export type ToolContent = { type: string; text: string };

/**
 * Fund-moving / state-changing / row-creating tools are NEVER auto-retried: a timeout is
 * ambiguous (the order may be live), so the failure surfaces immediately
 * and the operator reconciles via list_open_orders / order status before
 * doing anything — re-firing blind risks a double-fill with leverage.
 * Reads (read_*, list_*, analyze_*, daily_*) retry 429/5xx with backoff.
 */
const NO_RETRY_TOOLS = new Set([
  "execute_trade",
  "close_position",
  "set_exits",
  "cancel_order",
  "reserve_sweep",
  "propose_trade",
  "propose_diary_note",
  "propose_trade_ideas",
  "propose_bracket",
  "propose_predict_market",
  "propose_close_all_positions",
  // SITECLI-07: every chat approval card (`jw3 propose-card`, CARD_TOOLS in
  // commands/extra/propose-card.ts) and the watch writes INSERT a row with
  // no server-side idempotency key. A 5xx/timeout after the insert is
  // ambiguous; a blind re-send would make a second approvable card (a swap
  // approved twice) or a second watch (counts toward the plan's alert cap).
  // Pinned against CARD_TOOLS by no-retry-tools.test.ts.
  "propose_rwa_trade",
  "propose_twap",
  "propose_dca",
  "propose_schedule",
  "propose_strategy_plan",
  "propose_swap",
  "propose_bridge",
  "propose_trade_cex",
  "propose_trade_perps",
  "propose_limit_order",
  "propose_cancel_order",
  "propose_transfer",
  "propose_close_position",
  "propose_reduce_position",
  "propose_move_stop_be",
  "propose_set_exits",
  "propose_connect",
  "propose_launchpad_action",
  "navigate_trading",
  "create_watch",
  "cancel_watch",
  // `jw3 ton add|withdraw|stake|unstake|claim`: STON.fi approval cards (same insert-a-row rule).
  "propose_ton_liquidity",
  "propose_ton_farm",
  "apply_strategy",
]);

/**
 * The venue ORDER tools — place, modify (exits) and cancel/close a live
 * order. OQ-12: the single live order path is `runLive`
 * (commands/live.ts), which sends them through `callOrderTool` after its
 * confirmation, paper, kill-switch and cap gates. The generic `callTool`
 * REFUSES them, so a stray path fails loudly with nothing sent instead of
 * reaching the venue around those gates (pinned by order-paths-guard.test.ts).
 */
export const ORDER_TOOLS: ReadonlySet<string> = new Set(["execute_trade", "set_exits", "close_position", "cancel_order"]);

/**
 * tools/call result. Tool-level failures arrive as HTTP 200 + isError:true
 * per the MCP spec — surfaced here as McpError so the CLI never prints a
 * failure as if it were data.
 */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  pat: string,
  urlOverride?: string,
  // daily_prep fans out to ~13 sources + sequential JEV — needs minutes.
  timeoutMs = name === "daily_prep" ? 600000 : 25000,
): Promise<unknown> {
  if (ORDER_TOOLS.has(name)) {
    throw new McpError(-32000, `${name} is a venue order tool — only runLive (commands/live.ts) may send it; nothing was sent`);
  }
  return sendTool(name, args, pat, urlOverride, timeoutMs);
}

/**
 * The ORDER transport — imported by commands/live.ts and nothing else
 * (order-paths-guard.test.ts). One attempt, never auto-retried
 * (NO_RETRY_TOOLS): a timeout is ambiguous and re-firing blind risks a
 * double fill.
 */
export async function callOrderTool(
  name: string,
  args: Record<string, unknown>,
  pat: string,
  urlOverride?: string,
): Promise<unknown> {
  if (!ORDER_TOOLS.has(name)) throw new McpError(-32000, `${name} is not a venue order tool — use callTool`);
  return sendTool(name, args, pat, urlOverride, 25000);
}

async function sendTool(
  name: string,
  args: Record<string, unknown>,
  pat: string,
  urlOverride: string | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const attempts = NO_RETRY_TOOLS.has(name) ? 1 : 3;
  const result = (await rpc("tools/call", { name, arguments: args }, pat, urlOverride, 1, timeoutMs, attempts)) as {
    content?: ToolContent[];
    isError?: boolean;
  };
  const text = (result.content ?? []).map((c) => c.text).join("\n");
  if (result.isError) throw new McpError(-32000, text || `${name} failed`);
  try {
    return text ? (JSON.parse(text) as unknown) : null;
  } catch {
    return text;
  }
}
