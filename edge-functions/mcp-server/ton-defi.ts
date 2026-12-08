// mcp-server/ton-defi.ts — STON.fi (TON) liquidity + farms over MCP.
//
//   read_ton_defi          mode=positions: the user's LP / farm / stake rows
//                          through the in-app agent's own onchain reader
//                          (agent-chat/read-tools fetchOnchainSnapshot, chains
//                          = ton → defiPositions), mode=pools / pool: public
//                          STON.fi API reads (keyless), labelled with whether
//                          JW3 lets the user add liquidity there.
//   propose_ton_liquidity  approval cards: one proposed agent_action_log row
//   propose_ton_farm       (action_type invest / exit_invest) + one Diary feed
//                          row, and a deep link to Portfolio → TON DeFi where
//                          the user reviews the live quote and signs in their
//                          own TON wallet. Nothing here builds or signs a
//                          message, and no executor is ever called.
//
// Why not hop to the `ton-defi` edge fn: it is session-only (harness PATs are
// refused there, `_shared/pat_write_policy_test.ts`), and its builds are the
// in-app signing path. The pool checks below mirror its `unsafeReason` tags so
// a card is refused where the in-app sheet would refuse it; the sheet still
// re-checks everything live (router version, lock, fee cap, entry cap).
import { apyPercent, assetInfo, type AssetInfo, createStonfiClient, displayTonSymbol, STONFI_API_BASE, type StonAsset, tonRawAddress } from "../_shared/stonfi-api.ts";
import { QUOTE_TOKEN_ADDRESSES } from "../_shared/chains.ts";
import { fetchWithTimeout } from "../_shared/http.ts";
import { TON_DEFI_MAX_FEE_PCT } from "../_shared/ton-defi-wire.ts";
import { fetchOnchainSnapshot, type ReadDeps } from "../agent-chat/read-tools.ts";
import { recordProposal } from "./proposal-store.ts";
import { APP_ORIGIN, logServer, toolError, toolOk, type ToolCtx } from "./tools.ts";
import { TON_DEFI_ACTION_TYPE, type TonDefiCardName } from "./ton-defi-tools.ts";

/** Injectable STON.fi fetch (tests stub it; prod = fetchWithTimeout, 6 s). */
export type StonFetch = (url: string, init?: RequestInit) => Promise<Response>;
const defaultFetch: StonFetch = (url, init) => fetchWithTimeout(url, { ...(init ?? {}), timeoutMs: 6_000, boundBody: true });

/** Same tag rule as the ton-defi edge fn's pool list (`SAFE_POOLS_CONDITION`). */
const SAFE_POOLS_CONDITION =
  "pool:dex_major_version:2 & (pool:liquidity:very_high | pool:liquidity:high | pool:liquidity:medium) & " +
  "!pool:liquidity_provision:forbidden & !pool:liquidity_provision:not_recommended";

