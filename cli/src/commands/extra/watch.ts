/**
 * `jw3 watch create|list|cancel` — one-shot market watches over MCP
 * (create_watch / list_watches / cancel_watch), the same watch the in-app
 * agent saves: a Hyperliquid perps market crossing a price, or funding
 * flipping sign. NOTIFY-ONLY: it messages the user once (per quiet mode) and
 * never places an order. Param builders are pure so bad input fails (exit 2)
 * before any network call.
 */
import { callTool } from "../../mcp.js";
import { fail, needPat } from "../market.js";

type Opts = { json: boolean; url?: string; pat?: string };
type Built = { tool: string; params: Record<string, unknown> } | { error: string };

export const WATCH_USAGE =
  "jw3 watch create --coin ETH (--above PRICE | --below PRICE | --funding-flip) [--days 7] [--note \"…\"] [--locale en] [--key RETRY_KEY] [--json]\n" +
  "jw3 watch list [--json]\n" +
  "jw3 watch cancel <watch-id> [--json]";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL_RE = /^\d+(\.\d+)?$/;

/** `jw3 watch <sub> …` → the MCP call, or why not. The server re-validates (coin listed on HL, plan cap, days ≤ max). */
export function watchCall(o: {
  sub?: string; id?: string; coin?: string; above?: string; below?: string; fundingFlip?: boolean;
  days?: string; note?: string; locale?: string; key?: string;
}): Built {
  const sub = (o.sub ?? "").trim().toLowerCase();
  if (sub === "list") return { tool: "list_watches", params: {} };
  if (sub === "cancel") {
    if (!o.id || !UUID_RE.test(o.id)) return { error: "cancel needs the watch id (from `jw3 watch list`)" };
    return { tool: "cancel_watch", params: { id: o.id } };
  }
  if (sub !== "create") return { error: "subcommand must be create|list|cancel" };
  const coin = (o.coin ?? "").trim();
  if (!/^[A-Za-z0-9]{1,20}$/.test(coin)) return { error: "--coin must be a Hyperliquid perps coin, e.g. ETH" };
  const picks = [o.above !== undefined, o.below !== undefined, o.fundingFlip === true].filter(Boolean).length;
  if (picks !== 1) return { error: "pass exactly one of --above PRICE, --below PRICE or --funding-flip" };
  const params: Record<string, unknown> = { coin };
  if (o.fundingFlip) params.kind = "funding_flip";
  else {
    const raw = (o.above ?? o.below ?? "").trim();
    const px = Number(raw);
    if (!DECIMAL_RE.test(raw) || !(px > 0)) return { error: "price must be a positive number" };
    params.kind = o.above !== undefined ? "price_above" : "price_below";
    params.threshold = px;
  }
  if (o.days !== undefined) {
    const d = Number(o.days);
    if (!DECIMAL_RE.test(o.days.trim()) || !(d > 0)) return { error: "--days must be a positive number" };
    params.days = d;
  }
  if (o.note !== undefined && o.note.trim()) params.note = o.note.trim().slice(0, 200);
  if (o.locale !== undefined) {
    if (!/^[a-z]{2}([-_][A-Za-z]{2})?$/.test(o.locale)) return { error: "--locale must be a language code like en or ru" };
    params.locale = o.locale;
  }
  if (o.key !== undefined) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(o.key)) return { error: "--key must be 1..100 chars [A-Za-z0-9_-]" };
    params.idempotency_key = o.key;
  }
  return { tool: "create_watch", params };
}

export async function cmdWatch(o: Parameters<typeof watchCall>[0], opts: Opts): Promise<void> {
  const built = watchCall(o);
  if ("error" in built) {
    console.error(`Bad watch: ${built.error} — nothing was sent.\n${WATCH_USAGE}`);
    process.exitCode = 2;
    return;
  }
  const pat = needPat(opts.pat);
  if (!pat) return;
  let out: unknown;
  try {
    out = await callTool(built.tool, built.params, pat, opts.url);
  } catch (e) {
    fail(e);
    return;
  }
  if (typeof out === "string") {
    try {
      out = JSON.parse(out) as unknown;
    } catch {
      console.log(out);
      return;
    }
  }
  if (opts.json) {
    console.log(JSON.stringify(out));
    return;
  }
  const r = (out ?? {}) as { watch?: Record<string, unknown>; watches?: Array<Record<string, unknown>>; notice?: string; id?: string; state?: string };
  if (built.tool === "create_watch" && r.watch) {
    const w = r.watch;
    console.log(`Watch saved (notify-only, never trades): ${w.kind} ${w.coin}${w.threshold != null ? ` ${w.threshold}` : ""} id=${w.id} expires ${w.expires_at}`);
    if (r.notice) console.log(r.notice);
    return;
  }
  if (built.tool === "list_watches") {
    const ws = r.watches ?? [];
    if (ws.length === 0) console.log("No active or fired watches.");
    for (const w of ws) {
      console.log(`${w.id}  ${w.state}${w.armed === false ? " (unarmed)" : ""}  ${w.kind} ${w.coin}${w.threshold != null ? ` ${w.threshold}` : ""}${w.note ? `  — ${w.note}` : ""}`);
    }
    return;
  }
  console.log(JSON.stringify(out, null, 2));
}
