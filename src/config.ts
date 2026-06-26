import type { BacktestSettings, ResolvedSettings } from "./types.js";

/**
 * Default values for every optional setting. These are intentionally
 * permissive (filters effectively "off") so that an unset knob never silently
 * removes trades — the user opts in to each constraint.
 */
export const DEFAULT_SETTINGS = {
  ratioPercent: 5,

  maxTradeSizeUsd: null,
  maxMarketSizeUsd: null,

  minTriggerAmountUsd: 0,
  maxPriceDeviationPercent: Infinity,

  minOddsPercent: 0,
  maxOddsPercent: 100,
  minLiquidityUsd: 0,
  minVolumeUsd: 0,

  maxTradesPerMarket: Infinity,
  maxOpenMarkets: Infinity,
  maxTradesPer24h: Infinity,
  maxDaysOut: Infinity,

  limitBuyMode: false,
  limitBuyExpirationSeconds: 3600,
  limitSellMode: false,
  limitSellExpirationSeconds: 3600,
  postOnly: false,
  fallbackLimitOrderEnabled: false,

  buyAtMinEnabled: false,
  accumulationBuyEnabled: true,

  stopLossPercent: Infinity, // never triggers when unset
  takeProfitPercent: Infinity,

  maxLossUsd: null,
  includeUnrealizedPnlInMaxLoss: false,
  closePositionsOnMaxLoss: false,

  estimatedSlippageBps: 50, // 0.5% default slippage assumption
  platformFeeBps: 0,
  polymarketFeeModel: "none" as const,

  priceFidelityMinutes: 60,
} satisfies Partial<Record<keyof BacktestSettings, unknown>>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

/** Validate user input and merge in defaults. Throws on hard errors. */
export function resolveSettings(input: BacktestSettings): ResolvedSettings {
  const errors: string[] = [];

  if (!/^0x[a-fA-F0-9]{40}$/.test(input.targetWallet)) {
    errors.push(`targetWallet must be a 0x-prefixed 40-hex address, got "${input.targetWallet}"`);
  }
  if (!ISO_DATE.test(input.startDate)) errors.push(`startDate must be ISO (YYYY-MM-DD), got "${input.startDate}"`);
  if (!ISO_DATE.test(input.endDate)) errors.push(`endDate must be ISO (YYYY-MM-DD), got "${input.endDate}"`);
  if (!(input.startingBalanceUsd > 0)) errors.push(`startingBalanceUsd must be > 0`);
  if (typeof input.ratioPercent !== "number" || input.ratioPercent <= 0) {
    errors.push(`ratioPercent must be a positive number`);
  }
  if (new Date(input.startDate).getTime() > new Date(input.endDate).getTime()) {
    errors.push(`startDate must be <= endDate`);
  }

  if (errors.length) {
    throw new Error("Invalid settings:\n  - " + errors.join("\n  - "));
  }

  return {
    targetWallet: input.targetWallet.toLowerCase(),
    startDate: input.startDate,
    endDate: input.endDate,
    startingBalanceUsd: input.startingBalanceUsd,

    ratioPercent: input.ratioPercent,
    maxTradeSizeUsd: input.maxTradeSizeUsd ?? DEFAULT_SETTINGS.maxTradeSizeUsd,
    maxMarketSizeUsd: input.maxMarketSizeUsd ?? DEFAULT_SETTINGS.maxMarketSizeUsd,

    minTriggerAmountUsd: input.minTriggerAmountUsd ?? DEFAULT_SETTINGS.minTriggerAmountUsd,
    maxPriceDeviationPercent: input.maxPriceDeviationPercent ?? DEFAULT_SETTINGS.maxPriceDeviationPercent,

    minOddsPercent: input.minOddsPercent ?? DEFAULT_SETTINGS.minOddsPercent,
    maxOddsPercent: input.maxOddsPercent ?? DEFAULT_SETTINGS.maxOddsPercent,
    minLiquidityUsd: input.minLiquidityUsd ?? DEFAULT_SETTINGS.minLiquidityUsd,
    minVolumeUsd: input.minVolumeUsd ?? DEFAULT_SETTINGS.minVolumeUsd,

    maxTradesPerMarket: input.maxTradesPerMarket ?? DEFAULT_SETTINGS.maxTradesPerMarket,
    maxOpenMarkets: input.maxOpenMarkets ?? DEFAULT_SETTINGS.maxOpenMarkets,
    maxTradesPer24h: input.maxTradesPer24h ?? DEFAULT_SETTINGS.maxTradesPer24h,
    maxDaysOut: input.maxDaysOut ?? DEFAULT_SETTINGS.maxDaysOut,

    limitBuyMode: input.limitBuyMode ?? DEFAULT_SETTINGS.limitBuyMode,
    limitBuyExpirationSeconds: input.limitBuyExpirationSeconds ?? DEFAULT_SETTINGS.limitBuyExpirationSeconds,
    limitSellMode: input.limitSellMode ?? DEFAULT_SETTINGS.limitSellMode,
    limitSellExpirationSeconds: input.limitSellExpirationSeconds ?? DEFAULT_SETTINGS.limitSellExpirationSeconds,
    postOnly: input.postOnly ?? DEFAULT_SETTINGS.postOnly,
    fallbackLimitOrderEnabled: input.fallbackLimitOrderEnabled ?? DEFAULT_SETTINGS.fallbackLimitOrderEnabled,

    buyAtMinEnabled: input.buyAtMinEnabled ?? DEFAULT_SETTINGS.buyAtMinEnabled,
    accumulationBuyEnabled: input.accumulationBuyEnabled ?? DEFAULT_SETTINGS.accumulationBuyEnabled,

    stopLossPercent: input.stopLossPercent ?? DEFAULT_SETTINGS.stopLossPercent,
    takeProfitPercent: input.takeProfitPercent ?? DEFAULT_SETTINGS.takeProfitPercent,

    maxLossUsd: input.maxLossUsd ?? DEFAULT_SETTINGS.maxLossUsd,
    includeUnrealizedPnlInMaxLoss:
      input.includeUnrealizedPnlInMaxLoss ?? DEFAULT_SETTINGS.includeUnrealizedPnlInMaxLoss,
    closePositionsOnMaxLoss: input.closePositionsOnMaxLoss ?? DEFAULT_SETTINGS.closePositionsOnMaxLoss,

    estimatedSlippageBps: input.estimatedSlippageBps ?? DEFAULT_SETTINGS.estimatedSlippageBps,
    platformFeeBps: input.platformFeeBps ?? DEFAULT_SETTINGS.platformFeeBps,
    polymarketFeeModel: input.polymarketFeeModel ?? DEFAULT_SETTINGS.polymarketFeeModel,

    priceFidelityMinutes: input.priceFidelityMinutes ?? DEFAULT_SETTINGS.priceFidelityMinutes,
  };
}

/** Unix-seconds bounds for the inclusive [startDate, endDate] window. */
export function dateWindow(settings: ResolvedSettings): { startUnix: number; endUnix: number } {
  const startUnix = Math.floor(new Date(settings.startDate + "T00:00:00Z").getTime() / 1000);
  const endUnix = Math.floor(new Date(settings.endDate + "T23:59:59Z").getTime() / 1000);
  return { startUnix, endUnix };
}