const DEEP_LINK = `${APP_ORIGIN}/dashboard/portfolio`;
const DECIMAL = /^(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/;

type RawPool = {
  address: string; router_address?: string; token0_address: string; token1_address: string;
  lp_fee?: string; protocol_fee?: string; lp_total_supply_usd?: string | null; lp_price_usd?: string | null;
  apy_1d?: string | null; apy_7d?: string | null; apy_30d?: string | null; volume_24h_usd?: string | null;
  deprecated?: boolean; is_locked?: boolean; tags?: string[];
};
type RawFarm = { minter_address: string; pool_address: string; status: string; apy?: string | null; version?: string; rewards?: Array<{ address: string }> };

export type TonPoolRow = {
  address: string;
  pair: string;
  token0: { symbol: string; address: string };
  token1: { symbol: string; address: string };
  feePct: number | null;
  tvlUsd: number | null;
  apr: number | null;
  volume24hUsd: number | null;
  lpPriceUsd: number | null;
  /** false = the in-app sheet refuses new liquidity here (reason says why). */
  takesLiquidity: boolean;
  reason: string | null;
};

const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** One request-scoped STON.fi reader (asset lookups memoised per call). */
export function stonReader(doFetch: StonFetch = defaultFetch) {
  const client = createStonfiClient({ fetch: (url, init) => doFetch(url, init) });
  async function json<T>(path: string, init?: RequestInit): Promise<T | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await doFetch(`${STONFI_API_BASE}${path}`, { ...(init ?? {}), headers: { Accept: "application/json", ...(init?.headers ?? {}) } });
        if (r.ok) return (await r.json()) as T;
        if (r.status !== 408 && r.status !== 429 && r.status < 500) return null;
      } catch { /* retry once */ }
    }
    throw new Error("STON.fi unavailable");
  }
  const assets = new Map<string, Promise<AssetInfo | null>>();
  const asset = (addr: string): Promise<AssetInfo | null> => {
    const k = tonRawAddress(addr) ?? addr;
    let p = assets.get(k);
    if (!p) {
      p = client.getAsset(addr).then((r) => (r.ok && r.data ? assetInfo(r.data as StonAsset) : null)).catch(() => null);
      assets.set(k, p);
    }
    return p;
  };
  return {
    asset,
    async pool(addr: string): Promise<RawPool | null> {
      const j = await json<{ pool?: RawPool }>(`/v1/pools/${encodeURIComponent(addr)}`);
      return j?.pool?.address ? j.pool : null;
    },
    async topPools(limit: number): Promise<RawPool[]> {
      const j = await json<{ pool_list?: RawPool[] }>("/v1/pools/query", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ condition: SAFE_POOLS_CONDITION, sort_by: ["popularity_index:desc"], limit: Math.min(40, limit * 2) }),
      });
      return j?.pool_list ?? [];
    },
    async pairPools(a: string, b: string): Promise<RawPool[]> {
      const j = await json<{ pool_list?: RawPool[] }>(`/v1/pools/by_market/${encodeURIComponent(a)}/${encodeURIComponent(b)}`);
      return (j?.pool_list ?? []).filter((p) => (p.tags ?? []).includes("pool:dex_major_version:2") && !(p.tags ?? []).includes("pool:liquidity:no"));
    },
    async farms(poolAddr: string): Promise<RawFarm[]> {
      const j = await json<{ farm_list?: RawFarm[] }>(`/v1/farms/by_pool/${encodeURIComponent(poolAddr)}`);
      return j?.farm_list ?? [];
    },
  };
}
export type StonReader = ReturnType<typeof stonReader>;

/**
 * Why the in-app sheet would refuse NEW liquidity in this pool (tag rules of
 * the ton-defi edge fn's `unsafeReason`); null = it takes liquidity. The
 * router version / lock / constant-product checks need the router read and
 * stay with the in-app sheet.
 */
export function poolRefusal(p: RawPool, a0: AssetInfo | null, a1: AssetInfo | null): string | null {
  const tags = Array.isArray(p.tags) ? p.tags : [];
  if (!tags.includes("pool:dex_major_version:2")) return "Only STON.fi v2 pools take new liquidity here";
  if (p.is_locked) return "This pool is locked";
  if (p.deprecated) return "This pool is deprecated";
  if (tags.includes("pool:liquidity_provision:forbidden") || tags.includes("pool:liquidity_provision:not_recommended")) {
    return "STON.fi does not recommend adding liquidity to this pool";
  }
  if (![...tags].some((t) => t === "pool:liquidity:very_high" || t === "pool:liquidity:high" || t === "pool:liquidity:medium")) return "Pool liquidity is too low";
  const fee = feePct(p);
  if (fee !== null && fee > TON_DEFI_MAX_FEE_PCT) return `Pool fee ${fee}% is above the ${TON_DEFI_MAX_FEE_PCT}% limit`;
  if (!a0 || !a1) return "A pool token is unknown to STON.fi";
  if (a0.unsafe || a1.unsafe) return "A pool token is flagged unsafe";
  return null;
}

const feePct = (p: RawPool): number | null => {
  const lp = numOrNull(p.lp_fee), proto = numOrNull(p.protocol_fee);
  return lp === null && proto === null ? null : ((lp ?? 0) + (proto ?? 0)) / 100;
};

const symOf = (a: AssetInfo | null, addr: string): string => {
  const s = a ? a.symbol : displayTonSymbol("?", addr);
  return s === "GRAM" ? "TON" : s;
};

