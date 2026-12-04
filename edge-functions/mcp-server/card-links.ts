// mcp-server/card-links.ts — the in-app landing of each parity approval card.
//
// Mirror of jw3_ai src/components/agents/agentRoutes.ts `routeFor` (a browser
// module this repo cannot import) for the cards J proposes in chat and MCP now
// proposes too: approving a card in the app navigates to exactly this URL,
// where the user reviews the live quote and signs. Each branch cites the
// routeFor branch it mirrors; card-links_test.ts pins the URLs. Launchpad
// links go through the shared contract builder (_shared/launchpads-contract.ts
// launchpadDeepLink), never a copy. Pure: no I/O.
import { CALLOUT_THESIS_MAX, LAUNCH_ALERT_KINDS, launchpadDeepLink, type LaunchAlertRule } from "../_shared/launchpads-contract.ts";
import { PERPS_VENUES } from "../_shared/venues.ts";

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** agent-args.ts parseAmountUsd: positive amount or null (never 0). */
function positive(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/^\$/, "").replace(/,/g, "");
  if (!s) return null;
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** agent-args.ts normalizeSide. */
function side(v: unknown): "buy" | "sell" | null {
  const s = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (s === "buy" || s === "long") return "buy";
  if (s === "sell" || s === "short") return "sell";
  return null;
}

function setPositive(q: URLSearchParams, key: string, v: unknown): void {
  if (typeof v === "string" && positive(v) != null) q.set(key, v.trim());
}

function setLeverage(q: URLSearchParams, g: Record<string, unknown>): void {
  const lev = num(g.leverage);
  if (lev != null && lev > 0) q.set("leverage", String(lev));
}

const trading = (q: URLSearchParams): string => `/dashboard/trading?${q.toString()}`;

/** routeFor cexTicketBase. */
function cexTicketBase(g: Record<string, unknown>): URLSearchParams {
  const q = new URLSearchParams({ mode: "cex" });
  const pair = str(g.pair);
  if (pair) { q.set("symbol", pair); q.set("pair", pair); }
  if (str(g.exchange)) q.set("venue", str(g.exchange)!);
  return q;
}

/** routeFor perpsTicketQuery. */
function perpsTicketQuery(g: Record<string, unknown>): URLSearchParams {
  const q = new URLSearchParams({ mode: "dex" });
  if (str(g.venue)) q.set("venue", str(g.venue)!);
  const market = str(g.market);
  if (market) { q.set("market", market); q.set("symbol", market); }
  const raw = str(g.side)?.toLowerCase();
  if (raw === "long" || raw === "short") q.set("side", raw);
  else {
    const s = side(raw);
    if (s) q.set("side", s);
  }
  setPositive(q, "size", str(g.size));
  setPositive(q, "price", str(g.price));
  const ot = str(g.order_type)?.toLowerCase();
  if (ot === "limit" || ot === "market") q.set("orderType", ot);
  setLeverage(q, g);
  return q;
}

/** routeFor launchpadRoute (guard / call / buy / sell / launch / alert). */
function launchpadRoute(g: Record<string, unknown>): string {
  const action = str(g.action);
  const amount = num(g.amount);
  const token = str(g.token) ?? undefined;
  if (action === "guard" && token) return launchpadDeepLink({ token, guard: token });
  if (action === "call" && token) {
    const draft = (str(g.thesis) ?? "").replace(/\s+/g, " ").slice(0, CALLOUT_THESIS_MAX) || undefined;
    return launchpadDeepLink({ token, callDraft: draft });
  }
  if (action === "buy" || action === "sell") return launchpadDeepLink({ token, side: action, amount: amount ?? undefined });
  if (action === "launch") {
    return launchpadDeepLink({
      launch: { name: str(g.name) ?? undefined, symbol: str(g.ticker) ?? undefined, description: str(g.description) ?? undefined },
    });
  }
  const alert = (g.alert ?? null) as Partial<LaunchAlertRule> | null;
  if (action === "alert" && alert && typeof alert === "object" && LAUNCH_ALERT_KINDS.includes(alert.kind as LaunchAlertRule["kind"])) {
    return launchpadDeepLink({ alert: { kind: alert.kind, name: alert.name, filters: alert.filters ?? {} } as LaunchAlertRule });
  }
  return launchpadDeepLink({ token });
}

/**
 * propose_connect landing (src/lib/connect-route.ts resolveConnectAction): a
 * perps venue opens its dex ticket; a CEX / wallet connect opens Settings →
 * connections (the in-chat sheet is a client event a deep link cannot fire).
 */
