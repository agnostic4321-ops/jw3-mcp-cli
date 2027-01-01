// mcp-server — MCP Streamable HTTP bridge to the JW3 core agent stack.
//
// The user's own harness connects here (not to website endpoints) and talks
// agent-to-agent: this server exposes the tool surface below, fanning out to
// the existing edge functions. Auth = the user's SIWX-minted Supabase JWT as
// Bearer, or a harness PAT (jw3_mcp_…); per-user isolation via requireUser +
// user client.
//
// Protocol: JSON-RPC 2.0 at POST / (methods: initialize, tools/list,
// tools/call). Discovery (initialize, notifications/initialized, ping,
// tools/list) is servable without a token; everything else needs sign-in.
// Stateless per request — no session ids, no sockets (edge
// runtime has no long-lived connections). Errors use the MCP error codes.
// PATs carry scopes: mcp:read (market/account/diary/analysis),
// trade:propose (Diary setup queue, never executes), trade:execute (live
// CEX orders, only with user YOLO eligibility re-checked every call).
// The user's own harness (SIWX JWT, not a PAT) carries trade:execute by
// default — it IS the user, so no PAT scoping is needed; the per-call
// YOLO re-check still applies to every write tool.
//
// Tools: read_live_datum (positions | balances | market | screener | onchain |
// order | predictions), analyze_market (typed verdict via jev-analyze, fail-closed),
// read_diary_day (trades/setups/recap), list_connections, plus the propose_*
// and trade-execution tools below. Proposals ride the agent_action_log
// propose→approve pattern, never direct execution.
import { withHandler, fail, ok, readJson } from "../_shared/respond.ts";
import { planRealizedPnlReconcile, lossFromPnl } from "../_shared/realized-pnl-reconcile.ts";
import { checkGate, recordRealizedLossOnly, resolveEffectivePolicy, rollDailyWindowIfExpired, type TokenPolicyOverlay } from "../_shared/risk-gate.ts";
import { requireUser } from "../_shared/auth.ts";
import type { PatPolicy } from "../_shared/pat.ts";
import { checkRateLimit, ipFromRequest } from "../_shared/rate-limit.ts";
import { getServiceClient } from "../_shared/clients.ts";
import { resolveOrderTarget } from "../_shared/order-resolve.ts";
// Boundary cast at call sites: the untyped service client skips the deep
// generic check (TS2589); see agent-chat for the full note.
import type { ConnectionAdmin } from "../_shared/order-resolve.ts";
import { buildCexTimeframes } from "../_shared/snapshot.ts";
import { invokeJevAnalyze } from "../_shared/jev-analyze.ts";
import { cacheGet, cacheSet } from "../_shared/cache.ts";
import { JEV_TTL_MS, jevCacheKey } from "../_shared/jev-cache.ts";
import { requireYoloEligible } from "../_shared/execute-guard.ts";
import { buildInsightsSnapshot } from "../_shared/insights-snapshot.ts";
import { TOOLS, ANON_LIST_RATE_LIMIT, anonymousDiscovery, anonymousListPending, callEdge, hopFor, hopHeadersFor, rpcError, rpcOk, toolError, toolOk, protectedResourceDoc, rpcAuthChallenge, MCP_PROTOCOL_VERSION, MCP_SERVER_INFO } from "./tools.ts";
import {
  GATEWAY_RATE_LIMIT,
  MAX_PROPOSAL_JEV_CHARS,
  MAX_PROPOSAL_QUESTION_CHARS,
  MAX_PROPOSAL_RATIONALE_CHARS,
  MAX_PROPOSAL_THESIS_CHARS,
  internalErrorText,
  logServer,
  newCorrelationId,
  onlyOnchainPerpsVenue,
  toolRateLimitFor,
  upstreamErrorText,
  validateArgsAgainstSchema,
  validateChainsCsv,
  validateMarketId,
  validateOptionalPositiveNumber,
  validatePairSymbol,
  validatePositiveNumber,
  validatePriceTargets,
  validateProposalText,
  validateProposeSide,
  validateTokenId,
  validateMarketVenue,
  validatePredictionVenue,
  validateAgentId,
  validateTradeVenue,
  validateVenueSlug,
  validateWalletsCsv,
  type MiniSchema,
} from "./tools.ts";
import { handleDailyPrep } from "./daily-prep.ts";
import { handleExecuteTrade } from "./execute.ts";
import { recordProposal, recordProposalSet, type ProposalParams } from "./proposal-store.ts";
import { handleReserveSweep } from "./reserve.ts";
import {
  buildMcpDiaryDayPayload,
  buildMcpFillsPayload,
  buildMcpPnlPayload,
  executeDiaryDayRangeRead,
  executeMarketRead,
  executeOpenOrdersRead,
  executeNewsBriefRead,
  executeOrderRead,
  executePositionsBalancesRead,
  executePredictionsRead,
  executeRiskLimitsRead,
  executeScreenerRead,
  executeVenueBalancesRead,
  fetchConnectionMetadata,
  fetchOnchainSnapshot,
  resolveDiaryDayRange,
  resolveOnchainPairs,
  type DiaryDayOut,
  type ReadDeps,
  type ReadEdgeFn,
} from "../agent-chat/read-tools.ts";
import { buildWalletReads } from "./onchain-reads.ts";
import { parseCloseSizeArg } from "./close-size.ts";
import { parseStrictDecimal } from "./strict-decimal.ts";
// B4e-F4/F5, VKS15-F5: the ONE place a write's isError decision is made.
import { answerCloseWrite, answerWrite, answerWriteThrow, classifyWriteThrow, closeProtectionState, payloadFailure, writeLogStatus } from "./write-outcome.ts";
import { normalizeVenueBalanceFilter } from "../_shared/venue-balances.ts";
import { executeRwaRead } from "../agent-chat/rwa.ts";
import { executeUserProfileRead, withOnchainPerps } from "../agent-chat/user-profile.ts";
import { executeCompareExecution } from "../agent-chat/compare-execution.ts";
import { executeLaunchpadsRead } from "../agent-chat/launchpads.ts";
import {
  fetchHip4MarketGrounding,
  fetchOpinionMarketGrounding,
  fetchPolyMarketGrounding,
  fetchPredictfunMarketGrounding,
} from "../agent-chat/predictions.ts";
import { perpsVenueOf } from "../_shared/perps-market.ts";
import { handleChatCard, isChatCard } from "./chat-cards.ts";
import { handleWatchTool, isWatchTool } from "./watches.ts";
import { handleTonDefiCard, handleTonDefiRead } from "./ton-defi.ts";
import { isTonDefiTool, TON_DEFI_READ } from "./ton-defi-tools.ts";

type RpcReq = { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };

/* RPC + tool envelopes and callEdge live in ./tools.ts (imported above). */

/* TOOLS lives in ./tools.ts (imported above). */