export async function poolRow(r: StonReader, p: RawPool): Promise<TonPoolRow> {
  const [a0, a1] = await Promise.all([r.asset(p.token0_address), r.asset(p.token1_address)]);
  const s0 = symOf(a0, p.token0_address), s1 = symOf(a1, p.token1_address);
  const reason = poolRefusal(p, a0, a1);
  return {
    address: p.address,
    pair: `${s0}/${s1}`,
    token0: { symbol: s0, address: p.token0_address },
    token1: { symbol: s1, address: p.token1_address },
    feePct: feePct(p),
    tvlUsd: numOrNull(p.lp_total_supply_usd),
    apr: apyPercent(p.apy_7d ?? null, p.apy_1d ?? null, p.apy_30d ?? null),
    volume24hUsd: numOrNull(p.volume_24h_usd),
    lpPriceUsd: numOrNull(p.lp_price_usd),
    takesLiquidity: reason === null,
    reason,
  };
}

/** A symbol from JW3's TON list (GRAM = TON) or a TON address → address; null = unknown. */
export function tonTokenAddress(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  if (tonRawAddress(t)) return t;
  const reg = QUOTE_TOKEN_ADDRESSES["ton"] ?? {};
  const want = t.toUpperCase() === "GRAM" ? "TON" : t;
  const hit = Object.entries(reg).find(([sym]) => sym.toLowerCase() === want.toLowerCase());
  return hit ? hit[1] : null;
}

const isAddr = (v: unknown): v is string => typeof v === "string" && tonRawAddress(v.trim()) !== null;
const sameAddr = (a: string, b: string): boolean => {
  const x = tonRawAddress(a), y = tonRawAddress(b);
  return x !== null && x === y;
};

export async function handleTonDefiRead(
  ctx: ToolCtx,
  id: unknown,
  args: Record<string, unknown>,
  deps: { readDeps: ReadDeps; ston?: StonReader },
): Promise<Response> {
  const mode = args.mode === undefined ? "positions" : args.mode;
  if (mode === "positions") {
    const snap = await fetchOnchainSnapshot("ton", deps.readDeps) as Record<string, unknown>;
    if (typeof snap.error === "string") return toolError(id, "upstream: TON wallet read unavailable right now; nothing is known, retry shortly");
    const reads = Array.isArray(snap.reads) ? snap.reads : [];
    if (snap.note === "no wallets connected" || reads.length === 0) {
      return toolOk(id, { positions: [], note: "No TON wallet is linked to this account. Link one in-app (Portfolio → Wallets) to see STON.fi positions." });
    }
    return toolOk(id, {
      positions: Array.isArray(snap.defiPositions) ? snap.defiPositions : [],
      wallets: reads,
      note: Array.isArray(snap.defiPositions) && snap.defiPositions.length
        ? String(snap.defiNote ?? "")
        : "No STON.fi LP, farm or stake positions on the linked TON wallets.",
    });
  }
  const ston = deps.ston ?? stonReader();
  try {
    if (mode === "pool") {
      if (!isAddr(args.pool)) return toolError(id, "validation: read_ton_defi mode=pool needs pool = a TON pool address");
      const p = await ston.pool(args.pool.trim());
      if (!p) return toolError(id, "not_found: not a STON.fi pool");
      const [row, farms] = await Promise.all([poolRow(ston, p), ston.farms(p.address).catch(() => [] as RawFarm[])]);
      const live = farms.filter((f) => f.status === "operational");
      const farmRows = await Promise.all(live.map(async (f) => ({
        farm: f.minter_address,
        status: f.status,
        apr: apyPercent(f.apy ?? null),
        rewardSymbols: [...new Set(await Promise.all((f.rewards ?? []).map(async (rw) => symOf(await ston.asset(rw.address), rw.address))))],
        stakeable: (f.version ?? "v3") === "v3",
      })));
      return toolOk(id, { pool: row, farms: farmRows, note: "apr in %/yr from STON.fi (informational, null = unknown). Add / withdraw / stake in-app: Portfolio → TON DeFi." });
    }
    if (mode !== "pools") return toolError(id, "validation: read_ton_defi mode must be positions, pools or pool");
    const limit = Math.max(1, Math.min(15, Math.floor(numOrNull(args.limit) ?? 8)));
    let list: RawPool[];
    if (args.tokens !== undefined) {
      const t = Array.isArray(args.tokens) ? args.tokens : [];
      const a = tonTokenAddress(t[0]), b = tonTokenAddress(t[1]);
      if (t.length !== 2 || !a || !b) return toolError(id, "validation: read_ton_defi tokens must be two TON tokens (a symbol such as TON, USDT, STON, or a jetton address)");
      list = await ston.pairPools(a, b);
    } else {
      list = await ston.topPools(limit);
    }
    const rows = (await Promise.all(list.slice(0, limit * 2).map((p) => poolRow(ston, p).catch(() => null))))
      .filter((r): r is TonPoolRow => r !== null);
    const shown = (args.tokens === undefined ? rows.filter((r) => r.takesLiquidity) : rows)
      .sort((x, y) => Number(y.takesLiquidity) - Number(x.takesLiquidity) || (y.tvlUsd ?? -1) - (x.tvlUsd ?? -1))
      .slice(0, limit);
    return toolOk(id, {
      pools: shown,
      note: "feePct and apr in % (apr per year, STON.fi's own figure, informational; null = unknown). takesLiquidity=false names the reason; the in-app sheet re-checks live before anything is signed.",
    });
  } catch (e) {
    logServer(ctx.userId.slice(0, 8), "read_ton_defi upstream:", e instanceof Error ? e.message : String(e));
    return toolError(id, "upstream: STON.fi is unavailable right now; nothing is known, retry shortly");
  }
}

