/**
 * Cycle-2 reads over MCP: `jw3 profile` (read_user_profile), `jw3 compare`
 * (compare_execution) and `jw3 rwa` (read_rwa). Read-only: nothing here
 * proposes, executes or moves funds. Param builders are pure so bad input
 * fails (exit 2) before any network call.
 */
import { callTool } from "../../mcp.js";
import { fail, needPat } from "../market.js";

type Opts = { json: boolean; url?: string; pat?: string };
type Built = { params: Record<string, unknown> } | { error: string };

const COMPARE_SCOPES = ["cex", "perps", "swap", "rwa"];
const RWA_CLASSES = ["stock", "etf", "metal", "preipo"];
const RWA_SORTS = ["vol", "chg", "prem"];

/** `jw3 compare <side> <asset> <usd>`: side buy|sell (long|short aliases), size in USD > 0. */
export function compareParams(o: { side?: string; asset?: string; usd?: string; scope?: string; holdDays?: string; connectedOnly?: boolean }): Built {
  const s = (o.side ?? "").trim().toLowerCase();
  const side = s === "long" ? "buy" : s === "short" ? "sell" : s;
  if (side !== "buy" && side !== "sell") return { error: "side must be buy|sell (long|short accepted)" };
  const base = (o.asset ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9.]{1,16}$/.test(base)) return { error: "asset must be a symbol like ETH, BTC or TSLA" };
  const usd = Number(o.usd);
  if (!o.usd || !/^\d+(\.\d+)?$/.test(o.usd.trim()) || !(usd > 0)) return { error: "usd must be a USD size > 0" };
  const params: Record<string, unknown> = { side, base, size_usd: usd };
  if (o.scope !== undefined) {
    const scope = o.scope.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
    const bad = scope.find((x) => !COMPARE_SCOPES.includes(x));
    if (!scope.length || bad) return { error: `scope must be a comma list of ${COMPARE_SCOPES.join("|")}` };
    params.scope = [...new Set(scope)];
  }
  if (o.holdDays !== undefined) {
    const d = Number(o.holdDays);
    if (!Number.isFinite(d) || d <= 0 || d > 365) return { error: "hold-days must be > 0 and <= 365" };
    params.hold_days = d;
  }
  if (o.connectedOnly) params.connected_only = true;
  return { params };
}

/** `jw3 rwa [query…] [--cls stock|etf|metal|preipo] [--ids TSLA,NVDA] [--sort vol|chg|prem]`. */
export function rwaParams(o: { query?: string; cls?: string; ids?: string; sort?: string }): Built {
  const params: Record<string, unknown> = {};
  const q = (o.query ?? "").trim();
  if (q) params.query = q.slice(0, 64);
  if (o.cls !== undefined) {
    if (!RWA_CLASSES.includes(o.cls)) return { error: `cls must be one of ${RWA_CLASSES.join(", ")}` };
    params.cls = o.cls;
  }
  if (o.ids !== undefined) {
    const ids = o.ids.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
    if (!ids.length || ids.length > 10) return { error: "ids must be 1..10 comma-separated tickers" };
    params.ids = ids;
  }
  if (o.sort !== undefined) {
    if (!RWA_SORTS.includes(o.sort)) return { error: `sort must be one of ${RWA_SORTS.join(", ")}` };
    params.sort = o.sort;
  }
  return { params };
}

async function readAndPrint(tool: string, built: Built, label: string, opts: Opts): Promise<void> {
  if ("error" in built) {
    console.error(`Bad ${label}: ${built.error} — nothing was called.`);
    process.exitCode = 2;
    return;
  }
  const pat = needPat(opts.pat);
  if (!pat) return;
  let out: unknown;
  try {
    out = await callTool(tool, built.params, pat, opts.url);
  } catch (e) {
    fail(e);
    return;
  }
  // MCP transports the payload as a JSON string — parse once so --json is real JSON.
  if (typeof out === "string") {
    try {
      out = JSON.parse(out) as unknown;
    } catch {
      console.log(out);
      return;
    }
  }
  console.log(JSON.stringify(out, null, opts.json ? 0 : 2));
}

export async function cmdProfile(opts: Opts): Promise<void> {
  await readAndPrint("read_user_profile", { params: {} }, "profile read", opts);
}

export async function cmdCompare(o: Parameters<typeof compareParams>[0], opts: Opts): Promise<void> {
  await readAndPrint("compare_execution", compareParams(o), "compare", opts);
}

export async function cmdRwa(o: Parameters<typeof rwaParams>[0], opts: Opts): Promise<void> {
  await readAndPrint("read_rwa", rwaParams(o), "rwa filter", opts);
}

const LAUNCHPAD_MODES = ["briefing", "board", "token", "calls"];
const LAUNCHPAD_STAGES = ["new", "graduating", "graduated"];

/**
 * `jw3 launchpads [briefing|board|token|calls] [--stage …] [--venue …]
 * [--min-score N] [--query "…"] [--limit N] [--show-risky] [--token venue:address]`
 * → read_launchpads (the in-app agent's own reader). A bare token id as the
 * mode word means mode=token. Venue ids are checked server-side against the
 * live launchpad registry.
 */
export function launchpadsParams(o: {
  mode?: string; stage?: string; venue?: string; minScore?: string; query?: string; limit?: string; showRisky?: boolean; token?: string;
}): Built {
  let mode = (o.mode ?? "").trim().toLowerCase() || "briefing";
  let token = o.token?.trim();
  if (!LAUNCHPAD_MODES.includes(mode) && /^[a-z0-9-]{2,20}:[A-Za-z0-9]{20,64}$/.test(o.mode ?? "")) {
    token = (o.mode ?? "").trim();
    mode = "token";
  }
  if (!LAUNCHPAD_MODES.includes(mode)) return { error: `mode must be one of ${LAUNCHPAD_MODES.join(", ")} (or a <venue>:<address> token id)` };
  const params: Record<string, unknown> = { mode };
  if (mode === "token") {
    if (!token || !/^[a-z0-9-]{2,20}:[A-Za-z0-9]{20,64}$/.test(token)) return { error: "token mode needs --token <venue>:<address>" };
    params.token = token;
  }
  if (o.stage !== undefined) {
    if (!LAUNCHPAD_STAGES.includes(o.stage)) return { error: `stage must be one of ${LAUNCHPAD_STAGES.join(", ")}` };
    params.stage = o.stage;
  }
  if (o.venue !== undefined) {
    if (!/^[a-z0-9-]{2,20}$/.test(o.venue)) return { error: "venue must be a launchpad id like pumpfun" };
    params.venue = o.venue;
  }
  if (o.minScore !== undefined) {
    const n = Number(o.minScore);
    if (!/^\d+(\.\d+)?$/.test(o.minScore) || n > 100) return { error: "min-score must be 0..100" };
    params.min_score = n;
  }
  if (o.query !== undefined && o.query.trim()) params.query = o.query.trim().slice(0, 80);
  if (o.limit !== undefined) {
    const n = Number(o.limit);
    if (!Number.isInteger(n) || n < 1 || n > 15) return { error: "limit must be an integer 1..15" };
    params.limit = n;
  }
  if (o.showRisky) params.show_risky = true;
  return { params };
}

export async function cmdLaunchpads(o: Parameters<typeof launchpadsParams>[0], opts: Opts): Promise<void> {
  await readAndPrint("read_launchpads", launchpadsParams(o), "launchpads read", opts);
}
