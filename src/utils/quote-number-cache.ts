/**
 * In-memory cache of quote number -> quote id, used by kqm_quote_full.
 *
 * Finding a quote by its number means scanning the quote list (up to 20 pages). A quote number
 * does not change once issued, so a found id is kept for {@link QUOTE_NUMBER_TTL_MS}.
 *
 * - Keys are per credential: callers pass a hash of the API key (never the key itself), so one
 *   key's lookups are never served to another.
 * - Only a single, complete match is stored. A miss, several matches, a lookup that reached its
 *   page limit, or a failed lookup is never stored.
 * - Concurrent lookups of the same number share one in-flight scan.
 * - Expired entries are swept on insert, at most once every {@link SWEEP_INTERVAL_MS}, and the
 *   cache holds at most {@link MAX_ENTRIES} entries, dropping the oldest first.
 */

export const QUOTE_NUMBER_TTL_MS = 60 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 60 * 1000;
export const MAX_ENTRIES = 5000;

export interface QuoteNumberCacheOptions {
  ttlMs?: number;
  sweepIntervalMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/** What a lookup found. Only `cacheable: true` results are stored. */
export interface LookupOutcome<T> {
  value: T;
  cacheable: boolean;
}

export class QuoteNumberCache {
  readonly ttlMs: number;
  readonly sweepIntervalMs: number;
  readonly maxEntries: number;
  now: () => number;

  private readonly entries = new Map<string, { id: number; at: number }>();
  private readonly inflight = new Map<string, Promise<LookupOutcome<unknown>>>();
  private lastSweep = -Infinity;

  constructor(options: QuoteNumberCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? QUOTE_NUMBER_TTL_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
    this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
  }

  /** Cache key for one credential and quote number (quote numbers match case-insensitively). */
  static key(credentialKey: string, quoteNumber: string): string {
    return `${credentialKey}\u0000${quoteNumber.trim().toLowerCase()}`;
  }

  /** The cached id when present and not expired. */
  get(key: string): number | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.id;
  }

  /** Drops one entry (for example when its id now answers 404). */
  delete(key: string): void {
    this.entries.delete(key);
  }

  set(key: string, id: number): void {
    const now = this.now();
    if (now - this.lastSweep >= this.sweepIntervalMs) {
      this.lastSweep = now;
      for (const [k, e] of this.entries) if (now - e.at >= this.ttlMs) this.entries.delete(k);
    }
    // Re-inserting moves the key to the end, so Map order stays oldest-first.
    this.entries.delete(key);
    this.entries.set(key, { id, at: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  /**
   * Runs `load` unless a lookup for the same key is already in flight, in which case its promise
   * is shared. When the outcome is cacheable, `idOf` gives the id to store.
   */
  lookup<T>(key: string, load: () => Promise<LookupOutcome<T>>, idOf: (value: T) => number): Promise<LookupOutcome<T>> {
    const running = this.inflight.get(key);
    if (running) return running as Promise<LookupOutcome<T>>;
    // Started on a later tick, so `p` is assigned before any of these callbacks run. A cleared
    // cache (clear() while in flight) neither keeps the result nor drops a newer lookup.
    const p: Promise<LookupOutcome<T>> = Promise.resolve()
      .then(load)
      .then((outcome) => {
        if (outcome.cacheable && this.inflight.get(key) === p) this.set(key, idOf(outcome.value));
        return outcome;
      })
      .finally(() => {
        if (this.inflight.get(key) === p) this.inflight.delete(key);
      });
    this.inflight.set(key, p);
    return p;
  }

  /** The cached keys, oldest first (tests). */
  keys(): string[] {
    return [...this.entries.keys()];
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
    this.lastSweep = -Infinity;
  }
}

/** The process-wide cache used by kqm_quote_full. */
export const quoteNumberCache = new QuoteNumberCache();