/** Pure card check (shape only); the live pool check runs in the handler. */
export function tonCardShapeError(name: TonDefiCardName, args: Record<string, unknown>): string | null {
  const action = typeof args.action === "string" ? args.action : "";
  const amount = typeof args.amount === "string" ? args.amount.trim() : args.amount;
  const rationale = typeof args.rationale === "string" ? args.rationale.trim() : "";
  if (!rationale) return `${name} needs a rationale`;
  if (rationale.length > 500) return `${name} rationale too long (max 500 chars)`;
  if (!isAddr(args.pool)) return `${name} pool must be a TON pool address (from read_ton_defi)`;
  if (name === "propose_ton_liquidity") {
    if (action !== "add" && action !== "withdraw") return "propose_ton_liquidity action must be add or withdraw";
    if (typeof amount !== "string") return "propose_ton_liquidity needs amount as a decimal string";
    if (action === "add") {
      if (!DECIMAL.test(amount) || !(Number(amount) > 0)) return "propose_ton_liquidity add amount must be a positive decimal (human units)";
      if (!tonTokenAddress(args.token)) return "propose_ton_liquidity add needs token = one of the pool's two tokens (symbol or jetton address)";
      if (args.side !== undefined && args.side !== "both" && args.side !== "single") return "propose_ton_liquidity side must be both or single";
    } else {
      if (amount !== "max" && (!DECIMAL.test(amount) || !(Number(amount) > 0))) return "propose_ton_liquidity withdraw amount must be a positive LP amount or \"max\"";
      if (args.token !== undefined || args.side !== undefined) return "propose_ton_liquidity withdraw takes no token or side (it returns both pool tokens)";
    }
    return null;
  }
  if (action !== "stake" && action !== "unstake" && action !== "claim") return "propose_ton_farm action must be stake, unstake or claim";
  if (args.farm !== undefined && !isAddr(args.farm)) return "propose_ton_farm farm must be a TON farm minter address";
  if (action === "stake") {
    if (amount !== undefined && amount !== "max" && (typeof amount !== "string" || !DECIMAL.test(amount) || !(Number(amount) > 0))) {
      return "propose_ton_farm stake amount must be a positive LP amount or \"max\"";
    }
  } else if (amount !== undefined) {
    return `propose_ton_farm ${action} takes no amount (it acts on the staked position)`;
  }
  return null;
}

