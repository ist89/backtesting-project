import type { LeaderTrade, MarketMeta, PricePoint } from "../types.js";
import { JsonCache } from "./cache.js";

/**
 * Public Polymarket data sources used by this backtester. ALL data is public;
 * no API keys, no private endpoints, no Olympus internals.
 *
 *   1. Activity API  — https://data-api.polymarket.com/activity
 *        A wallet's full on-chain trade history (the "leader" trades to replay).
 *   2. Gamma API     — https://gamma-api.polymarket.com/markets
 *        Market metadata: liquidity, volume, resolution date, outcomes.
 *   3. CLOB price API — https://clob.polymarket.com/prices-history
 *        Per-outcome-token price time series (mark-to-market, SL/TP, limit fills).
 */

const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const CLOB_API = "https://clob.polymarket.com";

const USER_AGENT = "olympus-backtest/1.0 (+public-data-only)";

async function getJson<T>(url: string, retries = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}: ${await res.text()}`);
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      // exponential backoff: 0.5s, 1s, 2s
      if (attempt < retries) await sleep(500 * 2 ** attempt);
    }
  }
  throw new Error(`Failed after ${retries + 1} attempts: ${String(lastErr)}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Raw API shapes (only the fields we consume)
// ---------------------------------------------------------------------------

type RawActivity = {
  timestamp: number;
  conditionId: string;
  type: string; // "TRADE" | "SPLIT" | "MERGE" | "REWARD" | ...
  size: number; // shares
  usdcSize: number;
  price: number;
  asset: string; // tokenId
  side: "BUY" | "SELL";
  outcomeIndex: number;
  outcome: string;
  title: string;
  slug: string;
  transactionHash: string;
};

type RawMarket = {
  conditionId: string;
  question: string;
  slug: string;
  liquidity?: string | number;
  volume?: string | number;
  endDate?: string;
  outcomes?: string; // JSON-encoded array
  outcomePrices?: string; // JSON-encoded array
  closed?: boolean;
};

type RawPriceHistory = { history: PricePoint[] };

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class PolymarketClient {
  private cache: JsonCache;

  constructor(cache: JsonCache) {
    this.cache = cache;
  }

  /**
   * All TRADE activity for a wallet within [startUnix, endUnix], oldest-first.
   *
   * The activity API caps `offset` at 3000, so a single newest-first scan can
   * only reach ~3500 records. To support arbitrarily active wallets we page by
   * TIME: the server-side `start`/`end` window is narrowed each time we hit the
   * offset cap (cursor = oldest timestamp seen so far), and a dedup set removes
   * the inevitable boundary overlap.
   */
  async getLeaderTrades(wallet: string, startUnix: number, endUnix: number): Promise<LeaderTrade[]> {
    const cacheKey = `activity:${wallet}:${startUnix}:${endUnix}`;
    return this.cache.wrap(cacheKey, async () => {
      const out: LeaderTrade[] = [];
      const seen = new Set<string>();
      const pageSize = 500;
      const maxOffset = 3000;
      let cursorEnd = endUnix;

      for (;;) {
        let offset = 0;
        let oldestTs: number | null = null;
        let hitCap = false;

        for (;;) {
          const url =
            `${DATA_API}/activity?user=${wallet}&type=TRADE` +
            `&limit=${pageSize}&offset=${offset}&start=${startUnix}&end=${cursorEnd}`;
          const page = await getJson<RawActivity[]>(url);
          if (!page.length) break;

          for (const a of page) {
            if (a.type !== "TRADE") continue;
            const key = `${a.transactionHash}:${a.asset}:${a.timestamp}:${a.size}:${a.side}`;
            if (seen.has(key)) continue;
            seen.add(key);
            oldestTs = a.timestamp;
            out.push({
              timestamp: a.timestamp,
              conditionId: a.conditionId,
              tokenId: a.asset,
              outcome: a.outcome,
              outcomeIndex: a.outcomeIndex,
              side: a.side,
              price: a.price,
              shares: a.size,
              usdcSize: a.usdcSize,
              title: a.title,
              slug: a.slug,
              transactionHash: a.transactionHash,
            });
          }

          if (page.length < pageSize) break; // window fully drained
          if (offset + pageSize > maxOffset) {
            hitCap = true;
            break;
          }
          offset += pageSize;
          await sleep(120);
        }

        // Slide the window back only if the offset cap stopped us mid-history.
        if (hitCap && oldestTs !== null && oldestTs > startUnix) {
          cursorEnd = oldestTs; // inclusive; dedup handles the overlap
          await sleep(120);
          continue;
        }
        break;
      }

      out.sort((a, b) => a.timestamp - b.timestamp);
      return out;
    });
  }

  /** Market metadata for a set of conditionIds (batched, deduped). */
  async getMarkets(conditionIds: string[]): Promise<Map<string, MarketMeta>> {
    const unique = [...new Set(conditionIds)];
    const result = new Map<string, MarketMeta>();
    const batchSize = 20;

    for (let i = 0; i < unique.length; i += batchSize) {
      const batch = unique.slice(i, i + batchSize);
      const cacheKey = `markets:${batch.join(",")}`;
      const metas = await this.cache.wrap(cacheKey, async () => {
        const qs = batch.map((c) => `condition_ids=${c}`).join("&");
        const url = `${GAMMA_API}/markets?${qs}&limit=${batch.length}`;
        const raw = await getJson<RawMarket[]>(url);
        return raw.map(normalizeMarket);
      });
      for (const m of metas) result.set(m.conditionId, m);
      await sleep(120);
    }
    return result;
  }

  /**
   * Price history for one outcome token, clipped to <= endUnix (no lookahead).
   *
   * We use `interval=max` (full series) rather than `startTs/endTs`, because the
   * CLOB rejects long windowed ranges ("interval too long"). The full series is
   * filtered client-side. If the configured fidelity returns nothing for a very
   * long-lived market, we retry coarser (daily). Empty result => caller applies
   * the Gamma outcome-price fallback. Returns oldest-first points.
   */
  async getPriceHistory(
    tokenId: string,
    startUnix: number,
    endUnix: number,
    fidelityMinutes: number
  ): Promise<PricePoint[]> {
    const cacheKey = `prices:max:${tokenId}:${endUnix}:${fidelityMinutes}`;
    return this.cache.wrap(cacheKey, async () => {
      for (const fidelity of [fidelityMinutes, 1440]) {
        const url = `${CLOB_API}/prices-history?market=${tokenId}&interval=max&fidelity=${fidelity}`;
        try {
          const raw = await getJson<RawPriceHistory>(url);
          const pts = (raw.history ?? []).filter((p) => p.t <= endUnix).sort((a, b) => a.t - b.t);
          if (pts.length) return pts;
        } catch {
          // try next (coarser) fidelity
        }
      }
      return []; // illiquid / resolved / delisted — caller handles via Gamma
    });
  }
}

function normalizeMarket(m: RawMarket): MarketMeta {
  return {
    conditionId: m.conditionId,
    question: m.question,
    slug: m.slug,
    liquidityUsd: toNum(m.liquidity),
    volumeUsd: toNum(m.volume),
    endDate: m.endDate ? Math.floor(new Date(m.endDate).getTime() / 1000) : null,
    outcomes: parseJsonArray(m.outcomes),
    outcomePrices: parseJsonArray(m.outcomePrices).map(Number),
    closed: Boolean(m.closed),
  };
}

function toNum(v: string | number | undefined): number | null {
  if (v === undefined || v === null) return null;
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

function parseJsonArray(s: string | undefined): string[] {
  if (!s) return [];
  try {
    const arr = JSON.parse(s);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}
