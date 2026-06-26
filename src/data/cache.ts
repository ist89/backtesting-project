import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Dead-simple on-disk JSON cache. Public Polymarket endpoints are slow and
 * paginated; caching keeps re-runs (e.g. tuning settings) fast and avoids
 * hammering the APIs. Cache is keyed by a hash of the request descriptor.
 */
export class JsonCache {
  private dir: string;
  private enabled: boolean;

  constructor(dir = ".cache", enabled = true) {
    this.dir = dir;
    this.enabled = enabled;
    if (enabled) mkdirSync(dir, { recursive: true });
  }

  private path(key: string): string {
    const hash = createHash("sha1").update(key).digest("hex").slice(0, 24);
    return join(this.dir, `${hash}.json`);
  }

  get<T>(key: string): T | undefined {
    if (!this.enabled) return undefined;
    const p = this.path(key);
    if (!existsSync(p)) return undefined;
    try {
      return JSON.parse(readFileSync(p, "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  set<T>(key: string, value: T): void {
    if (!this.enabled) return;
    writeFileSync(this.path(key), JSON.stringify(value));
  }

  /** Memoize an async producer behind the cache. */
  async wrap<T>(key: string, producer: () => Promise<T>): Promise<T> {
    const hit = this.get<T>(key);
    if (hit !== undefined) return hit;
    const value = await producer();
    this.set(key, value);
    return value;
  }
}
