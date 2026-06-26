import type { PricePoint } from "../types.js";

/**
 * Holds per-token price time series and answers the time-based questions the
 * engine needs: price-as-of-T (for mark-to-market & SL/TP), and min/max within
 * a window (for limit-fill simulation and "buy at min").
 *
 * Series are oldest-first. `priceAt` returns the last observed price at or
 * before T (step function), which is how a backtest should treat sparse data.
 */
export class PriceBook {
  private series = new Map<string, PricePoint[]>();

  set(tokenId: string, points: PricePoint[]): void {
    this.series.set(tokenId, points);
  }

  has(tokenId: string): boolean {
    const s = this.series.get(tokenId);
    return !!s && s.length > 0;
  }

  /** Last price at or before `ts`; null if no sample exists yet. */
  priceAt(tokenId: string, ts: number): number | null {
    const s = this.series.get(tokenId);
    if (!s || s.length === 0) return null;
    if (ts < s[0]!.t) return null;
    // binary search for last point with t <= ts
    let lo = 0;
    let hi = s.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid]!.t <= ts) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? s[ans]!.p : null;
  }

  /** Samples with from <= t <= to (inclusive), oldest-first. */
  window(tokenId: string, from: number, to: number): PricePoint[] {
    const s = this.series.get(tokenId);
    if (!s) return [];
    return s.filter((p) => p.t >= from && p.t <= to);
  }

  minInWindow(tokenId: string, from: number, to: number): number | null {
    const pts = this.window(tokenId, from, to);
    if (!pts.length) return null;
    return Math.min(...pts.map((p) => p.p));
  }

  maxInWindow(tokenId: string, from: number, to: number): number | null {
    const pts = this.window(tokenId, from, to);
    if (!pts.length) return null;
    return Math.max(...pts.map((p) => p.p));
  }

  /** All sample timestamps across all tokens, sorted & deduped. */
  allTimestamps(): number[] {
    const set = new Set<number>();
    for (const s of this.series.values()) for (const p of s) set.add(p.t);
    return [...set].sort((a, b) => a - b);
  }
}
