import type { LeaderTrade, MarketMeta, ResolvedSettings, SkipReason } from "../types.js";

export type BuyFilterContext = {
  buysInMarket: number;
  isMarketAlreadyOpen: boolean;
  hasOpenTokenPosition: boolean;
  openMarketCount: number;
  buysInLast24h: number;
};

/**
 * Pre-trade gating for a leader BUY. Returns the first violated rule (so the
 * skip log has a single, deterministic reason) or null if the trade passes.
 * Market metadata may be missing for some markets; a missing value never
 * trips a filter (we don't penalize for absent public data).
 */
export function evaluateBuyFilters(
  trade: LeaderTrade,
  meta: MarketMeta | undefined,
  s: ResolvedSettings,
  ctx: BuyFilterContext
): SkipReason | null {
  if (trade.usdcSize < s.minTriggerAmountUsd) return "below_min_trigger";

  const oddsPct = trade.price * 100;
  if (oddsPct < s.minOddsPercent) return "odds_below_min";
  if (oddsPct > s.maxOddsPercent) return "odds_above_max";

  if (meta?.liquidityUsd != null && meta.liquidityUsd < s.minLiquidityUsd) return "liquidity_too_low";
  if (meta?.volumeUsd != null && meta.volumeUsd < s.minVolumeUsd) return "volume_too_low";

  if (meta?.endDate != null && Number.isFinite(s.maxDaysOut)) {
    const daysOut = (meta.endDate - trade.timestamp) / 86_400;
    if (daysOut > s.maxDaysOut) return "max_days_out";
  }

  // When accumulation is off, don't add to a position we already hold.
  if (!s.accumulationBuyEnabled && ctx.hasOpenTokenPosition) return "max_trades_per_market";

  if (ctx.buysInMarket >= s.maxTradesPerMarket) return "max_trades_per_market";
  if (!ctx.isMarketAlreadyOpen && ctx.openMarketCount >= s.maxOpenMarkets) return "max_open_markets";
  if (ctx.buysInLast24h >= s.maxTradesPer24h) return "max_trades_per_24h";

  return null;
}