function connectRoute(g: Record<string, unknown>): string {
  const v = str(g.venue)?.toLowerCase() ?? null;
  if (v && (PERPS_VENUES as readonly string[]).includes(v)) return trading(new URLSearchParams({ mode: "dex", venue: v }));
  return "/dashboard/settings";
}

/** In-app landing for one parity card, or null when the name is not one. */
export function parityCardPath(name: string, g: Record<string, unknown>): string | null {
  if (name === "navigate_trading") {
    const mode = str(g.mode)?.toLowerCase() === "dex" ? "dex" : "cex";
    const q = new URLSearchParams({ mode });
    if (str(g.symbol)) q.set("symbol", str(g.symbol)!);
    if (str(g.exchange)) q.set("venue", str(g.exchange)!);
    return trading(q);
  }
  if (name === "propose_limit_order") {
    const venue = (str(g.venue) ?? str(g.exchange))?.toLowerCase() ?? null;
    if (venue && (PERPS_VENUES as readonly string[]).includes(venue)) {
      return trading(perpsTicketQuery({
        venue,
        market: str(g.pair) ?? str(g.market),
        side: g.side,
        size: str(g.amount) ?? str(g.size),
        price: g.price,
        order_type: "limit",
        leverage: g.leverage,
      }));
    }
  }
  if (name === "propose_trade_cex" || name === "propose_limit_order") {
    const q = cexTicketBase(name === "propose_limit_order" && !str(g.exchange) && str(g.venue) ? { ...g, exchange: str(g.venue) } : g);
    const s = side(g.side);
    if (s) q.set("side", s);
    setPositive(q, "amount", str(g.amount));
    setPositive(q, "price", str(g.price));
    const ot = str(g.order_type)?.toLowerCase();
    if (ot === "limit" || ot === "market") q.set("orderType", ot);
    else if (name === "propose_limit_order") q.set("orderType", "limit");
    const mkt = str(g.market)?.toLowerCase();
    if (mkt === "futures" || mkt === "spot" || mkt === "linear") q.set("market", mkt);
    setLeverage(q, g);
    return trading(q);
  }
  if (name === "propose_trade_perps") {
    const q = perpsTicketQuery(g);
    if (typeof g.stop_price === "number" && g.stop_price > 0) q.set("stop", String(g.stop_price));
    if (typeof g.take_profit === "number" && g.take_profit > 0) q.set("tp", String(g.take_profit));
    if (g.reduce_only === true) q.set("reduceOnly", "1");
    if (g.post_only === true) q.set("postOnly", "1");
    return trading(q);
  }
  if (name === "propose_swap" || name === "propose_bridge") {
    const q = new URLSearchParams({ tab: "swap" });
    setPositive(q, "amount", str(g.amount));
    const from = str(g.from_token);
    if (from) q.set("from", from);
    const to = str(g.to_token);
    if (to) q.set("to", to);
    const chain = str(g.chain) ?? str(g.from_chain);
    if (chain) q.set("chain", chain);
    if (name === "propose_bridge") {
      const toChain = str(g.to_chain);
      if (toChain) q.set("to_chain", toChain);
    }
    return `/dashboard/swaps?${q.toString()}`;
  }
  if (name === "propose_transfer") {
    const q = new URLSearchParams({ tab: "wallets" });
    const dest = str(g.dest_exchange) ?? str(g.destination_exchange) ?? str(g.exchange);
    if (dest) q.set("transferExchange", dest);
    return `/dashboard/portfolio?${q.toString()}`;
  }
  if (
    name === "propose_close_position" || name === "propose_reduce_position" ||
    name === "propose_move_stop_be" || name === "propose_set_exits"
  ) {
    const q = cexTicketBase(g);
    q.set("manage", "1");
    if (name === "propose_set_exits") {
      const s = str(g.side)?.toLowerCase();
      if (s === "long" || s === "short") q.set("positionSide", s);
    }
    return trading(q);
  }
  if (name === "propose_cancel_order") {
    // An ORDER card lands on the pair/venue and opens nothing by itself.
    const q = cexTicketBase(g);
    const s = side(g.side);
    if (s) q.set("side", s);
    return trading(q);
  }
  if (name === "propose_launchpad_action") return launchpadRoute(g);
  if (name === "propose_connect") return connectRoute(g);
  return null;
}