Deno.serve(withHandler("mcp-server", async (req) => {
  const corr = newCorrelationId();
  try {
    if (req.method !== "POST") {
      // RFC 9728 discovery: this resource server's own protected-resource
      // metadata. Directory scanners and MCP clients fetch it to find the
      // authorization server (https://www.jw3.ai/mcp).
      if (req.method === "GET") {
        try {
          const metaUrl = new URL(req.url);
          const suffix = "/.well-known/oauth-protected-resource";
          if (metaUrl.pathname.endsWith(suffix)) {
            // Never derive the public URL from req.url: inside the platform
            // the request carries an internal host/path. The canonical
            // resource URL is built from SUPABASE_URL (always set in prod).
            const supaBase = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
            return ok(protectedResourceDoc(`${supaBase}/functions/v1/mcp-server`));
          }
        } catch {
          // fall through to the 405 below
        }
      }
      return fail(405, "validation", "MCP Streamable HTTP: POST JSON-RPC only.");
    }
    // Capped read FIRST: anonymous discovery (below) answers before any
    // network/database I/O (service client, gateway limiter, auth).
    // Unbounded req.json() burns isolate memory with zero limiter cost, so
    // the 256 KiB cap stays. Invalid/over-cap bodies fall back to {} so the
    // JSON-RPC Invalid Request envelope below is preserved (id null:
    // nothing parseable to echo).
    const jr = await readJson<RpcReq | RpcReq[]>(req, undefined, { maxBytes: 256 * 1024 });
    const rawBody = (jr.ok ? jr.value : {}) as RpcReq | RpcReq[];
    // Echo the caller's id on auth/rate-limit errors whenever a body
    // parsed (null only when nothing parseable arrived).
    const reqId = (jr.ok && rawBody && typeof rawBody === "object" && "id" in rawBody ? (rawBody as RpcReq).id : null) ?? null;
    // MCP spec allows unauthenticated discovery; tool calls stay behind sign-in.
    // Answered here — before getServiceClient and the gateway rate-limit RPC —
    // because these responses are static (no user, no DB): a tokenless ping
    // must not wait on a PostgREST round trip. Requests carrying an
    // Authorization header always fall through to today's path below.
    // Batches over MAX_RPC_BATCH are refused here too (CS-04), with no I/O.
    const anon = anonymousDiscovery(req.headers.get("authorization"), rawBody);
    if (anon) return anon;

    const admin = getServiceClient();

    // CS-04: anonymous tools/list is the one large unauthenticated answer
    // (the full catalogue), so it spends a per-IP budget first. Fail closed
    // like the gateway: a limiter outage refuses discovery, never tool calls'
    // budgets. initialize/ping were answered above without any I/O.
    if (anonymousListPending(req.headers.get("authorization"), rawBody)) {
      try {
        const rl = await checkRateLimit(admin, {
          bucket: ANON_LIST_RATE_LIMIT.bucket,
          subject: `ip:${ipFromRequest(req)}`,
          limit: ANON_LIST_RATE_LIMIT.limit,
          windowSec: ANON_LIST_RATE_LIMIT.windowSec,
          failClosed: true,
        });
        if (!rl.ok) {
          logServer(corr, `anon tools/list rate-limited: ${rl.error}`);
          return rpcError(reqId, -32002, `rate_limited: discovery busy (ref ${corr})`);
        }
      } catch (e) {
        logServer(corr, "anon-list limiter failed:", e instanceof Error ? e.message : e);
        return rpcError(reqId, -32002, `rate_limited: limiter unavailable (ref ${corr})`);
      }
      return anonymousDiscovery(req.headers.get("authorization"), rawBody, { listLimited: true }) ??
        rpcError(reqId, -32600, "Invalid Request: expected JSON-RPC 2.0 with method.");
    }

    // ── PRE-AUTH GATEWAY BUCKET (per IP, before auth) ──
    // Unauthenticated callers share the user's budget otherwise: a blind
    // flood would eat the per-user minute before requireUser rejects it.
    // Fail closed: when the limiter itself is down, refuse rather than
    // hand out a free pass. No request id exists yet (nothing parsed),
    // so this is the one rate-limit path that answers id null.
    try {
      const gw = await checkRateLimit(admin, {
        bucket: GATEWAY_RATE_LIMIT.bucket,
        subject: `ip:${ipFromRequest(req)}`,
        limit: GATEWAY_RATE_LIMIT.limit,
        windowSec: GATEWAY_RATE_LIMIT.windowSec,
        failClosed: true,
      });
      if (!gw.ok) {
        logServer(corr, `gateway rate-limited: ${gw.error}`);
        return rpcError(null, -32002, `rate_limited: gateway busy (ref ${corr})`);
      }
    } catch (e) {
      logServer(corr, "gateway limiter failed:", e instanceof Error ? e.message : e);
      return rpcError(null, -32002, `rate_limited: limiter unavailable (ref ${corr})`);
    }

    // Batches (other than anonymous discovery, handled above) keep today's
    // behavior: not a single JSON-RPC object, so Invalid Request.
    const body = (Array.isArray(rawBody) ? {} : rawBody) as RpcReq;
    if (body?.jsonrpc !== "2.0" || typeof body?.method !== "string") {
      return rpcError(reqId, -32600, "Invalid Request: expected JSON-RPC 2.0 with method.");
    }
    // Non-object params are a protocol error, not a tool error.
    if (body.params !== undefined && (typeof body.params !== "object" || body.params === null || Array.isArray(body.params))) {
      return rpcError(reqId, -32602, "Invalid params: params must be an object.");
    }
    const authResult = await requireUser(req);
    if (!authResult.ok) {
      logServer(corr, `auth rejected: status=${authResult.status}`);
      // RFC 9728 §3.1: HTTP 401 + WWW-Authenticate challenge (never a bare
      // 200) so directory scanners and MCP clients discover the OAuth flow.
      // The JSON-RPC body is preserved — the jw3 CLI parses envelopes out
      // of non-2xx bodies, so existing clients keep working unchanged.
      // The metadata URL is built from SUPABASE_URL, never req.url (the
      // platform invokes the function on an internal host/path).
      const supaBase = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
      return rpcAuthChallenge(reqId, `${supaBase}/functions/v1/mcp-server/.well-known/oauth-protected-resource`, `unauthorized: bad credentials (ref ${corr})`);
    }
    const { userId, authHeader } = authResult;
    const scopes = authResult.scopes ?? [];
    const viaPat = authResult.via === "pat";
    const patPolicy: PatPolicy | undefined = authResult.patPolicy;
    const tokenOverlay: TokenPolicyOverlay | undefined = patPolicy ? {
      agentId: patPolicy.agentId,
      executionMode: patPolicy.executionMode === "inherit" ? null : patPolicy.executionMode,
      venueAllowlist: patPolicy.venueAllowlist,
      symbolAllowlist: patPolicy.symbolAllowlist,
      maxOrderNotionalUsd: patPolicy.maxOrderNotionalUsd,
    } : undefined;
    // W0B-FIX9 (MCP half): ONE hop binder per request. Every hop this function
    // makes into a gated relay carries `x-jw3-hop` with THIS user's own client
    // address (`cf-connecting-ip`), so the country gate judges the user's
    // country instead of this function's egress region (W0B-VKS8). The callee
    // re-resolves the PAT/JWT and ignores the hop unless it names the same user.
    const hop = hopFor(req, userId, viaPat);
    const params = body.params ?? {};
    const supaUrl = Deno.env.get("SUPABASE_URL") || "";

    // ── RATE LIMIT, PER TOOL BUDGET ──
    //
    // The budget is NOT uniform, because the tools are not equal in kind.
    //
    // A read is cheap and replaceable: if it is throttled, the caller
    // simply tries again.
    //
    // A WRITE that PROTECTS a position is neither. `set_exits` is what
    // arms the stop and the take-profit. If it is throttled AFTER the
    // entry filled, the position is live and UNPROTECTED — leveraged,
    // with no stop. That is the worst state a trading system can be in,
    // and a uniform per-minute limit can produce it: a scanner makes
    // many reads, the entry goes through on the last call inside the
    // window, and the exit call lands on the first call outside it.
    //
    // So the exit-arming path gets its own bucket, sized so that a
    // position can ALWAYS be protected no matter how noisy the reads
    // were. The read budget stays tight, because reads are what a
    // scanner burns.
    //
    // Heavy fan-outs (daily_prep, analyze_market, list_fills,
    // read_closed_pnl, reconcile_realized_pnl) get their own LOWER
    // budgets via toolRateLimitFor: one expensive call must not eat the
    // minute the protection path may need.
    const toolName = typeof params?.name === "string" ? params.name : "";
    const isProtection = toolName === "set_exits" || toolName === "cancel_order";
    const budget = toolRateLimitFor(toolName, isProtection);
    try {
      const rl = await checkRateLimit(admin, {
        bucket: budget.bucket,
        subject: userId,
        limit: budget.limit,
        windowSec: budget.windowSec,
        failClosed: true,
      });
      if (!rl.ok) {
        logServer(corr, `per-user rate-limited: tool=${toolName || "?"} bucket=${budget.bucket}`);
        return rpcError(reqId, -32002, `rate_limited: slow down (ref ${corr})`);
      }
    } catch (e) {
      logServer(corr, "per-user limiter failed:", e instanceof Error ? e.message : e);
      return rpcError(reqId, -32002, `rate_limited: limiter unavailable (ref ${corr})`);
    }

    // Shared read execution (agent-chat/read-tools.ts is the ONE
    // implementation; this transport keeps only validation wording +
    // envelopes). The throwing callEdge adapts into the shared
    // result-envelope shape here.
    const readEdge: ReadEdgeFn = async (slug, body, ms) => {
      try {
        return { ok: true, status: 200, json: await callEdge(supaUrl, authHeader, slug, body, ms, hop) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const m = /^(\S+) (\d+): ([\s\S]*)$/.exec(msg);
        if (m) {
          let json: unknown = { error: msg };
          try { json = JSON.parse(m[3]); } catch { /* keep the wrapped message */ }
          return { ok: false, status: Number(m[2]), json };
        }
        return { ok: false, status: 502, json: { error: msg } };
      }
    };
    const readDeps: ReadDeps = {
      admin, userId, supaUrl, authHeader, callEdge: readEdge,
      // The shared agent-chat read legs (polymarket-proxy / opinion-proxy) take
      // the hop through this binder — W0B-FIX9 item 3.
      hopHeaders: (target: string) => hopHeadersFor(hop, target),
    };
    // Shared { error } payload → generic upstream envelope with a ref.
    // The full detail goes to the server log under the same ref; raw
    // downstream text never reaches the wire.
    const readResult = (id: unknown, label: string, payload: unknown) => {
      if (payload && typeof payload === "object" && "error" in payload) {
        logServer(corr, `${label || "read"} failed:`, JSON.stringify(payload).slice(0, 2000));
        return toolError(id, upstreamErrorText(corr));
      }
      return toolOk(id, payload);
    };
    // Onchain reads carry an explicit per-wallet `reads` array next to the
    // shared balances + aggregate (same reader as agent-chat, additive
    // shape): every linked wallet and every requested chain is accounted
    // for — ok | empty | invalid-address (lowercased solana/tron rows whose
    // real address is unrecoverable: re-link with exact case) | no-wallet.
    // Fail-closed like the shared reader: a snapshot that carries `error`
    // stays an error, never a partial wallet list.
    const withWalletReads = async (
      snapshot: unknown,
      chainsArg: unknown,
    ): Promise<Record<string, unknown>> => {
      const snap = (snapshot ?? {}) as Record<string, unknown>;
      if ("error" in snap) return snap;
      const pairs = await resolveOnchainPairs(admin, userId, chainsArg);
      const balances = (Array.isArray(snap.balances) ? snap.balances : []) as Array<{
        chain: string;
        address?: string;
      }>;
      const raw = typeof chainsArg === "string" ? chainsArg : "";
      const requested = raw.trim()
        ? [...new Set(
          raw.split(",").map((c) => {
            const s = c.trim().toLowerCase();
            return s === "bitcoin" ? "btc" : s;
          }).filter(Boolean),
        )]
        : null;
      return { ...snap, reads: buildWalletReads(pairs, balances, requested) };
    };

    if (body.method === "initialize") {
      return rpcOk(body.id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
      });
    }
    if (body.method === "ping") {
      return rpcOk(body.id, {});
    }
    if (body.method === "notifications/initialized" || body.method === "notifications/cancelled") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "tools/list") {
      // No pagination needed at ~35 tools, but accept cursor for conformance.
      return rpcOk(body.id, { tools: TOOLS });
    }
    if (body.method === "tools/call") {
      const name = params.name as string | undefined;
      // Arguments ride next to the method name: a non-object there is a
      // protocol error, rejected before any dispatch or validation wording.
      const rawArgs = params.arguments ?? {};
      if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
        return rpcError(reqId, -32602, "Invalid params: arguments must be an object.");
      }
      let args = { ...(rawArgs as Record<string, unknown>) };
      // Central inputSchema check at the same point: closed schemas stay
      // closed even when a handler branch forgets its own shape check.
      const toolDef = (TOOLS as Array<{ name: string; inputSchema?: MiniSchema }>).find((t) => t.name === name);
      if (!toolDef) return toolError(body.id, `validation: Unknown tool: ${name ?? "(missing)"}`);
      const schemaErr = validateArgsAgainstSchema(toolDef.inputSchema, args);
      if (schemaErr) return rpcError(reqId, -32602, `Invalid params: ${schemaErr}.`);
      // PATs without mcp:read get nothing — JWT callers keep legacy read access.
      if (viaPat && !scopes.includes("mcp:read") && !scopes.includes("trade:execute") && !scopes.includes("trade:propose")) {
        return toolError(body.id, "auth: PAT needs the mcp:read scope for reads (mint it in Settings → Harness Access)");
      }
      try {
        if (name === "read_live_datum") {
          const kind = String(args.kind || "");
          if (kind === "positions" || kind === "balances") {
            // Shared fan-out (same reader as agent-chat): one connectionId,
            // one venue slug, or every connection (capped) — merged with
            // per-venue provenance. Matches the shared schema text ("omit
            // to read every active connection").
            if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
              // An on-chain perps venue (hyperliquid / hl / dydx / dydx-v4 /
              // aster / pacifica; polymarket for balances) is not a CEX
              // connection: positions read that venue's on-chain perps
              // (the same withOnchainPerps reader the unfiltered read
              // attaches), balances its venue-held funds
              // (read_venue_balances). connectionId still wins.
              if (!args.connectionId) {
                const perpsVenue = perpsVenueOf(args.exchange);
                if (kind === "positions" && perpsVenue) {
                  const empty = { kind: "positions", observedAt: new Date().toISOString(), venues: [] };
                  return readResult(body.id, "positions read", onlyOnchainPerpsVenue(await withOnchainPerps(empty, readDeps), perpsVenue));
                }
                const vb = kind === "balances" ? normalizeVenueBalanceFilter(perpsVenue ?? args.exchange) : null;
                if (vb && vb !== "all") {
                  return readResult(body.id, "balances read", await executeVenueBalancesRead({ venue: vb }, readDeps));
                }
              }
              const venueCheck = validateVenueSlug(args.exchange);
              if (!venueCheck.ok) {
                return toolError(body.id, `validation: read_live_datum ${kind}: ${venueCheck.error} (CEX slug, or an on-chain perps venue: hyperliquid, dydx, aster, pacifica${kind === "balances" ? ", polymarket" : ""})`);
              }
            }
            const read = await executePositionsBalancesRead(kind, args, readDeps);
            // Unfiltered positions also carry on-chain perps (HL/dYdX/Pacifica),
            // same as agent-chat: a DEX-only user is not "flat".
            const unfiltered = kind === "positions" && !args.connectionId && !args.exchange;
            return readResult(body.id, `${kind} read`, unfiltered ? await withOnchainPerps(read as Record<string, unknown>, readDeps) : read);
          }
          if (kind === "market") {
            // CEX slug or on-chain perps venue (aliases hl / dydx-v4 / …);
            // no venue named = Hyperliquid, exactly like agent-chat.
            const venueCheck = validateMarketVenue(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: read_live_datum market: ${venueCheck.error}`);
            const symCheck = validatePairSymbol(args.symbol, "symbol");
            if (!symCheck.ok) return toolError(body.id, `validation: read_live_datum market: ${symCheck.error}`);
            let marketOut: unknown;
            try {
              marketOut = await executeMarketRead(venueCheck.venue, symCheck.value, readDeps);
            } catch (e) {
              logServer(corr, "market read threw:", e instanceof Error ? e.message : e);
              return toolError(body.id, upstreamErrorText(corr));
            }
            return readResult(body.id, "market read", marketOut);
          }
          if (kind === "screener") {
            // Shared bulk-tickers reader (same slimming as agent-chat).
            if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
              const venueCheck = validateVenueSlug(args.exchange);
              if (!venueCheck.ok) return toolError(body.id, `validation: read_live_datum screener: ${venueCheck.error}`);
              args = { ...args, exchange: venueCheck.venue };
            }
            return readResult(body.id, "screener read", await executeScreenerRead(args, readDeps));
          }
          if (kind === "onchain") {
            // Shared wallet-scope reader (same fetch + aggregate as agent-chat),
            // plus the MCP per-wallet `reads` array (owned enrichment — the
            // chat snapshot shape stays untouched).
            const chainsCheck = validateChainsCsv(args.chains);
            if (!chainsCheck.ok) return toolError(body.id, `validation: read_live_datum onchain: ${chainsCheck.error}`);
            const chainsArg = chainsCheck.chains || args.chains;
            return readResult(body.id, "onchain read", await withWalletReads(await fetchOnchainSnapshot(chainsArg, readDeps), chainsArg));
          }
          if (kind === "order") {
            // Single-order status ("did my order fill?"). connectionId is
            // REQUIRED — an order id is connection-scoped. Served by
            // cex-proxy `orderStatus`: live book, then bounded recent
            // fills, else honest unknown (never invented). Read-only: no
            // writeGate here (same as list_open_orders).
            const connectionId = typeof args.connectionId === "string" ? args.connectionId : "";
            const orderId = typeof args.orderId === "string" ? args.orderId : "";
            if (!connectionId) return toolError(body.id, "validation: read_live_datum order requires connectionId");
            if (!orderId) return toolError(body.id, "validation: read_live_datum order requires orderId");
            const symbol = typeof args.symbol === "string" ? args.symbol : "";
            const category = typeof args.category === "string" ? args.category : "";
            if (symbol.trim() !== "") {
              const symCheck = validatePairSymbol(symbol, "symbol");
              if (!symCheck.ok) return toolError(body.id, `validation: read_live_datum order: ${symCheck.error}`);
            }
            if (category.trim() !== "" && category.toLowerCase() !== "spot" && category.toLowerCase() !== "linear") {
              return toolError(body.id, "validation: read_live_datum order category must be spot|linear");
            }
            return readResult(body.id, "order read", await executeOrderRead({
              connectionId,
              orderId,
              ...(symbol ? { symbol } : {}),
              ...(category ? { category } : {}),
            }, readDeps));
          }
          if (kind === "predictions") {
            // Shared prediction reader (same scopes + proxy legs as
            // agent-chat). scope=quote needs a market or token selector —
            // validated here to keep the pinned wording.
            const venueRaw = typeof args.venue === "string" ? args.venue.trim().toLowerCase() : "";
            if (venueRaw !== "") {
              // The chat's own venue list (agentPredictionVenueIds) + all.
              const vc = validatePredictionVenue(venueRaw, { allowAll: true });
              if (!vc.ok) return toolError(body.id, `validation: predictions ${vc.error}`);
            }
            if (args.market_id !== undefined && args.market_id !== null && String(args.market_id).trim() !== "") {
              const mid = validateMarketId(args.market_id);
              if (!mid.ok) return toolError(body.id, `validation: predictions ${mid.error}`);
            }
            if (args.token_id !== undefined && args.token_id !== null && String(args.token_id).trim() !== "") {
              const tid = validateTokenId(args.token_id);
              if (!tid.ok) return toolError(body.id, `validation: predictions ${tid.error}`);
            }
            if (args.wallets !== undefined && args.wallets !== null && String(args.wallets).trim() !== "") {
              const wal = validateWalletsCsv(args.wallets);
              if (!wal.ok) return toolError(body.id, `validation: predictions ${wal.error}`);
            }
            const quoteScope = typeof args.scope === "string" ? args.scope.toLowerCase() : "markets";
            const quoteMarket = typeof args.market_id === "string" ? args.market_id
              : (typeof args.symbol === "string" ? args.symbol : "");
            const quoteToken = typeof args.token_id === "string" ? args.token_id : "";
            if (quoteScope === "quote" && !quoteMarket && !quoteToken) {
              return toolError(body.id, "validation: predictions scope=quote needs market_id (conditionId/slug/Opinion id) and/or token_id");
            }
            return toolOk(body.id, await executePredictionsRead(args, readDeps));
          }
          if (kind === "open_orders") {
            // Shared open-orders reader (same targets/slim as agent-chat).
            const pairRaw = typeof args.symbol === "string" ? args.symbol : (typeof args.pair === "string" ? args.pair : "");
            if (pairRaw.trim() !== "") {
              const symCheck = validatePairSymbol(pairRaw, "symbol");
              if (!symCheck.ok) return toolError(body.id, `validation: read_live_datum open_orders: ${symCheck.error}`);
              args = { ...args, symbol: symCheck.value };
            }
            const catRaw = typeof args.category === "string" ? args.category.toLowerCase() : "";
            if (catRaw !== "" && catRaw !== "spot" && catRaw !== "linear") {
              return toolError(body.id, "validation: read_live_datum open_orders category must be spot|linear");
            }
            return readResult(body.id, "open_orders read", await executeOpenOrdersRead(args, readDeps));
          }
          return toolError(body.id, "validation: read_live_datum kind must be positions|balances|open_orders|market|screener|onchain|order|predictions");
        }
        if (name === "analyze_market") {
          // JEV verdict TTL (15 min per market): a fresh-window read is
          // served from the in-process entry — no candle rebuild, no
          // jev-analyze/Decisions call, no provider cost. Snapshot bytes
          // are NOT part of the key (see _shared/jev-cache.ts).
          if (String(args.family ?? "") === "cex") {
            const famVenue = args.venue ?? args.exchange;
            if (famVenue !== undefined && famVenue !== null && String(famVenue).trim() !== "") {
              const vc = validateVenueSlug(famVenue);
              if (!vc.ok) return toolError(body.id, `validation: analyze_market: ${vc.error}`);
            }
            const famSym = args.symbol ?? args.pair;
            if (famSym !== undefined && famSym !== null && String(famSym).trim() !== "") {
              const sc = validatePairSymbol(famSym, "symbol");
              if (!sc.ok) return toolError(body.id, `validation: analyze_market: ${sc.error}`);
            }
          }
          const family = String(args.family ?? "");
          const venueNorm = String(args.venue ?? args.exchange ?? (family === "prediction" ? "polymarket" : ""));
          const symbolNorm = String(args.symbol ?? args.pair ?? "");
          const cacheable = family !== "" && venueNorm !== "" && symbolNorm !== "";
          const cacheKey = cacheable ? jevCacheKey(family, venueNorm, symbolNorm) : "";
          if (cacheKey) {
            const hit = cacheGet<Record<string, unknown>>(cacheKey);
            if (hit !== undefined) return toolOk(body.id, { ...hit, cached: true });
          }
          // Cap the forwarded snapshot: JEV computes indicators in code and
          // the Decisions call bills input tokens — refuse dumps, not data.
          const snapIn = (args.snapshot ?? {}) as Record<string, unknown>;
          let snapshot: Record<string, unknown> = snapIn;
          if (!Array.isArray(snapIn.timeframes) || snapIn.timeframes.length === 0) {
            if (family === "prediction") {
              // No candles in this family. A caller snapshot.market is
              // forwarded as before; without one the server grounds the
              // market itself from the venue proxies, exactly like chat
              // consult_jev (Polymarket / Opinion / HIP-4 / Predict.fun).
              const hasMarket = snapIn.market != null && typeof snapIn.market === "object";
              if (!hasMarket) {
                const venueCheck = validatePredictionVenue(args.venue ?? args.exchange);
                if (!venueCheck.ok) return toolError(body.id, `validation: analyze_market family=prediction ${venueCheck.error}`);
                const symbol = String(args.symbol ?? args.pair ?? "").trim();
                if (!symbol) {
                  return toolError(body.id, `validation: analyze_market family=${family} needs snapshot.market+brief (prediction) or venue + symbol (the market id) so the server grounds it`);
                }
                const mid = validateMarketId(symbol);
                if (!mid.ok) return toolError(body.id, `validation: analyze_market: ${mid.error}`);
                const v = venueCheck.venue;
                let market: Record<string, unknown>;
                try {
                  market = v === "hl-hip4"
                    ? await fetchHip4MarketGrounding(supaUrl, authHeader, mid.value)
                    : v === "predictfun"
                    ? await fetchPredictfunMarketGrounding(supaUrl, authHeader, mid.value, hopHeadersFor(hop, "predictfun-proxy"))
                    : v === "opinion"
                    ? await fetchOpinionMarketGrounding(supaUrl, authHeader, mid.value, "", hopHeadersFor(hop, "opinion-proxy"))
                    : await fetchPolyMarketGrounding(supaUrl, authHeader, mid.value, "", hopHeadersFor(hop, "polymarket-proxy"));
                } catch (e) {
                  logServer(corr, "prediction grounding failed:", e instanceof Error ? e.message : e);
                  return toolError(body.id, "upstream: prediction grounding failed — re-check the market id with read_live_datum kind=predictions scope=quote");
                }
                const brief = Array.isArray(snapIn.brief) ? (snapIn.brief as unknown[]).slice(0, 6) : [];
                snapshot = { market, brief, built_by: "server" };
              }
            } else {
              // Server-built candles: caller passes venue+symbol only
              // (chat aliases exchange/pair accepted, same as consult_jev).
              const venue = String(args.venue ?? args.exchange ?? "");
              const symbol = String(args.symbol ?? args.pair ?? "");
              if (!venue || !symbol) {
                return toolError(body.id, "validation: analyze_market needs venue+symbol (server builds candles) or a snapshot with timeframes");
              }
              const tfs = await buildCexTimeframes(async (body) => {
                return await callEdge(supaUrl, authHeader, "cex-proxy", body, 30000, hop);
              }, venue, symbol);
              if (tfs.length === 0) return toolError(body.id, "upstream: could not build candle snapshot from venue");
              snapshot = { ...snapIn, timeframes: tfs, built_by: "server" };
            }
          }
          const snapLen = JSON.stringify(snapshot).length;
          if (snapLen > 40000) return toolError(body.id, "validation: snapshot too large (>40KB serialized); send compact feature vectors");
          let out: unknown;
          try {
            // In-process (C07-09 pattern, same as agent-chat consult_jev):
            // the served handleJevAnalyze with a Request built exactly as
            // callEdge sent it — same auth, limiter, budget and envelopes.
            // The throw adapts invokeJevAnalyze's {ok:false} into callEdge's
            // throw contract so the catch below maps identically.
            const r = await invokeJevAnalyze(authHeader, {
              family: args.family, venue: args.venue ?? args.exchange, symbol: args.symbol ?? args.pair,
              snapshot, snapshotAt: new Date().toISOString(),
            }, 25000);
            if (!r.ok) throw new Error(`jev-analyze ${r.status}: ${JSON.stringify(r.json).slice(0, 300)}`);
            out = r.json;
          } catch (e) {
            logServer(corr, "jev-analyze failed:", e instanceof Error ? e.message : e);
            return toolError(body.id, upstreamErrorText(corr));
          }
          if (cacheKey && out && typeof out === "object") {
            cacheSet(cacheKey, { ...(out as Record<string, unknown>), cached: false }, JEV_TTL_MS);
          }
          return toolOk(body.id, out);
        }
        if (name === "read_diary_day") {
          // Cap-safe slim payload (never the raw day record): the full
          // setup/action rows serialize past the tool-message cap and get
          // sliced mid-JSON, hiding tonight's trades from `jw3 diary`.
          // Same fail-honest contract as the app chat branch: explicit
          // day or explicit start_day/end_day range (max 31 days); a
          // missing day is a guidance error, never a silent today.
          const range = resolveDiaryDayRange(args);
          if ("error" in range) return toolError(body.id, `validation: ${range.error}`);
          if (range.days.length === 1) {
            const day = range.days[0];
            let out: DiaryDayOut;
            try {
              out = await callEdge(supaUrl, authHeader, "diary-day", { day }, 25000, hop) as DiaryDayOut;
            } catch (e) {
              logServer(corr, "diary-day failed:", e instanceof Error ? e.message : e);
              return toolError(body.id, upstreamErrorText(corr));
            }
            return toolOk(body.id, buildMcpDiaryDayPayload(out, day));
          }
          try {
            return toolOk(body.id, await executeDiaryDayRangeRead(range.days, readDeps));
          } catch (e) {
            logServer(corr, "diary-day range failed:", e instanceof Error ? e.message : e);
            return toolError(body.id, upstreamErrorText(corr));
          }
        }
        if (name === "list_connections") {
          // Metadata only — the ONE shared implementation (see
          // agent-chat/read-tools.ts); never secrets.
          try {
            return toolOk(body.id, { connections: await fetchConnectionMetadata(admin, userId) });
          } catch (e) {
            logServer(corr, "list_connections failed:", e instanceof Error ? e.message : e);
            return toolError(body.id, upstreamErrorText(corr));
          }
        }
        if (name === "propose_trade") {
          // trade:execute is the default scope for the user's own harness
          // (JWT) — PAT callers need trade:propose or trade:execute minted.
          if (viaPat && !scopes.includes("trade:propose") && !scopes.includes("trade:execute")) {
            return toolError(body.id, "auth: propose_trade needs the trade:propose scope (mint it in Settings → Harness Access)");
          }
          const pair = typeof args.pair === "string" ? args.pair : "";
          const side = typeof args.side === "string" ? args.side.toLowerCase() : "";
          const entry = typeof args.entry === "number" ? args.entry : NaN;
          const stop = typeof args.stop === "number" ? args.stop : NaN;
          const sizeUsd = typeof args.size_usd === "number" ? args.size_usd : null;
          if (!pair || !["buy", "sell", "long", "short"].includes(side)) {
            return toolError(body.id, "validation: propose_trade needs pair + side buy|sell|long|short");
          }
          const pairCheck = validatePairSymbol(pair);
          if (!pairCheck.ok) return toolError(body.id, `validation: propose_trade: ${pairCheck.error}`);
          let venueNorm: string | null = null;
          if (typeof args.venue === "string" && args.venue.trim() !== "") {
            // "CEX slug or perps venue" (the schema's own words): a CEX slug
            // or an on-chain perps venue from _shared/venues.ts PERPS_VENUES.
            const venueCheck = validateTradeVenue(args.venue);
            if (!venueCheck.ok) return toolError(body.id, `validation: propose_trade: ${venueCheck.error}`);
            venueNorm = venueCheck.venue;
          }
          if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(stop) || stop <= 0) {
            return toolError(body.id, "validation: propose_trade needs entry > 0 and stop > 0 — never 0/null placeholders");
          }
          if (sizeUsd != null && (!Number.isFinite(sizeUsd) || sizeUsd <= 0)) {
            return toolError(body.id, "validation: size_usd must be > 0 when provided");
          }
          const sideNorm = side === "long" ? "buy" : side === "short" ? "sell" : side;
          // Vote capture matches agent-chat: a caller-supplied JEV verdict or
          // Kronos oracle vote rides indicators when present, explicit nulls
          // when absent so "no vote" stays visible, never invented.
          const mcpJev = typeof args.jev_verdict === "string" && args.jev_verdict
            ? (args.jev_verdict as string).slice(0, 1000)
            : null;
          const mcpInv = typeof args.invalidation === "string" && args.invalidation
            ? (args.invalidation as string).slice(0, 500)
            : null;
          const mcpKronDir = typeof args.kronos_direction === "string" &&
              ["up", "down", "flat"].includes((args.kronos_direction as string).toLowerCase())
            ? (args.kronos_direction as string).toLowerCase()
            : null;
          const mcpKronMove = typeof args.kronos_expected_move_pct === "number" &&
              Number.isFinite(args.kronos_expected_move_pct)
            ? args.kronos_expected_move_pct as number
            : null;
          const mcpKronHz = typeof args.kronos_horizon === "number" &&
              Number.isInteger(args.kronos_horizon) && (args.kronos_horizon as number) > 0
            ? args.kronos_horizon as number
            : null;
          // FROZEN 2026-10-29: the setups table is gone — a proposal lands in
          // agent_action_log (the approval card) + agent_analyses (the Diary
          // feed), one implementation shared with the ideas/bracket handlers
          // and the execute trail (C5-01).
          const proposal = await recordProposal({
            admin, userId, kind: "trade_setup",
            asset: typeof args.asset === "string" && args.asset.trim()
              ? args.asset.trim()
              : pair.split("/")[0] ?? pair,
            sentiment: null,
            summary: typeof args.thesis === "string" ? args.thesis.slice(0, 2000) : null,
            indicators: {
              source: viaPat ? "mcp-harness" : "mcp-jwt",
              pair, side: sideNorm, venue: venueNorm,
              entry, stop,
              timeframe: typeof args.timeframe === "string" ? args.timeframe : null,
              size_usd: sizeUsd,
              jev_verdict: mcpJev, invalidation: mcpInv,
              kronos_direction: mcpKronDir,
              kronos_expected_move_pct: mcpKronMove,
              kronos_horizon: mcpKronHz,
              kronos_captured_at: mcpKronDir != null && typeof args.kronos_captured_at === "string"
                ? args.kronos_captured_at
                : null,
            },
            params: { tool: "propose_trade", args },
          });
          if (!proposal.ok) {
            logServer(corr, "propose_trade insert failed:", proposal.error);
            return toolError(body.id, "upstream: could not record proposal");
          }
          // setup_id stays as the legacy alias of the action-log id (the CLI
          // prints it); proposal_id is the truthful name for new callers.
          return toolOk(body.id, {
            setup_id: proposal.record.action_id,
            proposal_id: proposal.record.action_id,
            status: "proposed",
            approve_in: "Diary → setups → Send to ticket",
          });
        }
        if (name === "propose_diary_note") {
          // Diary-only write (same diary_day_notes append/replace upsert the
          // agent-chat approval path and daily_prep perform — no new
          // execution). Reads ride mcp:read; the write needs trade:propose
          // (PAT) — JWT callers keep legacy behavior, same as daily_prep.
          if (viaPat && !scopes.includes("trade:propose") && !scopes.includes("trade:execute")) {
            return toolError(body.id, "auth: propose_diary_note needs the trade:propose scope (mint it in Settings → Harness Access)");
          }
          const dayRaw = typeof args.day === "string" ? args.day : "";
          const day = /^\d{4}-\d{2}-\d{2}$/.test(dayRaw) ? dayRaw : new Date().toISOString().slice(0, 10);
          const bodyMd = typeof args.body_md === "string" ? args.body_md.slice(0, 4000) : "";
          if (!bodyMd.trim()) {
            return toolError(body.id, "validation: propose_diary_note needs body_md (1..4000 chars)");
          }
          const mode = args.mode === undefined || args.mode === null || args.mode === "" ? "append" : args.mode;
          if (mode !== "append" && mode !== "replace") {
            return toolError(body.id, "validation: propose_diary_note mode must be append|replace");
          }
          try {
            const { data: existing } = await admin.from("diary_day_notes")
              .select("body_md").eq("user_id", userId).eq("day", day).maybeSingle() as { data: { body_md: string | null } | null };
            const merged = mode === "replace"
              ? bodyMd
              : [existing?.body_md, bodyMd].filter((x) => typeof x === "string" && x).join("\n\n");
            const { error } = await admin.from("diary_day_notes")
              .upsert({ user_id: userId, day, body_md: merged }, { onConflict: "user_id,day" });
            if (error) {
              logServer(corr, "diary-note write failed:", error.message ?? error);
              return toolError(body.id, "upstream: could not record diary note");
            }
            return toolOk(body.id, { day, mode, chars: merged.length, recorded: true });
          } catch (e) {
            logServer(corr, "diary-note write failed:", e instanceof Error ? e.message : e);
            return toolError(body.id, upstreamErrorText(corr));
          }
        }
        if (name === "propose_trade_ideas") {
          // Batch of 1–3 personalized ideas. One proposed action row per idea
          // (so the Diary can approve each independently) plus ONE linked
          // analysis row for the batch. Approval cards only — nothing here
          // executes or moves funds.
          if (viaPat && !scopes.includes("trade:propose") && !scopes.includes("trade:execute")) {
            return toolError(body.id, "auth: propose_trade_ideas needs the trade:propose scope (mint it in Settings → Harness Access)");
          }
          const ideasRaw = args.ideas;
          if (!Array.isArray(ideasRaw) || ideasRaw.length < 1 || ideasRaw.length > 3) {
            return toolError(body.id, "validation: propose_trade_ideas needs ideas[1..3], best-first");
          }
          const rationale = validateProposalText(args.rationale, "rationale", MAX_PROPOSAL_RATIONALE_CHARS);
          if (!rationale.ok) return toolError(body.id, `validation: propose_trade_ideas: ${rationale.error}`);
          const jevRaw = typeof args.jev_verdict === "string" ? args.jev_verdict.trim() : "";
          if (jevRaw.length > MAX_PROPOSAL_JEV_CHARS) {
            return toolError(body.id, `validation: propose_trade_ideas jev_verdict too long (max ${MAX_PROPOSAL_JEV_CHARS} chars)`);
          }
          const batchId = newCorrelationId();
          const items: ProposalParams[] = [];
          let batchAsset = "general";
          for (let i = 0; i < ideasRaw.length; i++) {
            const idea = (ideasRaw[i] ?? {}) as Record<string, unknown>;
            const tag = `ideas[${i}]`;
            const pairRaw = typeof idea.pair === "string" ? idea.pair.trim() : "";
            if (!pairRaw) return toolError(body.id, `validation: propose_trade_ideas ${tag} needs pair (e.g. BTC/USDT)`);
            const pairCheck = validatePairSymbol(pairRaw);
            if (!pairCheck.ok) return toolError(body.id, `validation: propose_trade_ideas ${tag}: ${pairCheck.error}`);
            const side = validateProposeSide(idea.side);
            if (!side.ok) return toolError(body.id, `validation: propose_trade_ideas ${tag}: ${side.error}`);
            const entry = validatePositiveNumber(idea.entry, `${tag}.entry`);
            if (!entry.ok) return toolError(body.id, `validation: ${entry.error}`);
            const stop = validatePositiveNumber(idea.stop, `${tag}.stop`);
            if (!stop.ok) return toolError(body.id, `validation: ${stop.error}`);
            const longSide = side.side === "buy";
            if (longSide ? stop.value >= entry.value : stop.value <= entry.value) {
              return toolError(body.id, `validation: propose_trade_ideas ${tag}: stop must sit on the loss side of entry (long: stop<entry, short: stop>entry)`);
            }
            const targets = validatePriceTargets(idea.targets, `${tag}.targets`);
            if (!targets.ok) return toolError(body.id, `validation: ${targets.error}`);
            for (const t of targets.targets) {
              if (longSide ? t.price <= entry.value : t.price >= entry.value) {
                return toolError(body.id, `validation: propose_trade_ideas ${tag}: every target must sit on the profit side of entry`);
              }
            }
            const thesis = validateProposalText(idea.thesis, `${tag}.thesis`, MAX_PROPOSAL_THESIS_CHARS);
            if (!thesis.ok) return toolError(body.id, `validation: ${thesis.error}`);
            const sizeRaw = idea.size_hint_usd ?? idea.size_usd;
            let sizeUsd: number | null = null;
            if (sizeRaw !== undefined && sizeRaw !== null && sizeRaw !== "") {
              const sz = validatePositiveNumber(sizeRaw, `${tag}.size_hint_usd`);
              if (!sz.ok) return toolError(body.id, `validation: ${sz.error}`);
              sizeUsd = sz.value;
            }
            // The validated ticket rides params.args verbatim (the approval
            // card renders from it); batch fields sit next to it, never
            // nested, so one row per idea still joins on batch_id.
            const ideaAsset = typeof idea.asset === "string" && idea.asset.trim()
              ? idea.asset.trim().slice(0, 32)
              : pairRaw.split("/")[0] ?? "general";
            if (i === 0) batchAsset = ideaAsset;
            items.push({
              tool: "propose_trade_ideas",
              args: {
                pair: pairRaw,
                side: side.side,
                entry: entry.value,
                stop: stop.value,
                targets: targets.targets,
                venue: typeof idea.venue === "string" && idea.venue.trim() ? idea.venue.trim().slice(0, 32) : null,
                exchange: typeof idea.exchange === "string" && idea.exchange.trim() ? idea.exchange.trim().slice(0, 32) : null,
                asset: ideaAsset,
                timeframe: typeof idea.timeframe === "string" && idea.timeframe.trim() ? idea.timeframe.trim().slice(0, 16) : null,
                thesis: thesis.value,
                size_hint_usd: sizeUsd,
                jev_verdict: jevRaw || null,
                rationale: rationale.value,
              },
              batch_id: batchId,
              batch_index: i,
              batch_total: ideasRaw.length,
            });
          }
          const proposal = await recordProposalSet({
            admin, userId, kind: "trade_ideas",
            asset: batchAsset,
            sentiment: null,
            summary: rationale.value,
            indicators: { source: "mcp-harness", batch_id: batchId, jev_verdict: jevRaw || null },
            items,
          });
          if (!proposal.ok) {
            logServer(corr, "propose_trade_ideas insert failed:", proposal.error);
            return toolError(body.id, "upstream: could not record idea proposals");
          }
          const ideaIds = proposal.records.map((r) => r.action_id);
          return toolOk(body.id, { batch_id: batchId, idea_ids: ideaIds, count: ideaIds.length, status: "proposed", approve_in: "Diary → setups → Send to ticket" });
        }
        if (name === "propose_bracket") {
          // Atomic bracket card: one entry + one stop + 1–3 OCO take-profits.
          // Recorded as a proposed setup row — approval only, never executed.
          if (viaPat && !scopes.includes("trade:propose") && !scopes.includes("trade:execute")) {
            return toolError(body.id, "auth: propose_bracket needs the trade:propose scope (mint it in Settings → Harness Access)");
          }
          const venueCheck = validateVenueSlug(args.exchange);
          if (!venueCheck.ok) return toolError(body.id, `validation: propose_bracket: ${venueCheck.error}`);
          const pairRaw = typeof args.pair === "string" ? args.pair.trim() : "";
          if (!pairRaw) return toolError(body.id, "validation: propose_bracket needs pair (e.g. BTC/USDT)");
          const pairCheck = validatePairSymbol(pairRaw);
          if (!pairCheck.ok) return toolError(body.id, `validation: propose_bracket: ${pairCheck.error}`);
          const side = validateProposeSide(args.side);
          if (!side.ok) return toolError(body.id, `validation: propose_bracket: ${side.error}`);
          const entryTypeRaw = typeof args.entry_type === "string" ? args.entry_type.trim().toLowerCase() : "";
          if (entryTypeRaw !== "market" && entryTypeRaw !== "limit") {
            return toolError(body.id, "validation: propose_bracket entry_type must be market|limit");
          }
          let entryPrice: number | null = null;
          const hasEntryPrice = args.entry_price !== undefined && args.entry_price !== null && args.entry_price !== "";
          if (entryTypeRaw === "limit" || hasEntryPrice) {
            const ep = validatePositiveNumber(args.entry_price, "entry_price");
            if (!ep.ok) return toolError(body.id, "validation: propose_bracket needs entry_price > 0 for a limit entry (omit it for a market entry)");
            entryPrice = ep.value;
          }
          const amountRaw = typeof args.amount === "string" ? args.amount.trim() : "";
          // STRICT: the proposal records the SIZE a human will later approve.
          // `parseFloat` reads "5abc" as 5 and "1,5" as 1 — a different trade
          // from the one the operator meant, and the approval card would look
          // perfectly valid.
          const amountCheck = parseStrictDecimal(amountRaw, {});
          if (!amountRaw || !amountCheck.ok) {
            return toolError(body.id, "validation: propose_bracket needs amount > 0 in base units");
          }
          const stop = validatePositiveNumber(args.stop_price, "stop_price");
          if (!stop.ok) return toolError(body.id, `validation: propose_bracket: ${stop.error}`);
          const legs = validatePriceTargets(args.take_profits, "take_profits");
          if (!legs.ok) return toolError(body.id, `validation: propose_bracket: ${legs.error}`);
          const fee = validateOptionalPositiveNumber(args.fee_usd, "fee_usd");
          if (!fee.ok) return toolError(body.id, `validation: propose_bracket: ${fee.error}`);
          const rationale = validateProposalText(args.rationale, "rationale", MAX_PROPOSAL_RATIONALE_CHARS);
          if (!rationale.ok) return toolError(body.id, `validation: propose_bracket: ${rationale.error}`);
          const longSide = side.side === "buy";
          if (entryPrice !== null) {
            if (longSide ? stop.value >= entryPrice : stop.value <= entryPrice) {
              return toolError(body.id, "validation: propose_bracket: stop must sit on the loss side of the entry (long: stop<entry, short: stop>entry)");
            }
            for (const t of legs.targets) {
              if (longSide ? t.price <= entryPrice : t.price >= entryPrice) {
                return toolError(body.id, "validation: propose_bracket: every take-profit must sit on the profit side of the entry");
              }
            }
          }
          const proposal = await recordProposal({
            admin, userId, kind: "bracket",
            asset: pairRaw.split("/")[0] ?? pairRaw,
            sentiment: null,
            summary: rationale.value,
            indicators: {
              source: "mcp-harness",
              venue: venueCheck.venue, pair: pairRaw, side: side.side,
              entry_type: entryTypeRaw, entry_price: entryPrice, stop_price: stop.value,
              amount: amountRaw, fee_usd: fee.value,
              take_profits: legs.targets,
            },
            params: { tool: "propose_bracket", args },
          });
          if (!proposal.ok) {
            logServer(corr, "propose_bracket insert failed:", proposal.error);
            return toolError(body.id, "upstream: could not record bracket proposal");
          }
          // setup_id stays the legacy alias of the action id; proposal_id is
          // the truthful name for new callers.
          return toolOk(body.id, {
            setup_id: proposal.record.action_id,
            proposal_id: proposal.record.action_id,
            status: "proposed",
            approve_in: "Diary → setups → Send to ticket",
          });
        }
        if (name === "propose_predict_market") {
          // JEV-gated like the chat card: without the family=prediction
          // verdict there is no grounded edge to propose from — refuse with
          // the pointer instead of recording a guess.
          if (viaPat && !scopes.includes("trade:propose") && !scopes.includes("trade:execute")) {
            return toolError(body.id, "auth: propose_predict_market needs the trade:propose scope (mint it in Settings → Harness Access)");
          }
          const marketCheck = validateMarketId(args.market_id);
          if (!marketCheck.ok) return toolError(body.id, `validation: propose_predict_market: ${marketCheck.error}`);
          const sideRaw = typeof args.side === "string" ? args.side.trim().toLowerCase() : "";
          if (sideRaw !== "yes" && sideRaw !== "no") {
            return toolError(body.id, "validation: propose_predict_market side must be yes|no");
          }
          const rationale = validateProposalText(args.rationale, "rationale", MAX_PROPOSAL_RATIONALE_CHARS);
          if (!rationale.ok) return toolError(body.id, `validation: propose_predict_market: ${rationale.error}`);
          const jev = validateProposalText(args.jev_verdict, "jev_verdict", MAX_PROPOSAL_JEV_CHARS);
          if (!jev.ok) {
            return toolError(body.id, "validation: propose_predict_market needs jev_verdict — run analyze_market family=prediction first and cite its verdict");
          }
          const venueCheck = validatePredictionVenue(args.venue);
          if (!venueCheck.ok) {
            return toolError(body.id, `validation: propose_predict_market ${venueCheck.error}`);
          }
          const venue = venueCheck.venue;
          let amount: number | null = null;
          if (args.amount !== undefined && args.amount !== null && args.amount !== "") {
            const a = validatePositiveNumber(args.amount, "amount");
            if (!a.ok) return toolError(body.id, `validation: propose_predict_market: ${a.error}`);
            amount = a.value;
          }
          let confidence: number | null = null;
          if (args.confidence !== undefined && args.confidence !== null && args.confidence !== "") {
            const c = typeof args.confidence === "number" ? args.confidence : Number(args.confidence);
            if (!Number.isFinite(c) || c < 0 || c > 1) {
              return toolError(body.id, "validation: propose_predict_market confidence must be 0..1");
            }
            confidence = c;
          }
          const questionRaw = typeof args.question === "string" ? args.question.trim() : "";
          if (questionRaw.length > MAX_PROPOSAL_QUESTION_CHARS) {
            return toolError(body.id, `validation: propose_predict_market question too long (max ${MAX_PROPOSAL_QUESTION_CHARS} chars)`);
          }
          const { data, error } = await admin.from("agent_analyses").insert({
            user_id: userId,
            asset: marketCheck.value,
            sentiment: sideRaw === "yes" ? "bullish" : "bearish",
            confidence,
            summary: ((questionRaw ? `${questionRaw} — ` : "") + rationale.value).slice(0, 2000),
            indicators: {
              source: "mcp-harness", proposal_kind: "predict_market",
              market_id: marketCheck.value, side: sideRaw, venue,
              amount, jev_verdict: jev.value,
            },
            setup_id: null,
          }).select("id").single();
          if (error || !data) {
            logServer(corr, "propose_predict_market insert failed:", error?.message ?? "no row");
            return toolError(body.id, "upstream: could not record prediction proposal");
          }
          const analysisId = (data as { id: string }).id;
          try {
            await admin.from("agent_action_log").insert({
              user_id: userId, action_type: "predict_market", status: "proposed",
              params: { tool: "propose_predict_market", args, analysis_id: analysisId },
              decided_via: "mcp-propose",
            });
          } catch { /* trail is best-effort; the analysis row already persists */ }
          return toolOk(body.id, { analysis_id: analysisId, status: "proposed", approve_in: "Predictions → ticket (proposal recorded — review and place in-app)" });
        }
        if (name === "propose_close_all_positions") {
          // Emergency-flatten proposal. Records the intent only — no order is
          // placed, nothing is cancelled. The user reviews every leg in-app.
          if (viaPat && !scopes.includes("trade:propose") && !scopes.includes("trade:execute")) {
            return toolError(body.id, "auth: propose_close_all_positions needs the trade:propose scope (mint it in Settings → Harness Access)");
          }
          const rationale = validateProposalText(args.rationale, "rationale", MAX_PROPOSAL_RATIONALE_CHARS);
          if (!rationale.ok) return toolError(body.id, `validation: propose_close_all_positions: ${rationale.error}`);
          let exchange: string | null = null;
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: propose_close_all_positions: ${venueCheck.error}`);
            exchange = venueCheck.venue;
          }
          let pair: string | null = null;
          if (typeof args.pair === "string" && args.pair.trim() !== "") {
            const pairCheck = validatePairSymbol(args.pair.trim());
            if (!pairCheck.ok) return toolError(body.id, `validation: propose_close_all_positions: ${pairCheck.error}`);
            pair = pairCheck.value;
          }
          const orderTypeRaw = typeof args.order_type === "string" && args.order_type.trim() !== ""
            ? args.order_type.trim().toLowerCase() : "market";
          if (orderTypeRaw !== "market" && orderTypeRaw !== "limit") {
            return toolError(body.id, "validation: propose_close_all_positions order_type must be market|limit");
          }
          let limitPrice: string | null = null;
          const limitRaw = typeof args.limit_price === "string" ? args.limit_price.trim() : "";
          if (orderTypeRaw === "limit") {
            // STRICT: a flatten limit that parses as a prefix ("1,5" → 1) is a
            // close at a price nobody chose — and this card is a whole-account
            // flatten. The stored value stays the caller's own decimal text.
            const limitCheck = parseStrictDecimal(limitRaw, {});
            if (!limitRaw || !limitCheck.ok) {
              return toolError(body.id, "validation: propose_close_all_positions needs limit_price > 0 for order_type=limit");
            }
            limitPrice = limitRaw;
          } else if (limitRaw) {
            return toolError(body.id, "validation: propose_close_all_positions limit_price needs order_type=limit (a market flatten takes no price)");
          }
          const { data, error } = await admin.from("agent_action_log").insert({
            user_id: userId, action_type: "close_position", status: "proposed",
            params: {
              tool: "propose_close_all_positions",
              args: { exchange, pair, order_type: orderTypeRaw, limit_price: limitPrice, rationale: rationale.value },
            },
            decided_via: "mcp-propose",
          }).select("id").single();
          if (error || !data) {
            logServer(corr, "propose_close_all_positions insert failed:", error?.message ?? "no row");
            return toolError(body.id, "upstream: could not record close-all proposal");
          }
          return toolOk(body.id, {
            proposal_id: (data as { id: string }).id, status: "proposed",
            scope: { exchange, pair },
            approve_in: "Trading → Positions → Close all (review every leg before approving)",
          });
        }
        if (name === "read_onchain_balances") {
          // Alias of read_live_datum kind=onchain (same reader, same shape).
          // Read-only: mcp:read suffices. Addresses only, never keys.
          const chainsCheck = validateChainsCsv(args.chains);
          if (!chainsCheck.ok) return toolError(body.id, `validation: read_onchain_balances: ${chainsCheck.error}`);
          const chainsArg = chainsCheck.chains || args.chains;
          return readResult(body.id, "onchain read", await withWalletReads(await fetchOnchainSnapshot(chainsArg, readDeps), chainsArg));
        }
        if (name === "read_venue_balances") {
          // Venue-held funds per linked wallet (same reader + shape as the
          // agent-chat tool). Read-only: mcp:read suffices. Public reads
          // against the EXPLICIT owner address, never an agent address.
          const venueRaw = typeof args.venue === "string" ? args.venue : "all";
          if (normalizeVenueBalanceFilter(venueRaw) === null) {
            return toolError(body.id, "validation: read_venue_balances: unknown venue (dydx|hyperliquid|polymarket|aster|pacifica|all)");
          }
          return readResult(body.id, "venue read", await executeVenueBalancesRead({ venue: venueRaw }, readDeps));
        }
        // Write tools share one gate: trade:execute PAT + per-call YOLO
        // eligibility via the shared execute guard (same predicate as
        // trade:execute mints and chat YOLO). Capped again inside cex-proxy
        // per order.
        //
        // INTENT — owner decision D4 (2026-11-16): THE KILL SWITCH BLOCKS
        // ONLY NEW POSITIONS. A close, a cancel and an exit leg must ALWAYS
        // pass; that is the one state a switched-on account most needs (a
        // watchdog unwind, a manual flatten, arming a stop), and it is what
        // cex-proxy already enforces for its own PAT callers: `closePosition`
        // (`jw3_ai cex-proxy index.ts:1302-1341`, "EXIT PATH — NEVER GATED"),
        // `cancelOrder` (`:1220-1221`) and `updatePositionExits`
        // (`:1360-1362`) take no kill-switch gate at all, while `placeOrder`
        // classifies the order (`classifyCexExit`, `:1114-1145`) and only an
        // entry walks the gate. `transferReserve` (`:1363-1385`) DOES take
        // the kill switch and YOLO.
        //
        // So mirror it: an "exit"/"cancel" intent gets the PAT scope check
        // and NOTHING else; an "entry" keeps the full YOLO eligibility check.
        // cex-proxy stays the enforcement point for anything it cannot prove
        // is an exit — this gate is not the place to second-guess it.
        //
        // EXCEPT set_exits: it passes "entry" on purpose until the cex-proxy
        // exit-leg mode fix ships (VKS-D4-1/2/3, see its call site below).
        // Its builder cannot yet prove a hedge / long-short leg is a close.
        const writeGate = async (
          tool: string,
          intent: "entry" | "exit" | "cancel" = "entry",
        ): Promise<{ ok: true } | { ok: false; response: Response }> => {
          // trade:execute is the default scope for the user's own harness
          // (JWT) — only PAT callers need it minted. YOLO eligibility is
          // re-checked on every ENTRY call below regardless of caller.
          if (viaPat && !scopes.includes("trade:execute")) {
            return { ok: false, response: toolError(body.id, `auth: ${tool} needs a PAT with the trade:execute scope`) };
          }
          // EXIT / CANCEL: never gated on the kill switch, the breaker or
          // autonomy. This is D4 — see the intent note above.
          if (intent !== "entry") return { ok: true };
          if (viaPat && patPolicy?.executionMode === "propose_only") {
            return {
              ok: false,
              response: toolError(body.id, `blocked: ${tool} blocked: this PAT is locked to propose-only mode; use a propose_* tool or mint an autonomous token in Settings → Harness Access`),
            };
          }
          const blocked = await requireYoloEligible(admin, userId);
          if (blocked) {
            return { ok: false, response: toolError(body.id, `blocked: ${tool} blocked: ${blocked}`) };
          }
          return { ok: true };
        };
        if (name === "close_position") {
          const gate = await writeGate("close_position", "exit");
          if (!gate.ok) return gate.response;
          const side = typeof args.side === "string" ? args.side.toLowerCase() : "";
          if (side !== "long" && side !== "short") {
            return toolError(body.id, "validation: close_position needs side long|short (the OPEN position's side)");
          }
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: close_position: ${venueCheck.error}`);
          }
          if (typeof args.pair === "string" && args.pair.trim() !== "") {
            const pairCheck = validatePairSymbol(args.pair);
            if (!pairCheck.ok) return toolError(body.id, `validation: close_position: ${pairCheck.error}`);
          }
          const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, { exchange: args.exchange, connectionId: args.connectionId });
          if (!target.ok) return toolError(body.id, `not_found: order target failed: ${target.error}`);
          let closeSize: number | null = null;
          try {
            const parsedSize = parseCloseSizeArg(args.size);
            if (!parsedSize.omitted) closeSize = parsedSize.size;
          } catch (e) {
            return toolError(body.id, `validation: close_position: ${(e as Error).message}`);
          }
          let out: unknown;
          try {
            out = await callEdge(supaUrl, authHeader, "cex-proxy", {
              action: "closePosition", connectionId: target.connectionId,
              symbol: typeof args.pair === "string" ? args.pair : "",
              category: "linear", side, ...(closeSize !== null ? { size: closeSize } : {}),
            }, 45000, hop);
          } catch (e) {
            logServer(corr, "close_position rejected:", e instanceof Error ? e.message : e);
            // X3 (VKS5-F4): the SAME split execute_trade and reserve_sweep use.
            // A definite 4xx refusal below 499 proves nothing was dispatched —
            // `failed`. Only a 499 / 5xx / transport failure is `unknown` (the
            // close may be live at the venue). Never `executed`.
            const verdict = classifyWriteThrow(e);
            try {
              await admin.from("agent_action_log").insert({
                user_id: userId, action_type: "trade_cex",
                status: verdict.kind === "unknown" ? "unknown" : "failed",
                params: { mcp_close: true, ticket: args, resolved: { connectionId: target.connectionId, exchange: target.exchange } },
                result: { outcome: verdict.kind, status: verdict.status, error: e instanceof Error ? e.message : String(e) },
                decided_via: "mcp-yolo",
              });
            } catch { /* the honest answer must not depend on the audit row */ }
            return answerWriteThrow(body.id, "close_position", e, corr);
          }
          // B4e-F5 / VKS15-F5: the PAYLOAD decides, never the status. A 200
          // `{error}` envelope and a Bitget `{ok:false, reason:"close_shortfall"}`
          // report are both failures — the venue accepted an order it did not
          // fill as asked, and the caller must not read that as a close.
          // X2 (VKS5-F2): a payload failure is the table's UNKNOWN class — the
          // write may or may not have reached the venue — so the audit says
          // `unknown`, never `executed`, never `failed`.
          const failure = payloadFailure(out);
          const execStatus = writeLogStatus(out);
          await admin.from("agent_action_log").insert({
            user_id: userId, action_type: "trade_cex", status: execStatus,
            params: { mcp_close: true, ticket: args, resolved: { connectionId: target.connectionId, exchange: target.exchange } }, result: out, decided_via: "mcp-yolo",
          });
          // Diary trail: a venue close ends the pair's open work with a close
          // row the Diary can score. The setups table is gone (dropped
          // 2026-10-29), so there is no setups walk left to stamp — the
          // diary close row keeps setup_id null and carries the outcome
          // unknown marker the backfill reads. Best-effort; execution is
          // already recorded.
          if (failure === null) {
            try {
              const pairStr = typeof args.pair === "string" ? args.pair : "";
              const now = new Date().toISOString();
              // X7 (W0A9-K F1): a close whose protection was not proven still
              // EXECUTED; the Diary row records the protection state so the
              // trail says a stop/target may have been lost.
              const protectionState = closeProtectionState(out);
              await admin.from("diary_entries").insert({
                user_id: userId, mode: "live", source: "agent",
                exchange: target.exchange, pair: pairStr, side,
                asset: pairStr.split("/")[0] || pairStr,
                status: "closed", closed_at: now,
                setup_id: null,
                outcome: "unknown",
                notes: `MCP close_position ${side} ${pairStr} on ${target.exchange} — venue close, outcome unscored${protectionState ? `; protection: ${protectionState}` : ""}`,
              });
            } catch { /* trail is best-effort; execution already recorded */ }
          }
          // X7: the close happened, so it stays a success — but a lost
          // protection leads the answer as a warning (answerCloseWrite).
          return answerCloseWrite(body.id, "close_position", out);
        }
        if (name === "set_exits") {
          // EXIT intent (D4). A stop / target is an exit leg, and the callee now
          // proves the leg is a CLOSE before it sends anything:
          // W0A2-CLOSE8 EXIT-MODE threads the LIVE position mode into
          // `placeVenueOrderExits` (`orders-exits.ts`), so Bitget gets
          // `side`+`tradeSide:"close"`, BingX `positionSide`, OKX `posSide` on a
          // long/short account, and an unreadable mode refuses with nothing
          // cancelled. The 132-cell matrix against cex-proxy `3fd3d9d6d` (venue ×
          // mode × SL/TP/both × long/short) found no cell that can open,
          // increase or flip: mexc and coinbase refuse a linear exit outright.
          // D4b held this on the ENTRY intent only until that builder read the
          // mode; the hold is no longer needed.
          const gate = await writeGate("set_exits", "exit");
          if (!gate.ok) return gate.response;
          const sl = typeof args.slPrice === "number" ? args.slPrice : NaN;
          const tp = typeof args.tpPrice === "number" ? args.tpPrice : NaN;
          if (!(sl > 0) && !(tp > 0)) {
            return toolError(body.id, "validation: set_exits needs slPrice and/or tpPrice > 0");
          }
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: set_exits: ${venueCheck.error}`);
          }
          if (typeof args.pair === "string" && args.pair.trim() !== "") {
            const pairCheck = validatePairSymbol(args.pair);
            if (!pairCheck.ok) return toolError(body.id, `validation: set_exits: ${pairCheck.error}`);
          }
          const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, { exchange: args.exchange, connectionId: args.connectionId });
          if (!target.ok) return toolError(body.id, `not_found: order target failed: ${target.error}`);
          const market = typeof args.market === "string" ? args.market.toLowerCase() : "futures";
          if (market !== "spot" && market !== "futures") {
            return toolError(body.id, "validation: set_exits market must be spot|futures");
          }
          const qty = typeof args.quantity === "number" ? args.quantity : NaN;
          if (market === "spot" && !(qty > 0)) {
            return toolError(body.id, "validation: set_exits on spot needs quantity > 0 in base units (the venue reports no spot position to size against)");
          }
          let out: unknown;
          try {
            out = await callEdge(supaUrl, authHeader, "cex-proxy", {
              action: "updatePositionExits", connectionId: target.connectionId,
              symbol: typeof args.pair === "string" ? args.pair : "",
              category: market === "spot" ? "spot" : "linear",
              ...(sl > 0 ? { slPrice: sl } : {}), ...(tp > 0 ? { tpPrice: tp } : {}),
              // The price the legs were DERIVED FROM. The server rebases
              // them onto the position's actual entry, so a fill that came
              // in better than the reference cannot leave the take-profit
              // on the wrong side of the entry — where its trigger is
              // already satisfied and it closes the position for a fee.
              ...(typeof args.referencePrice === "number" && args.referencePrice > 0
                ? { referencePrice: args.referencePrice }
                : {}),
              ...(market === "spot" ? { quantity: qty } : {}),
            }, 45000, hop);
          } catch (e) {
            logServer(corr, "set_exits rejected:", e instanceof Error ? e.message : e);
            // X3 (VKS5-F4): a definite 4xx refusal is `failed`; a 499 / 5xx /
            // transport failure is `unknown` (the legs may be armed).
            const verdict = classifyWriteThrow(e);
            try {
              await admin.from("agent_action_log").insert({
                user_id: userId, action_type: "trade_cex",
                status: verdict.kind === "unknown" ? "unknown" : "failed",
                params: { mcp_exits: true, ticket: args, resolved: { connectionId: target.connectionId, exchange: target.exchange } },
                result: { outcome: verdict.kind, status: verdict.status, error: e instanceof Error ? e.message : String(e) },
                decided_via: "mcp-yolo",
              });
            } catch { /* the honest answer must not depend on the audit row */ }
            return answerWriteThrow(body.id, "set_exits", e, corr);
          }
          // B4e-F5: the payload decides (an armed leg the venue refused is not
          // an armed stop). X2: a payload failure is the UNKNOWN class.
          const execStatus = writeLogStatus(out);
          await admin.from("agent_action_log").insert({
            user_id: userId, action_type: "trade_cex", status: execStatus,
            params: { mcp_exits: true, ticket: args, resolved: { connectionId: target.connectionId, exchange: target.exchange } }, result: out, decided_via: "mcp-yolo",
          });
          return answerWrite(body.id, "set_exits", out);
        }
        if (name === "read_risk_limits") {
          // Shared reader (same superset columns as agent-chat).
          const payload = await executeRiskLimitsRead(readDeps);
          if ("error" in payload) return toolError(body.id, "upstream: could not read risk limits");
          return toolOk(body.id, { risk_limits: (payload as { risk_limits: unknown }).risk_limits });
        }
        if (name === "read_effective_policy") {
          const aidCheck = validateAgentId(args.agentId);
          if (!aidCheck.ok) return toolError(body.id, `validation: read_effective_policy: ${aidCheck.error}`);
          if (patPolicy?.agentId && aidCheck.agentId && aidCheck.agentId !== patPolicy.agentId) {
            return toolError(body.id, "blocked: this PAT is pinned to a specific agent and cannot inspect a different agentId");
          }
          const effectiveAgentId = patPolicy?.agentId ?? aidCheck.agentId ?? null;
          const policy = await resolveEffectivePolicy(admin, userId, effectiveAgentId, tokenOverlay);
          if (!policy.ok) return toolError(body.id, `upstream: ${policy.reason}`);
          return toolOk(body.id, { effective_policy: policy.policy });
        }
        if (name === "preflight_order") {
          const aidCheck = validateAgentId(args.agentId);
          if (!aidCheck.ok) return toolError(body.id, `validation: preflight_order: ${aidCheck.error}`);
          if (patPolicy?.agentId && aidCheck.agentId && aidCheck.agentId !== patPolicy.agentId) {
            return toolError(body.id, "blocked: this PAT is pinned to a specific agent and cannot preflight a different agentId");
          }
          const notional = typeof args.notional_usd === "number" ? args.notional_usd : Number(args.notional_usd);
          if (!Number.isFinite(notional) || notional <= 0) {
            return toolError(body.id, "validation: preflight_order requires notional_usd > 0");
          }
          const exchange = String(args.exchange ?? "").trim().toLowerCase();
          const pair = String(args.pair ?? "").trim();
          const market = typeof args.market === "string" ? args.market : "spot";
          const rawAction = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
          const action = !rawAction || rawAction === "trade_cex" || rawAction === "execute_trade"
            ? "entry"
            : rawAction;
          const leverage = typeof args.leverage === "number" && Number.isFinite(args.leverage) ? args.leverage : undefined;
          const hasStopLoss = typeof args.has_stop_loss === "boolean" ? args.has_stop_loss : undefined;
          const stopLossPct = typeof args.stop_loss_pct === "number" && Number.isFinite(args.stop_loss_pct) ? args.stop_loss_pct : undefined;
          const effectiveAgentId = patPolicy?.agentId ?? aidCheck.agentId ?? null;
          const [gate, policy] = await Promise.all([
            checkGate(admin, userId, {
              notionalUsd: notional,
              pair,
              venue: exchange,
              leverage,
              market: market as "spot" | "futures" | "perps" | "prediction" | "defi",
              action,
              hasStopLoss,
              stopLossPct,
              tokenPolicy: tokenOverlay,
            }, effectiveAgentId),
            resolveEffectivePolicy(admin, userId, effectiveAgentId, tokenOverlay),
          ]);
          return toolOk(body.id, {
            allowed: gate.ok,
            reason: gate.ok ? null : gate.reason,
            effective_policy: policy.ok ? policy.policy : null,
            ...(policy.ok ? {} : { policy_error: policy.reason }),
          });
        }
        if (name === "daily_prep") {
          return handleDailyPrep(
            { admin, userId, supaUrl, authHeader, viaPat, scopes, callEdge, hop },
            body.id, args,
          );
        }
        if (name === "list_open_orders") {
          // Shared open-orders fan-out (same reader + per-venue envelope as
          // agent-chat kind=open_orders): one connectionId, one venue slug,
          // or every connection (capped). A single-target resolve would
          // re-narrow what the server already fans out — see read_live_datum.
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: list_open_orders: ${venueCheck.error}`);
            args = { ...args, exchange: venueCheck.venue };
          }
          if (typeof args.pair === "string" && args.pair.trim() !== "") {
            const pairCheck = validatePairSymbol(args.pair);
            if (!pairCheck.ok) return toolError(body.id, `validation: list_open_orders: ${pairCheck.error}`);
            args = { ...args, symbol: pairCheck.value };
          }
          return readResult(body.id, "open_orders read", await executeOpenOrdersRead(args, readDeps));
        }
        if (name === "list_fills") {
          // Read-only executions read (Activity history, never Diary rows:
          // one closed position already yields one NET-pnl row via
          // read_closed_pnl, so fills must not be written as trades).
          // No writeGate here (same as list_open_orders).
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: list_fills: ${venueCheck.error}`);
          }
          if (typeof args.pair === "string" && args.pair.trim() !== "") {
            const pairCheck = validatePairSymbol(args.pair);
            if (!pairCheck.ok) return toolError(body.id, `validation: list_fills: ${pairCheck.error}`);
          }
          const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, { exchange: args.exchange, connectionId: args.connectionId });
          if (!target.ok) return toolError(body.id, `not_found: order target failed: ${target.error}`);
          const market = typeof args.market === "string" ? args.market.toLowerCase() : "all";
          if (market !== "spot" && market !== "futures" && market !== "all") {
            return toolError(body.id, "validation: list_fills market must be spot|futures|all");
          }
          const days = args.days === undefined ? 30 : Number(args.days);
          if (!Number.isFinite(days) || days < 1 || days > 90) {
            return toolError(body.id, "validation: list_fills days must be 1..90 (default 30)");
          }
          const limit = args.limit === undefined ? 100 : Number(args.limit);
          if (!Number.isFinite(limit) || limit < 1 || limit > 500) {
            return toolError(body.id, "validation: list_fills limit must be 1..500 (default 100)");
          }
          const sinceMs = Date.now() - Math.round(days * 86_400_000);
          const want = typeof args.pair === "string" ? args.pair.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
          const matchPair = (symbol: unknown) =>
            !want || String(symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "") === want;
          const fills: Array<Record<string, unknown>> = [];
          // 60s each: the futures walk carries its own 30s budget and must
          // throw loud server-side rather than die to our client timeout.
          if (market === "spot" || market === "all") {
            const out = await callEdge(supaUrl, authHeader, "cex-proxy", {
              action: "spotFills", connectionId: target.connectionId, sinceMs,
            }, 60000, hop);
            for (const f of ((out as { fills?: unknown[] }).fills ?? [])) {
              if (f && typeof f === "object") fills.push({ ...(f as Record<string, unknown>), market: "spot" });
            }
          }
          if (market === "futures" || market === "all") {
            const out = await callEdge(supaUrl, authHeader, "cex-proxy", {
              action: "futuresFills", connectionId: target.connectionId, sinceMs,
            }, 60000, hop);
            for (const f of ((out as { fills?: unknown[] }).fills ?? [])) {
              if (f && typeof f === "object") fills.push({ ...(f as Record<string, unknown>), market: "futures" });
            }
          }
          const rows = fills.filter((f) => matchPair(f.symbol));
          // Cap-safe: slimmed display columns, most-recent-first page under
          // the tool-message budget with full totals + next_cursor — never
          // a raw dump for toolOk to cut mid-JSON.
          return toolOk(body.id, buildMcpFillsPayload({
            exchange: target.exchange, market, sinceMs,
            fills: rows, limit: Math.floor(limit),
          }));
        }
        if (name === "read_closed_pnl") {
          // Read-only realized-PnL read (the Diary-sync feed). No writeGate.
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: read_closed_pnl: ${venueCheck.error}`);
          }
          if (typeof args.pair === "string" && args.pair.trim() !== "") {
            const pairCheck = validatePairSymbol(args.pair);
            if (!pairCheck.ok) return toolError(body.id, `validation: read_closed_pnl: ${pairCheck.error}`);
          }
          const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, { exchange: args.exchange, connectionId: args.connectionId });
          if (!target.ok) return toolError(body.id, `not_found: order target failed: ${target.error}`);
          const days = args.days === undefined ? 30 : Number(args.days);
          if (!Number.isFinite(days) || days < 1 || days > 90) {
            return toolError(body.id, "validation: read_closed_pnl days must be 1..90 (default 30)");
          }
          const limit = args.limit === undefined ? 100 : Number(args.limit);
          if (!Number.isFinite(limit) || limit < 1 || limit > 500) {
            return toolError(body.id, "validation: read_closed_pnl limit must be 1..500 (default 100)");
          }
          const sinceMs = Date.now() - Math.round(days * 86_400_000);
          const want = typeof args.pair === "string" ? args.pair.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
          const out = await callEdge(supaUrl, authHeader, "cex-proxy", {
            action: "closedPnl", connectionId: target.connectionId, sinceMs,
          }, 60000, hop);
          type PnlRow = { symbol?: unknown; pnl?: unknown; fees?: unknown; closedAt?: unknown };
          const filtered = (((out as { trades?: unknown[] }).trades ?? []) as PnlRow[])
            .filter((t) => !want || String(t.symbol ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "") === want);
          // Cap-safe: totals over the FULL window, slimmed most-recent-first
          // page under the tool-message budget with next_cursor — never a
          // raw dump for toolOk to cut mid-JSON.
          return toolOk(body.id, buildMcpPnlPayload({
            exchange: target.exchange, sinceMs,
            rows: filtered as Array<Record<string, unknown>>,
            limit: Math.floor(limit),
          }));
        }
        if (name === "reconcile_realized_pnl") {
          // Count the venue's realized LOSSES against the daily risk
          // counters. A trade closed by the venue's own stop never goes
          // through the close path, so without this the daily loss cap
          // cannot fire on it. Uses "exit" intent so kill-switch or propose-only
          // never blocks realized-loss accounting or daily window rolls.
          const gate = await writeGate("reconcile_realized_pnl", "exit");
          if (!gate.ok) return gate.response;
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: reconcile_realized_pnl: ${venueCheck.error}`);
          }
          const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, { exchange: args.exchange, connectionId: args.connectionId });
          if (!target.ok) return toolError(body.id, `not_found: order target failed: ${target.error}`);
          // ── ROLL AN EXPIRED DAILY WINDOW ──
          //
          // THE RECONCILE IS THE MACHINE'S HEARTBEAT, AND THIS IS WHERE
          // THE WINDOW MUST ROLL.
          //
          // The window is rolled by `checkGate` on the ORDER path, and
          // `checkGate` is only reached when an order is placed. A machine
          // whose evidence gate refuses every cycle never places an order,
          // so it never reaches it — its window never rolls and its daily
          // caps stay consumed while nothing is exposed.
          //
          // Observed live: a window started 2026-10-21 06:27:24Z, and the
          // account still carried $177.48 of the $500 daily-notional budget
          // and 20 of 120 trades against a FLAT book.
          //
          // The trade loop reconciles EVERY cycle and BEFORE the evidence
          // gate, so this handler is the one server call an idle,
          // evidence-blocked machine still makes. Rolling here means the
          // machine recovers its own budget whether or not anyone is
          // watching, and whether or not there are losses to record.
          //
          // The roll is the SAME compare-and-set RPC the order path uses,
          // so it is exactly-once and cannot double-fire. A failure here
          // must NOT fail the reconcile: the counters are still correct to
          // reconcile against, and the order path rolls before it uses
          // them.
          try {
            const rolled = await rollDailyWindowIfExpired(admin, userId);
            if (rolled) {
              console.log("[reconcile] the expired daily window was rolled");
            }
          } catch (e) {
            logServer(corr, "the daily window roll failed:", (e as Error)?.message ?? e);
          }
          const days = args.days === undefined ? 2 : Number(args.days);
          if (!Number.isFinite(days) || days < 1 || days > 30) {
            return toolError(body.id, "validation: reconcile_realized_pnl days must be 1..30 (default 2)");
          }
          const sinceMs = Date.now() - Math.round(days * 86_400_000);
          const out = await callEdge(supaUrl, authHeader, "cex-proxy", {
            action: "closedPnl", connectionId: target.connectionId, sinceMs,
          }, 60000, hop);
          const rawTrades = ((out as { trades?: unknown[] }).trades ?? []) as Array<Record<string, unknown>>;

          // ── THE FILLS: THE DECISIVE OWNERSHIP SIGNAL ──
          //
          // The reservations are keyed on the VENUE'S OWN ORDER ID, and
          // a KuCoin futures fill carries that `orderId` on the fill
          // row. So the fills' order ids answer the ownership question
          // exactly, where the symbol-and-window rule can only suggest.
          //
          // Observed live: the account owner's own SOL/USDT scalps
          // (qty 0.5, ~$52.76) were booked as the MACHINE's losses
          // (-$0.0643 and -$0.0468, so $0.1111 against a $12 cap)
          // because a machine SOL/USDT reservation was still open, and
          // an OPEN reservation covers everything after it. The
          // window rule cannot tell that case apart.
          //
          // A fill read failure must NOT fail the reconcile: the
          // window rule still decides, which is the old behaviour.
          const fillOrderIdsByTrade = new Map<string, string[]>();
          let fillReadDiagnostic = "the fills read was not attempted";
          try {
            const fillsOut = await callEdge(supaUrl, authHeader, "cex-proxy", {
              action: "futuresFills", connectionId: target.connectionId, sinceMs,
            }, 60000, hop);
            const rawFills = ((fillsOut as { fills?: unknown[] }).fills ?? []) as Array<Record<string, unknown>>;
            fillReadDiagnostic = `the venue returned ${rawFills.length} fills`;
            const fills = rawFills.map((f) => ({
              symbol: String(f.symbol ?? "").trim().toUpperCase(),
              orderId: String(f.orderId ?? "").trim(),
              execTime: Number(f.execTime ?? 0),
            })).filter((f) => f.symbol && f.orderId && Number.isFinite(f.execTime) && f.execTime > 0);
            if (fills.length > 0) {
              // A closed trade's fills are the ones on its symbol whose
              // exec time falls inside its holding window.
              for (const t of rawTrades) {
                const tradeId = String(t.id ?? "");
                if (!tradeId) continue;
                const sym = String(t.symbol ?? "").trim().toUpperCase();
                if (!sym) continue;
                const opened = Number(t.openedAt ?? 0);
                const closed = Number(t.closedAt ?? 0);
                if (!Number.isFinite(opened) || !Number.isFinite(closed) || closed <= 0) continue;
                const ids = fills
                  .filter((f) => f.symbol === sym && f.execTime >= opened - 5_000 && f.execTime <= closed + 5_000)
                  .map((f) => f.orderId);
                if (ids.length > 0) fillOrderIdsByTrade.set(tradeId, ids);
              }
              fillReadDiagnostic += `; ${fillOrderIdsByTrade.size} of ${rawTrades.length} closed trades got their fill order ids`;
            }
          } catch (e) {
            logServer(corr, "the fills read failed; falling back to the window rule:", (e as Error)?.message ?? e);
            fillReadDiagnostic = `the fills read FAILED, the window rule decided instead (ref ${corr})`;
          }

          const venueTrades = rawTrades.map((t) => {
            const tradeId = String(t.id ?? "");
            const fillOrderIds = fillOrderIdsByTrade.get(tradeId);
            return {
              id: tradeId,
              symbol: String(t.symbol ?? ""),
              side: t.side == null ? null : String(t.side),
              pnl: Number(t.pnl ?? 0),
              fees: Number(t.fees ?? 0),
              closedAt: (t.closedAt ?? null) as number | string | null,
              // The OPEN time — the trade's holding window needs both
              // ends, and the ownership filter matches the trade's
              // window against the machine's reservation window.
              openedAt: (t.openedAt ?? null) as number | string | null,
              // The fill order ids, when the venue documented them.
              ...(fillOrderIds && fillOrderIds.length > 0 ? { fillOrderIds } : {}),
            };
          });

          // The ledger: which trades have already been counted.
          const { data: ledgerRows, error: ledgerErr } = await admin
            .from("realized_pnl_ledger")
            .select("venue_trade_id, pnl_usd, fees_usd")
            .eq("user_id", userId)
            .limit(2000);
          if (ledgerErr) {
            logServer(corr, "ledger read failed:", ledgerErr.message);
            return toolError(body.id, internalErrorText(corr));
          }
          const ledger = (ledgerRows ?? []).map((r) => ({
            venue_trade_id: String(r.venue_trade_id ?? ""),
            pnl_usd: Number(r.pnl_usd ?? 0),
            fees_usd: Number(r.fees_usd ?? 0),
          }));

          // THE MACHINE'S OWN TRADES. The reservations are the record
          // of the orders THIS machine placed, keyed on the venue's
          // order id. A venue closed trade with no matching reservation
          // is the account OWNER's own manual trading (or another
          // actor's) and must not count against the machine's daily
          // loss cap.
          //
          // Without this filter the reconciler booked every venue
          // trade on the account as the machine's loss: a 30-day
          // reconcile counted 55 of the owner's manual trades as
          // -$422.40 of the machine's losses, pushed the counter over
          // its $12 cap, and tripped the server's circuit breaker.
          const { data: reservationRows, error: reservationErr } = await admin
            .from("trade_reservations")
            .select("venue_order_id, symbol, notional_usd, reserved_at, released_at, actor")
            .eq("user_id", userId)
            // ONLY THE MACHINE'S RESERVATIONS COUNT.
            //
            // The account is SHARED: the owner trades it through the same
            // app live path, which creates the same reservations. Without
            // the actor filter, "is there a reservation covering this
            // trade" answers "yes" for the owner's own trades too, and
            // their losses are booked against the MACHINE's daily loss
            // cap.
            //
            // Observed live on 2026-10-22: two owner SOL/USDT scalps
            // were booked as the machine's losses ($0.114 against a $12
            // cap) while the machine had fired ZERO trades — and the
            // exact-fill-order-id rule could not separate them, because
            // the owner's own fills ARE in the reservation set.
            .eq("actor", "machine")
            .limit(2000);
          if (reservationErr) {
            logServer(corr, "the machine's reservation read failed:", reservationErr.message);
            return toolError(body.id, internalErrorText(corr));
          }
          const reservations = (reservationRows ?? []).map((r) => ({
            venue_order_id: String(r.venue_order_id ?? ""),
            symbol: String(r.symbol ?? ""),
            notional_usd: Number(r.notional_usd ?? 0),
            reserved_at: r.reserved_at ?? null,
            released_at: r.released_at ?? null,
            actor: String(r.actor ?? "owner"),
          }));

          const plan = planRealizedPnlReconcile(venueTrades, ledger, reservations);

          // Record the loss against the daily counters, then write the
          // ledger rows. The ledger write is what makes this idempotent,
          // so it goes FIRST: if the counter update then fails, the next
          // run sees the trade as already counted and does not
          // double-count it. The reverse order could double-count.
          // ── UN-BOOK THE MISBOOKED ROWS ──
          //
          // The ownership filter now comes BEFORE the ledger check, so
          // a row booked under the weaker symbol-and-window rule is
          // re-examined under the decisive fill-order-id rule. When it
          // is rejected, the row is deleted and its loss is returned to
          // the budget — otherwise a wrongly-booked trade would stay
          // charged to the machine forever.
          let unbooked = 0;
          let unbookedLossUsd = 0;
          if (plan.misbooked.length > 0) {
            const ids = plan.misbooked.map((m) => m.id);
            const { error: delErr } = await admin
              .from("realized_pnl_ledger")
              .delete()
              .eq("user_id", userId)
              .in("venue_trade_id", ids);
            if (delErr) {
              logServer(corr, `the misbooked ledger rows could not be deleted: ${delErr.message}`);
            } else {
              unbooked = ids.length;
              unbookedLossUsd = plan.misbooked.reduce((a, m) => a + Math.max(0, -Number(m.pnl ?? 0)), 0);
              // THE COUNTER IS DERIVED FROM THE LEDGER. The ledger is
              // the record of what was booked, so the counter is the
              // sum of the SURVIVING rows — recomputed in ONE write,
              // never set to zero on the way (a zero in between would
              // read as "no loss yet" and could let the breaker lapse).
              const { data: after } = await admin
                .from("realized_pnl_ledger")
                .select("pnl_usd")
                .eq("user_id", userId);
              const truth = (after ?? []).reduce((a, r) => a + Math.max(0, -Number(r.pnl_usd ?? 0)), 0);
              await admin
                .from("risk_limits")
                .update({ daily_realized_loss_usd: truth, updated_at: new Date().toISOString() })
                .eq("user_id", userId);
            }
          }

          let recorded = 0;
          let recordError: string | null = null;
          if (plan.toCount.length > 0) {
            const { error: insErr } = await admin.from("realized_pnl_ledger").upsert(
              plan.toCount.map((t) => ({
                user_id: userId,
                venue_trade_id: t.id,
                exchange: target.exchange,
                symbol: t.symbol,
                side: t.side ?? null,
                pnl_usd: t.pnl,
                fees_usd: Number(t.fees ?? 0),
                closed_at: t.closedAt == null ? null : new Date(Number(t.closedAt) || Date.parse(String(t.closedAt))).toISOString(),
              })),
              { onConflict: "user_id,venue_trade_id", ignoreDuplicates: true },
            );
            if (insErr) {
              logServer(corr, `ledger write failed: ${insErr.message}`);
              recordError = internalErrorText(corr);
            } else {
              recorded = plan.toCount.length;
              // The counter stores a POSITIVE loss; the venue reports a
              // NEGATIVE pnl. Only the LOSSES move the daily loss cap.
              const loss = lossFromPnl(plan.lossToRecordUsd > 0 ? -plan.lossToRecordUsd : 0);
              if (loss > 0) {
                // THE LOSS ONLY — NOT A TRADE.
                //
                // `recordTrade` increments daily_trade_count by 1
                // unconditionally, and this trade was ALREADY counted
                // when it was placed. Counting it again spends the
                // day's trade budget twice for one trade. The daily
                // trade count is TRADES PLACED; the reconciler books a
                // loss for a trade that was already placed.
                await recordRealizedLossOnly(admin, userId, -loss);
              }
            }
          }

          // ── RELEASE THE NOTIONAL THE VENUE'S OWN EXIT HELD ──
          //
          // A venue-native stop or take-profit fills on the venue's
          // SEPARATE stop-order book and closes the position. The app
          // never places a close and never cancels anything, so the
          // entry's reservation was never released and the daily
          // notional budget kept a position that no longer existed.
          //
          // Observed live on 2026-10-21: eight real round trips, all
          // closed by the venue's own legs, and five of seven
          // reservations still OPEN afterwards, holding $295.22 of the
          // $500 budget while the account was FLAT. The machine had
          // $27 of budget left and refused to trade.
          //
          // The release is by SYMBOL and is exactly-once (the RPC takes
          // the oldest open reservation and marks it released), so
          // running this repeatedly is safe. Only symbols with a
          // CLOSED trade are considered — a symbol with an open
          // position still needs its notional reserved.
          let releasedNotional = 0;
          const releasedSymbols: string[] = [];
          try {
            const { releaseTradeReservationForSymbol } = await import("../_shared/risk-gate.ts");
            // ── THE CLOSED SYMBOLS, NOT THE COUNTED ONES ──
            //
            // A reservation is released when the position behind it is
            // CLOSED, whoever placed it. The notional is a statement
            // about OCCUPIED CAPITAL, not about who earned the loss.
            //
            // Driving this from `plan.toCount` was wrong: the owner's
            // trades are deliberately NOT counted (that is what the
            // actor filter does), so their reservations were never
            // released and the machine's notional budget stayed held
            // by the owner's closed positions.
            //
            // Observed live on 2026-10-22: the account was FLAT and the
            // machine had fired ZERO trades, yet daily_notional_usd
            // read $208.68 of the $500 budget and daily_trade_count
            // read 4 of 120 — every dollar of it the owner's own.
            //
            // So the release uses EVERY symbol with a closed trade in
            // the window: the counted ones and the excluded ones alike.
            const closedSymbols = [...new Set(
              venueTrades.map((t) => String(t.symbol ?? "")).filter((s) => s),
            )];
            for (const sym of closedSymbols) {
              const released = await releaseTradeReservationForSymbol(
                admin as unknown as Parameters<typeof releaseTradeReservationForSymbol>[0],
                userId,
                sym,
              );
              if (released > 0) {
                releasedNotional += released;
                releasedSymbols.push(sym);
              }
            }
          } catch (e) {
            logServer(corr, `reservation release skipped: ${(e as Error).message.slice(0, 120)}`);
          }

          return toolOk(body.id, {
            exchange: target.exchange,
            sinceMs,
            venueTrades: venueTrades.length,
            counted: recorded,
            lossRecordedUsd: recordError ? 0 : Number(plan.lossToRecordUsd.toFixed(6)),
            alreadyCounted: plan.alreadyCounted.length,
            notLosses: plan.notLosses.length,
            // The trades skipped because they were NOT the machine's
            // — the account owner's own manual trading. Reported so
            // the skip is VISIBLE: a silent skip reads like a
            // reconcile that found nothing to do.
            notOurs: plan.notOurs.length,
            // The rows the ownership rule REJECTED and that were
            // un-booked, with the loss returned. Reported so the
            // correction is visible rather than silent.
            unbookedMisbooked: unbooked,
            unbookedLossUsd: Number(unbookedLossUsd.toFixed(6)),
            skipped: plan.skipped,
            notionalReleasedUsd: Number(releasedNotional.toFixed(6)),
            notionalReleasedFor: releasedSymbols,
            // HOW THE OWNERSHIP WAS DECIDED. The fill-order-id rule is
            // decisive; the symbol-and-window rule is the fallback for
            // venues that do not document an order id on the fill. A
            // silent fallback to the weaker rule must be VISIBLE — it is
            // the difference between "the owner's trades were excluded
            // because we PROVED they were not ours" and "we could not
            // tell, and guessed in the machine's favour".
            ownershipEvidence: fillReadDiagnostic,
            ...(recordError ? { error: recordError } : {}),
          });
        }
        if (name === "cancel_order") {
          // CANCEL intent: never blocked by the kill switch (D4). cex-proxy's
          // `cancelOrder` takes no gate — a resting order must be killable
          // exactly when the account is being wound down.
          const gate = await writeGate("cancel_order", "cancel");
          if (!gate.ok) return gate.response;
          const orderId = typeof args.orderId === "string" ? args.orderId : "";
          if (!orderId) return toolError(body.id, "validation: cancel_order needs orderId");
          if (typeof args.exchange === "string" && args.exchange.trim() !== "") {
            const venueCheck = validateVenueSlug(args.exchange);
            if (!venueCheck.ok) return toolError(body.id, `validation: cancel_order: ${venueCheck.error}`);
          }
          const target = await resolveOrderTarget(admin as unknown as ConnectionAdmin, userId, { exchange: args.exchange, connectionId: args.connectionId });
          if (!target.ok) return toolError(body.id, `not_found: order target failed: ${target.error}`);
          let out: unknown;
          try {
            out = await callEdge(supaUrl, authHeader, "cex-proxy", {
              action: "cancelOrder", connectionId: target.connectionId, orderId,
              ...(typeof args.pair === "string" && args.pair ? { symbol: args.pair } : {}),
              ...(typeof args.market === "string" && args.market ? { category: args.market === "futures" ? "linear" : "spot" } : {}),
            }, 30000, hop);
          } catch (e) {
            logServer(corr, "cancel_order rejected:", e instanceof Error ? e.message : e);
            // X3 (VKS5-F4): a definite 4xx refusal is `failed`; a 499 / 5xx /
            // transport failure is `unknown` (the cancel may have reached the
            // venue).
            const verdict = classifyWriteThrow(e);
            try {
              await admin.from("agent_action_log").insert({
                user_id: userId, action_type: "trade_cex",
                status: verdict.kind === "unknown" ? "unknown" : "failed",
                params: { mcp_cancel: true, ticket: args, resolved: { connectionId: target.connectionId, exchange: target.exchange } },
                result: { outcome: verdict.kind, status: verdict.status, error: e instanceof Error ? e.message : String(e) },
                decided_via: "mcp-yolo",
              });
            } catch { /* the honest answer must not depend on the audit row */ }
            return answerWriteThrow(body.id, "cancel_order", e, corr);
          }
          // B4e-F5: a cancel the venue refused is not a cancel.
          // X2: a payload failure is the UNKNOWN class.
          const execStatus = writeLogStatus(out);
          await admin.from("agent_action_log").insert({
            user_id: userId, action_type: "trade_cex", status: execStatus,
            params: { mcp_cancel: true, ticket: args, resolved: { connectionId: target.connectionId, exchange: target.exchange } }, result: out, decided_via: "mcp-yolo",
          });
          return answerWrite(body.id, "cancel_order", out);
        }
        if (name === "reserve_sweep") {
          // Dry-run previews plan with zero venue writes (no YOLO gate —
          // planning moves nothing); live fire re-checks trade:execute +
          // YOLO eligibility per call via the shared write gate.
          if (args.dryRun !== false) {
            return handleReserveSweep(
              { admin, userId, supaUrl, authHeader, viaPat, scopes, callEdge, hop },
              body.id,
              args,
            );
          }
          const reserveGate = await writeGate("reserve_sweep", "entry");
          if (!reserveGate.ok) return reserveGate.response;
          return handleReserveSweep(
            { admin, userId, supaUrl, authHeader, viaPat, scopes, callEdge, hop },
            body.id,
            args,
          );
        }
        if (name === "execute_trade") {
          // ENTRY intent, deliberately — this tool exposes NO reduce-only
          // field. The property set is declared in tools.ts:357-378 and closed
          // with `additionalProperties: false`, so a caller that sends
          // `reduceOnly` is refused as an unknown field (tools.ts:599-603)
          // before any dispatch; `d4-gate_test.ts` pins that. A reduce-only
          // exit is `close_position`, which passes as an EXIT intent. cex-proxy
          // still classifies every order that reaches it (classifyCexExit) and
          // gates whatever it cannot prove is an exit.
          const gate = await writeGate("execute_trade", "entry");
          if (!gate.ok) return gate.response;
          return handleExecuteTrade(
            { admin, userId, supaUrl, authHeader, viaPat, scopes, patPolicy, callEdge, hop },
            body.id, args,
          );
        }
        if (name === "read_rwa" || name === "compare_execution" || name === "read_launchpads") {
          // Shared chat readers (agent-chat/rwa.ts, compare-execution.ts,
          // launchpads.ts): same args, same payload. Their own validation /
          // "data unavailable" refusals are safe text and pass through
          // labelled; anything else stays the generic upstream envelope.
          const out = name === "read_rwa"
            ? await executeRwaRead(args, { supaUrl })
            : name === "read_launchpads"
            ? await executeLaunchpadsRead(args, { supaUrl, authHeader })
            : await executeCompareExecution(args, readDeps);
          const err = (out as { error?: unknown; code?: unknown; hint?: unknown });
          if (typeof err.error === "string" && (err.code === "validation" || err.error.startsWith("validation:"))) {
            return toolError(body.id, `validation: ${err.error.replace(/^validation:\s*/, "")}`, err.hint ? { hint: err.hint } : undefined);
          }
          if (typeof err.error === "string" && err.code === "upstream") {
            return toolError(body.id, `upstream: ${err.error}`, err.hint ? { hint: err.hint } : undefined);
          }
          return readResult(body.id, `${name} read`, out);
        }
        if (name === "read_user_profile") {
          // One-call planning profile (same reader as agent-chat): failed legs
          // are named in `gaps`, never zero.
          return readResult(body.id, "user profile read", await executeUserProfileRead(readDeps));
        }
        if (isWatchTool(name)) {
          // Notify-only market watches through agent-jobs' own handler.
          return handleWatchTool(
            { admin, userId, supaUrl, authHeader, viaPat, scopes, callEdge, hop },
            body.id, name, args,
          );
        }
        if (isTonDefiTool(name)) {
          // STON.fi liquidity / farms: a read, or an approval card that is
          // only recorded (the user signs in-app, Portfolio → TON DeFi).
          const tctx = { admin, userId, supaUrl, authHeader, viaPat, scopes, callEdge, hop };
          return name === TON_DEFI_READ
            ? handleTonDefiRead(tctx, body.id, args, { readDeps })
            : handleTonDefiCard(tctx, body.id, name, args, corr);
        }
        if (isChatCard(name)) {
          return handleChatCard(
            { admin, userId, supaUrl, authHeader, viaPat, scopes, callEdge, hop },
            body.id, name, args, corr,
          );
        }
        if (name === "read_news_brief") {
          // Shared keyword-matched headlines reader (same RSS fan-out +
          // clustering as agent-chat). Optional pair narrows to one asset;
          // unknown pairs match nothing with an honest note, never invented.
          return readResult(body.id, "news brief read", await executeNewsBriefRead(args));
        }
        if (name === "get_insights") {
          // Shared cross-signal rollup (same aggregator as agent-chat):
          // market regime, account performance, and news substance in one
          // read. Every argument is parsed defensively and rejected BEFORE
          // the fan-out, so a bad call costs no upstream work.
          const daysRaw = args.days;
          const days = daysRaw === undefined || daysRaw === null ? 30 : daysRaw;
          if (typeof days !== "number" || !Number.isFinite(days) || !Number.isInteger(days) || days < 1 || days > 90) {
            return toolError(body.id, "validation: get_insights: days must be an integer between 1 and 90");
          }
          const notionalRaw = args.notional_usd;
          const notionalUsd = notionalRaw === undefined || notionalRaw === null ? 10000 : notionalRaw;
          if (typeof notionalUsd !== "number" || !Number.isFinite(notionalUsd) || notionalUsd <= 0) {
            return toolError(body.id, "validation: get_insights: notional_usd must be a positive number");
          }
          const feeRaw = args.fee_bps;
          const feeBps = feeRaw === undefined || feeRaw === null ? 5 : feeRaw;
          if (typeof feeBps !== "number" || !Number.isFinite(feeBps) || feeBps < 0 || feeBps > 100) {
            return toolError(body.id, "validation: get_insights: fee_bps must be a number between 0 and 100");
          }
          try {
            const payload = await buildInsightsSnapshot(
              { userId, admin, authHeader, supaUrl },
              { days, notionalUsd, feeBps },
            );
            const payloadError = payload && typeof payload === "object" && "error" in payload
              ? (payload as { error?: unknown }).error
              : undefined;
            if (payloadError != null) {
              logServer(corr, "get_insights upstream failed:", String(payloadError).slice(0, 2000));
              return toolError(body.id, "upstream: get_insights: " + String(payloadError));
            }
            return toolOk(body.id, payload);
          } catch (e) {
            logServer(corr, "get_insights threw:", e instanceof Error ? e.message : e);
            return toolError(body.id, internalErrorText(corr));
          }
        }
        if (name === "list_strategies") {
          try {
            const catBody: Record<string, unknown> = { action: "catalog" };
            for (const key of ["venue", "venue_family", "category", "regime", "risk", "runtime", "search"]) {
              if (typeof args[key] === "string" && (args[key] as string).trim()) {
                catBody[key] = (args[key] as string).trim();
              }
            }
            const [cat, inst] = await Promise.all([
              callEdge(supaUrl, authHeader, "strategy-engine", catBody, 15000, hop),
              callEdge(supaUrl, authHeader, "strategy-engine", { action: "list" }, 15000, hop),
            ]);
            const c = cat as { templates?: unknown; total?: unknown; venueFamilies?: unknown };
            return toolOk(body.id, {
              templates: c?.templates ?? [],
              total: c?.total ?? (Array.isArray(c?.templates) ? c.templates.length : 0),
              venueFamilies: c?.venueFamilies ?? undefined,
              instances: (inst as { instances?: unknown })?.instances ?? [],
            });
          } catch (e) {
            logServer(corr, "list_strategies failed:", e instanceof Error ? e.message : e);
            return toolError(body.id, upstreamErrorText(corr));
          }
        }
        if (name === "apply_strategy") {
          const mode = args.mode === "live" ? "live" : "paper";
          if (mode === "live") {
            const gate = await writeGate("apply_strategy", "entry");
            if (!gate.ok) return gate.response;
          } else if (viaPat && !scopes.includes("trade:propose") && !scopes.includes("trade:execute")) {
            return toolError(body.id, "auth: apply_strategy needs the trade:propose scope (mint it in Settings → Harness Access)");
          }
          try {
            const stratParams: Record<string, unknown> = {};
            if (typeof args.venue === "string" && args.venue.trim()) stratParams.venue = args.venue.trim();
            if (typeof args.pair === "string" && args.pair.trim()) stratParams.symbol = args.pair.trim();
            if (typeof args.capital_usd === "number" && Number.isFinite(args.capital_usd)) stratParams.investmentUsd = args.capital_usd;
            const out = await callEdge(supaUrl, authHeader, "strategy-engine", {
              action: "apply",
              templateId: args.template_id,
              preset: args.preset ?? "balanced",
              mode,
              params: stratParams,
              ...(typeof args.idempotency_key === "string" ? { idempotency_key: args.idempotency_key } : {}),
            }, 25000, hop);
            return toolOk(body.id, out);
          } catch (e) {
            logServer(corr, "apply_strategy failed:", e instanceof Error ? e.message : e);
            return toolError(body.id, upstreamErrorText(corr));
          }
        }
        if (name === "read_agent_brain") {
          try {
            const out = await callEdge(supaUrl, authHeader, "strategy-engine", { action: "brain_list" }, 15000, hop);
            return toolOk(body.id, out);
          } catch (e) {
            logServer(corr, "read_agent_brain failed:", e instanceof Error ? e.message : e);
            return toolError(body.id, upstreamErrorText(corr));
          }
        }
        return toolError(body.id, `validation: Unknown tool: ${name ?? "(missing)"}`);
      } catch (e) {
        logServer(corr, "tool call failed:", e instanceof Error ? e.message : e);
        return toolError(body.id, internalErrorText(corr));
      }
    }
    return rpcError(body.id, -32601, `Method not found: ${body.method}`);
  } catch (e) {
    try {
      logServer(corr, "handler failed:", e instanceof Error ? e.message : e);
    } catch {
      // Logging must never fail the error path.
    }
    return fail(500, "internal", internalErrorText(corr));
  }
}, { allowGet: true }));
