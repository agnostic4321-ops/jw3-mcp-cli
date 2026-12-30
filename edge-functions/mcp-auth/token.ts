// mcp-token — personal access token management for harness access.
//
// SIWX-JWT authed (requireUser). Actions:
//   list   → active tokens (metadata only, never hashes)
//   create → { name, scopes?, expires_in_days? | expires_at? } → returns the
//            plaintext token ONCE (jw3_mcp_…). Expiry defaults to 90 days
//            (capped at 365); the plaintext leaves the server exactly once.
//   rotate → { id, expires_in_days? | expires_at? } → revokes the named token
//            and mints a same-name/same-scope replacement, returning its
//            plaintext ONCE. trade:execute replacements re-check YOLO.
//   revoke → { id, confirm:true } → soft-revoke. confirm:true is REQUIRED so
//            a stray call cannot kill a live harness; unknown/already-revoked
//            ids 404 instead of reporting success.
// Only the sha256 of the token is stored. Expired tokens never authenticate
// (see _shared/pat.ts). Rate-limited per user.
import { fail, ok, readJson, type RequestCtx } from "../_shared/respond.ts";
import { checkRateLimit, rateLimitedResponse } from "../_shared/rate-limit.ts";
import { getServiceClient } from "../_shared/clients.ts";
import { requireYoloEligible } from "../_shared/execute-guard.ts";
import {
  filterScopes,
  MCP_TOKEN_PREFIX as PREFIX,
  randomSecret,
  sha256Hex,
} from "../_shared/mcp-auth.ts";
import { patPlanRefusal } from "./plan-limits.ts";

/** Default token lifetime (days) when the caller passes no expiry. */
const DEFAULT_EXPIRY_DAYS = 90;
/** Hard cap: no token outlives a year, however it is requested. */
const MAX_EXPIRY_DAYS = 365;
/** Max per-order notional cap allowed on a PAT overlay (mirrors risk-gate hard ceiling). */
const MAX_TOKEN_ORDER_NOTIONAL_USD = 100_000;
const VALID_EXECUTION_MODES = new Set(["inherit", "propose_only", "ask_above_threshold", "autonomous"]);
function normalizeExecutionMode(raw: unknown, scopes: string[]): "propose_only" | "ask_above_threshold" | "autonomous" | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s === "inherit") return scopes.includes("trade:execute") ? "autonomous" : "propose_only";
  if (s === "propose_only" || s === "ask_above_threshold" || s === "autonomous") return s;
  return null;
}
const TOKEN_SELECT_COLS =
  "id,name,prefix,scopes,last_used_at,expires_at,created_at,agent_id,execution_mode,venue_allowlist,symbol_allowlist,max_order_notional_usd";

function parseStringArray(raw: unknown, transform: (s: string) => string): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return null;
  const cleaned = [...new Set(raw.map((v) => transform(String(v ?? "").trim())).filter(Boolean))].slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Resolve the expires_at for a mint from { expires_in_days | expires_at }.
 * Defaults to 90 days; both forms are capped at 365 days out. Past or
 * unparseable dates are a 400, never a silent forever-token.
 */
function resolveExpiry(body: { expires_in_days?: unknown; expires_at?: unknown }):
  | { ok: true; value: string }
  | { ok: false; error: string } {
  const now = Date.now();
  const cap = now + MAX_EXPIRY_DAYS * 86400_000;
  if (body.expires_in_days !== undefined) {
    const days = typeof body.expires_in_days === "string" ? Number(body.expires_in_days) : body.expires_in_days;
    if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) {
      return { ok: false, error: "expires_in_days must be a number > 0 (days)." };
    }
    return { ok: true, value: new Date(now + Math.min(days, MAX_EXPIRY_DAYS) * 86400_000).toISOString() };
  }
  if (body.expires_at !== undefined) {
    const t = new Date(String(body.expires_at)).getTime();
    if (!Number.isFinite(t)) return { ok: false, error: "expires_at must be an ISO date string." };
    if (t <= now) return { ok: false, error: "expires_at must be in the future." };
    return { ok: true, value: new Date(Math.min(t, cap)).toISOString() };
  }
  return { ok: true, value: new Date(now + DEFAULT_EXPIRY_DAYS * 86400_000).toISOString() };
}

