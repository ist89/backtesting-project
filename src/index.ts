import { dateWindow, resolveSettings } from "./config.js";
import { Backtester, type EngineInput } from "./engine/backtester.js";
import { PriceBook } from "./engine/pricebook.js";
import { JsonCache } from "./data/cache.js";
import { PolymarketClient } from "./data/polymarket.js";
import { buildReport } from "./report.js";
import type { BacktestResult, BacktestSettings } from "./types.js";

export * from "./types.js";
export { resolveSettings } from "./config.js";
export { formatSummary } from "./report.js";

export type RunOptions = {
  cacheDir?: string;
  useCache?: boolean;
  /** Progress callback for CLIs/UIs. */
  onProgress?: (msg: string) => void;
};

/**
 * Public library entry point. Fetches the leader's history + market data,
 * replays it through the copy-trading rules, and returns the full report.
 */
export async function runBacktest(
  settings: BacktestSettings,
  opts: RunOptions = {}
): Promise<BacktestResult> {
  const log = opts.onProgress ?? (() => {});
  const s = resolveSettings(settings);
  const { startUnix, endUnix } = dateWindow(s);

  const cache = new JsonCache(opts.cacheDir ?? ".cache", opts.useCache ?? true);
  const client = new PolymarketClient(cache);

  log(`Fetching leader trades for ${s.targetWallet}…`);
  const trades = await client.getLeaderTrades(s.targetWallet, startUnix, endUnix);
  log(`  ${trades.length} trades in window.`);

  if (trades.length === 0) {
    throw new Error(
      "No trades found for this wallet in the given window. Check the address, the date range, and that the wallet is the Polymarket proxy wallet (the address that shows on the trader's profile)."
    );
  }

  const conditionIds = [...new Set(trades.map((t) => t.conditionId))];
  log(`Fetching metadata for ${conditionIds.length} markets…`);
  const markets = await client.getMarkets(conditionIds);

  // token -> {conditionId, outcomeIndex} so we can fall back to the market's
  // resolved/current outcome price when a token has no CLOB price history.
  const tokenInfo = new Map<string, { conditionId: string; outcomeIndex: number }>();
  for (const t of trades) {
    if (!tokenInfo.has(t.tokenId)) tokenInfo.set(t.tokenId, { conditionId: t.conditionId, outcomeIndex: t.outcomeIndex });
  }

  const tokenIds = [...tokenInfo.keys()];
  log(`Fetching price history for ${tokenIds.length} outcome tokens…`);
  const book = new PriceBook();
  let fallbacks = 0;
  await mapWithConcurrency(tokenIds, 6, async (tokenId) => {
    let points = await client.getPriceHistory(tokenId, startUnix, endUnix, s.priceFidelityMinutes);
    if (points.length === 0) {
      // Fallback: mark this token at the Gamma outcome price (for resolved
      // markets that's the settled 0/1 value) at the window end.
      const info = tokenInfo.get(tokenId)!;
      const meta = markets.get(info.conditionId);
      const px = meta?.outcomePrices?.[info.outcomeIndex];
      if (px != null && Number.isFinite(px)) {
        points = [{ t: endUnix, p: px }];
        fallbacks++;
      }
    }
    book.set(tokenId, points);
  });
  if (fallbacks) log(`  ${fallbacks} tokens marked via Gamma outcome-price fallback (no CLOB history).`);

  log("Replaying trades chronologically…");
  const input: EngineInput = { settings: s, trades, markets, book, startUnix, endUnix };
  const engine = new Backtester(input).run(input);

  const report = buildReport({
    settings: s,
    engine,
    leaderTrades: trades,
    book,
    startUnix,
    endUnix,
    nowIso: new Date().toISOString(),
  });

  log("Done.");
  return report;
}

/** Run `worker` over `items` with at most `limit` in flight. */
async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let i = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}