export async function handleTonDefiCard(
  ctx: ToolCtx,
  id: unknown,
  name: TonDefiCardName,
  args: Record<string, unknown>,
  corr: string,
  deps: { ston?: StonReader } = {},
): Promise<Response> {
  if (ctx.viaPat && !ctx.scopes.includes("trade:propose") && !ctx.scopes.includes("trade:execute")) {
    return toolError(id, `auth: ${name} needs the trade:propose scope (mint it in Settings → Harness Access)`);
  }
  const shape = tonCardShapeError(name, args);
  if (shape) return toolError(id, `validation: ${shape}`);
  const action = String(args.action) as keyof typeof TON_DEFI_ACTION_TYPE;
  const ston = deps.ston ?? stonReader();
  let row: TonPoolRow;
  let farms: RawFarm[] = [];
  try {
    const p = await ston.pool(String(args.pool).trim());
    if (!p) return toolError(id, "validation: not a STON.fi pool (check the address with read_ton_defi)");
    row = await poolRow(ston, p);
    if (name === "propose_ton_farm") farms = (await ston.farms(p.address)).filter((f) => f.status === "operational");
  } catch (e) {
    logServer(corr, `${name} pool read failed:`, e instanceof Error ? e.message : String(e));
    return toolError(id, "upstream: STON.fi is unavailable right now, so the pool could not be checked; nothing was proposed");
  }
  if (name === "propose_ton_liquidity" && action === "add") {
    if (!row.takesLiquidity) return toolError(id, `blocked: ${row.reason}; JW3 does not add liquidity to this pool`);
    const tok = tonTokenAddress(args.token)!;
    if (!sameAddr(tok, row.token0.address) && !sameAddr(tok, row.token1.address)) {
      return toolError(id, `validation: token must be one of this pool's tokens (${row.token0.symbol} or ${row.token1.symbol})`);
    }
  }
  if (name === "propose_ton_farm") {
    if (args.farm !== undefined && !farms.some((f) => sameAddr(f.minter_address, String(args.farm)))) {
      return toolError(id, "validation: that farm is not an operational farm of this pool (see read_ton_defi mode=pool)");
    }
    if (action === "stake" && farms.length === 0) return toolError(id, "blocked: this pool has no operational farm to stake in right now");
  }

  const cardArgs: Record<string, unknown> = { ...args, pool_label: row.pair };
  if (name === "propose_ton_liquidity" && action === "add") cardArgs.side = args.side ?? "both";
  if (name === "propose_ton_farm" && action === "stake") cardArgs.amount = args.amount ?? "max";
  const kind = TON_DEFI_ACTION_TYPE[action];
  // The app opens the STON.fi sheet on this pool from ?ton_pool=&ton_tab=
  // (the TON DeFi panel itself lists held positions only, so an add to a new
  // pool needs the link to land anywhere).
  const sheetTab = action === "add" ? "add" : action === "withdraw" ? "withdraw" : "farm";
  const deepLink = `${DEEP_LINK}?ton_pool=${encodeURIComponent(row.address)}&ton_tab=${sheetTab}`;
  const verb = { add: "Add", withdraw: "Withdraw", stake: "Stake", unstake: "Unstake", claim: "Claim" }[action];
  const proposal = await recordProposal({
    admin: ctx.admin,
    userId: ctx.userId,
    kind,
    asset: `${row.pair} LP`.slice(0, 64),
    sentiment: null,
    summary: String(args.rationale).trim().slice(0, 2000),
    indicators: { source: ctx.viaPat ? "mcp-harness" : "mcp-jwt", tool: name, venue: "stonfi", chain: "ton", deep_link: deepLink },
    params: { tool: name, args: cardArgs },
  });
  if (!proposal.ok) {
    logServer(corr, `${name} insert failed:`, proposal.error);
    return toolError(id, "upstream: could not record proposal");
  }
  return toolOk(id, {
    proposal_id: proposal.record.action_id,
    status: "proposed",
    action_type: kind,
    pool: row,
    deep_link: deepLink,
    approve_in: `Portfolio → TON DeFi → ${row.pair} → ${verb} (deep_link opens that pool's sheet): the sheet shows the live quote and limits, and the user signs in their own TON wallet`,
    note: "Approval card only: JW3 never executes it by itself and nothing moves until the user signs in-app.",
  });
}