export async function handleToken(req: Request, ctx: RequestCtx): Promise<Response> {
  try {
    // Token management (list/create/rotate/revoke) is strictly for interactive
    // SIWX-JWT sessions: a harness PAT (especially a read-only `mcp:read` PAT)
    // must NEVER be able to mint itself a `trade:execute` token, rotate tokens,
    // or revoke other tokens.
    if (ctx.via !== "jwt") {
      return fail(403, "forbidden", "Token management requires an interactive session (JWT) — harness PATs cannot mint, rotate, or revoke tokens.");
    }
    const userId = ctx.userId!;
    const admin = getServiceClient();
    const rl = await checkRateLimit(admin, { bucket: "mcp-token", subject: userId, limit: 20, windowSec: 60, failClosed: true });
    if (!rl.ok) return rateLimitedResponse(rl);

    const jr = await readJson<{
      action?: string; name?: string; id?: string; scopes?: unknown;
      confirm?: unknown; expires_in_days?: unknown; expires_at?: unknown;
      agent_id?: unknown; execution_mode?: unknown; venue_allowlist?: unknown;
      symbol_allowlist?: unknown; max_order_notional_usd?: unknown;
    }>(req, undefined, { maxBytes: 16 * 1024 });
    if (!jr.ok && jr.response.status === 413) return jr.response;
    const body = jr.ok ? (jr.value ?? {}) : {};
    const action = body.action ?? "list";

    if (action === "list") {
      const { data, error } = await admin.from("mcp_tokens")
        .select(TOKEN_SELECT_COLS)
        .eq("user_id", userId).eq("revoked", false)
        .order("created_at", { ascending: false });
      if (error) return fail(500, "internal", "Could not list tokens.");
      return ok({ tokens: data ?? [] });
    }

    if (action === "create") {
      const name = (body.name ?? "").trim().slice(0, 60) || "harness";
      // Scopes: mcp:read (always) + opt-in trade:propose / trade:execute.
      // trade:execute mints ONLY while the user is YOLO-eligible (kill switch
      // off, autonomy != propose_only) — same gate the chat YOLO flow uses.
      const scopes = filterScopes(body.scopes);
      // Plan tiers cap live tokens and their best scope (PLANS_MODE=enforce only).
      const planBlocked = await patPlanRefusal(admin, userId, scopes);
      if (planBlocked) return fail(403, "forbidden", planBlocked);
      if (scopes.includes("trade:execute")) {
        const blocked = await requireYoloEligible(admin, userId);
        if (blocked) {
          return fail(403, "forbidden", `${blocked} Mint trade:propose instead, or adjust Risk first.`);
        }
      }
      const exp = resolveExpiry(body);
      if (!exp.ok) return fail(400, "validation", exp.error);

      const executionModeRaw = body.execution_mode === undefined || body.execution_mode === null || body.execution_mode === ""
        ? "inherit"
        : typeof body.execution_mode === "string" ? body.execution_mode.trim() : "";
      if (!VALID_EXECUTION_MODES.has(executionModeRaw)) {
        return fail(400, "validation", "execution_mode must be propose_only, ask_above_threshold, or autonomous.");
      }
      const executionModeDb = normalizeExecutionMode(executionModeRaw, scopes) ?? "propose_only";
      let maxOrderNotionalUsd: number | null = null;
      if (body.max_order_notional_usd !== undefined && body.max_order_notional_usd !== null && body.max_order_notional_usd !== "") {
        const n = Number(body.max_order_notional_usd);
        if (!Number.isFinite(n) || n <= 0 || n > MAX_TOKEN_ORDER_NOTIONAL_USD) {
          return fail(400, "validation", `max_order_notional_usd must be > 0 and <= ${MAX_TOKEN_ORDER_NOTIONAL_USD}.`);
        }
        maxOrderNotionalUsd = n;
      }
      let agentId: string | null = null;
      if (typeof body.agent_id === "string" && body.agent_id.trim()) {
        const candidate = body.agent_id.trim();
        const { data: ag, error: agErr } = await admin.from("agents")
          .select("id").eq("id", candidate).eq("user_id", userId).maybeSingle();
        if (agErr) return fail(500, "internal", "Could not verify agent_id.");
        if (!ag) return fail(403, "forbidden", "agent_id not found or does not belong to this account.");
        agentId = candidate;
      }
      const venueAllowlist = parseStringArray(body.venue_allowlist, (s) => s.toLowerCase());
      const symbolAllowlist = parseStringArray(body.symbol_allowlist, (s) => s.toUpperCase());

      const secret = PREFIX + randomSecret(32);
      const hash = await sha256Hex(secret);
      const { data, error } = await admin.from("mcp_tokens").insert({
        user_id: userId, name, token_hash: hash, prefix: secret.slice(0, 12), scopes,
        expires_at: exp.value,
        agent_id: agentId,
        execution_mode: executionModeDb,
        venue_allowlist: venueAllowlist,
        symbol_allowlist: symbolAllowlist,
        max_order_notional_usd: maxOrderNotionalUsd,
      }).select(TOKEN_SELECT_COLS).single();
      if (error || !data) return fail(500, "internal", "Could not create token.");
      // Plaintext leaves the server exactly once, in this response.
      return ok({ token: secret, meta: data });
    }

    if (action === "rotate") {
      // Mint-first-then-revoke: the old secret stays live until the
      // replacement row exists, so a failed mint never destroys the only
      // credential (no outage window, unlike revoke-first). No cross-table
      // transaction/RPC exists for an atomic swap, so ordering plus
      // residual reporting is the safety net: if the revoke fails, the new
      // row is rolled back to revoked and the caller is told the old token
      // is unchanged; if even the rollback fails, both ids are reported,
      // never hidden.
      if (!body.id) return fail(400, "validation", "Token id required.");
      const { data: cur, error: curErr } = await admin.from("mcp_tokens")
        .select("id,name,scopes,agent_id,execution_mode,venue_allowlist,symbol_allowlist,max_order_notional_usd")
        .eq("id", body.id).eq("user_id", userId).eq("revoked", false).maybeSingle();
      if (curErr) return fail(500, "internal", "Could not rotate token.");
      if (!cur) return fail(404, "not_found", "Token not found (or already revoked).");
      const row = cur as {
        id: string; name: string; scopes: string[];
        agent_id?: string | null; execution_mode?: string | null;
        venue_allowlist?: string[] | null; symbol_allowlist?: string[] | null;
        max_order_notional_usd?: number | null;
      };
      const scopes = Array.isArray(row.scopes) ? row.scopes : filterScopes(row.scopes);
      if (scopes.includes("trade:execute")) {
        const blocked = await requireYoloEligible(admin, userId);
        if (blocked) {
          return fail(403, "forbidden", `${blocked} Mint trade:propose instead, or adjust Risk first.`);
        }
      }
      const exp = resolveExpiry(body);
      if (!exp.ok) return fail(400, "validation", exp.error);
      const secret = PREFIX + randomSecret(32);
      const hash = await sha256Hex(secret);
      const { data, error } = await admin.from("mcp_tokens").insert({
        user_id: userId, name: row.name, token_hash: hash, prefix: secret.slice(0, 12),
        scopes, expires_at: exp.value,
        agent_id: row.agent_id ?? null,
        execution_mode: normalizeExecutionMode(row.execution_mode, scopes) ?? "propose_only",
        venue_allowlist: row.venue_allowlist ?? null,
        symbol_allowlist: row.symbol_allowlist ?? null,
        max_order_notional_usd: row.max_order_notional_usd ?? null,
      }).select(TOKEN_SELECT_COLS).single();
      if (error || !data) {
        return fail(500, "internal", "Could not rotate token. The existing token is unchanged.");
      }
      const next = data as { id: string };
      const { error: revErr } = await admin.from("mcp_tokens")
        .update({ revoked: true }).eq("id", row.id).eq("user_id", userId).eq("revoked", false);
      if (revErr) {
        const { error: rbErr } = await admin.from("mcp_tokens")
          .update({ revoked: true }).eq("id", next.id).eq("user_id", userId);
        if (rbErr) {
          return fail(500, "internal", "Rotation incomplete: replacement minted but the old token could not be revoked. Two tokens are live - revoke one manually.", { residual: { old_token_id: row.id, new_token_id: next.id } });
        }
        return fail(500, "internal", "Could not rotate token. The existing token is unchanged.");
      }
      return ok({ token: secret, meta: data, rotated_from: row.id });
    }

    if (action === "revoke") {
      if (!body.id) return fail(400, "validation", "Token id required.");
      // Server-side second factor on top of the UI confirm dialog: a stray
      // or replayed call without explicit confirmation must not kill a live
      // harness. Unknown/already-revoked ids 404 — never a false success.
      if (body.confirm !== true) {
        return fail(400, "validation", "Pass {confirm:true} to confirm revocation — harnesses using this token lose access immediately.");
      }
      const { data: cur, error: curErr } = await admin.from("mcp_tokens")
        .select("id").eq("id", body.id).eq("user_id", userId).eq("revoked", false).maybeSingle();
      if (curErr) return fail(500, "internal", "Could not revoke token.");
      if (!cur) return fail(404, "not_found", "Token not found (or already revoked).");
      const { error } = await admin.from("mcp_tokens")
        .update({ revoked: true }).eq("id", body.id).eq("user_id", userId);
      if (error) return fail(500, "internal", "Could not revoke token.");
      return ok({ revoked: true, id: body.id });
    }

    return fail(400, "validation", `Unknown action: ${action}`);
  } catch (e) {
    return fail(500, "internal", e instanceof Error ? e.message : "mcp-token failed");
  }
}
