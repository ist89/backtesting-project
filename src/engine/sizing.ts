import type { LeaderTrade, ResolvedSettings, SkipReason } from "../types.js";
import { feeRateFraction } from "./costs.js";
import { Portfolio } from "./portfolio.js";

export type SizingResult =
  | { ok: true; notionalUsd: number; shares: number }
  | { ok: false; reason: SkipReason; intendedCopyUsd: number };

/**
 * Position sizing per the spec:
 *
 *   copySize = leaderTradeSize * ratioPercent / 100
 *   copySize = min(copySize, maxTradeSizeUsd)
 *   copySize = min(copySize, remainingMarketExposure)
 *   copySize = min(copySize, availableBalance)
 *
 * `fillPrice` (post-slippage) converts the USD copy size into shares.
 */
export function sizeCopyBuy(
  trade: LeaderTrade,
  fillPrice: number,
  s: ResolvedSettings,
  portfolio: Portfolio
): SizingResult {
  const intended = (trade.usdcSize * s.ratioPercent) / 100;
  let copyUsd = intended;

  if (s.maxTradeSizeUsd != null) copyUsd = Math.min(copyUsd, s.maxTradeSizeUsd);

  if (s.maxMarketSizeUsd != null) {
    const remaining = s.maxMarketSizeUsd - portfolio.marketExposureUsd(trade.conditionId);
    if (remaining <= 0) return { ok: false, reason: "max_market_size_reached", intendedCopyUsd: intended };
    copyUsd = Math.min(copyUsd, remaining);
  }

  // Reserve headroom for fees so notional + fees never exceeds available cash
  // (otherwise the cash balance can dip slightly negative).
  const affordableNotional = portfolio.cash / (1 + feeRateFraction(fillPrice, s));
  copyUsd = Math.min(copyUsd, affordableNotional);
  if (copyUsd <= 0.009 || portfolio.cash <= 0) {
    return { ok: false, reason: "insufficient_balance", intendedCopyUsd: intended };
  }

  const shares = copyUsd / fillPrice;
  return { ok: true, notionalUsd: copyUsd, shares };
}
