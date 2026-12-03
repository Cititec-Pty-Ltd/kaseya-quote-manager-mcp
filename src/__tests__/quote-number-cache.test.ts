import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../utils/client.js', () => ({ getClient: vi.fn(), getCredentials: vi.fn() }));

import { getClient, getCredentials } from '../utils/client.js';
import { salesHandler } from '../domains/sales.js';
import { quoteFull, quoteFullPacing, DEFAULT_MIN_INTERVAL_MS, type QuoteFullClient, type QuoteFullPacing } from '../domains/quote-full.js';
import { credentialKey } from '../domains/product-search.js';
import { QuoteNumberCache, quoteNumberCache, QUOTE_NUMBER_TTL_MS } from '../utils/quote-number-cache.js';
import { createMockClient, type MockClient } from './helpers/mock-client.js';

const NO_PACING: QuoteFullPacing = { minIntervalMs: 0, sleep: async () => {}, now: () => 0 };

function notFound() {
  return Object.assign(new Error('Resource not found'), { statusCode: 404 });
}

function fakeClient(rows: Record<string, unknown>[] = [{ id: 7, quoteNumber: 'Q-7' }]) {
  return {
    quotes: {
      list: vi.fn(async (_: Record<string, unknown>) => rows),
      get: vi.fn(async (id: number) => ({ id, quoteNumber: 'Q-7' }) as unknown),
    },
    quoteSections: { list: vi.fn(async () => [] as unknown[]) },
    quoteLines: { list: vi.fn(async () => [] as unknown[]) },
  } satisfies QuoteFullClient;
}

describe('quote-number cache in quoteFull', () => {
  let now: number;
  let cache: QuoteNumberCache;

  beforeEach(() => {
    now = 0;
    cache = new QuoteNumberCache({ now: () => now });
  });

  const run = (client: QuoteFullClient, quoteNumber: string, cacheKey: string | null = 'k1') =>
    quoteFull(client, { quoteNumber, cacheKey: cacheKey ?? undefined }, NO_PACING, { cache });

  it('skips the quote-list scan on a cache hit and returns the same result', async () => {
    const client = fakeClient();
    const first = await run(client, 'Q-7');
    const second = await run(client, 'q-7 ');
    expect(client.quotes.list).toHaveBeenCalledTimes(1);
    expect(client.quotes.get).toHaveBeenCalledTimes(2);
    expect(client.quotes.get).toHaveBeenLastCalledWith(7);
    expect(second).toEqual(first);
    expect(second.ok).toBe(true);
  });

  it('looks the number up again after the hour is up', async () => {
    const client = fakeClient();
    await run(client, 'Q-7');
    now = QUOTE_NUMBER_TTL_MS - 1;
    await run(client, 'Q-7');
    expect(client.quotes.list).toHaveBeenCalledTimes(1);
    now = QUOTE_NUMBER_TTL_MS;
    await run(client, 'Q-7');
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
  });

  it('drops a cached id that answers 404 and looks the number up again, once', async () => {
    const client = fakeClient();
    await run(client, 'Q-7');
    // The quote was re-created under a new id: the old one now answers 404.
    client.quotes.list.mockResolvedValue([{ id: 8, quoteNumber: 'Q-7' }]);
    client.quotes.get.mockImplementation(async (id: number) => {
      if (id === 7) throw notFound();
      return { id, quoteNumber: 'Q-7' };
    });
    const res = await run(client, 'Q-7');
    expect(res.ok && (res.value.quote as { id: number }).id).toBe(8);
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
    expect(client.quotes.get.mock.calls.map((c) => c[0])).toEqual([7, 7, 8]);
    expect(cache.get(QuoteNumberCache.key('k1', 'Q-7'))).toBe(8);
  });

  it('retries only once when the fresh lookup also leads to a 404', async () => {
    const client = fakeClient();
    await run(client, 'Q-7');
    client.quotes.get.mockRejectedValue(notFound());
    await expect(run(client, 'Q-7')).rejects.toMatchObject({ statusCode: 404 });
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
    // get: first call, cached id (404), id from the fresh lookup (404) - no more.
    expect(client.quotes.get).toHaveBeenCalledTimes(3);
  });

  it('drops a cached id whose quote now reads as nothing, and reports a deleted quote as not found', async () => {
    const client = fakeClient();
    await run(client, 'Q-7');
    client.quotes.get.mockResolvedValue(null);
    client.quotes.list.mockResolvedValue([]);
    const res = await run(client, 'Q-7');
    expect(res).toEqual({ ok: false, error: 'No quote with quote number "Q-7".' });
    expect(cache.size).toBe(0);
  });

  it('does not treat other errors on a cached id as a 404', async () => {
    const client = fakeClient();
    await run(client, 'Q-7');
    client.quotes.get.mockRejectedValue(Object.assign(new Error('Forbidden'), { statusCode: 403 }));
    await expect(run(client, 'Q-7')).rejects.toMatchObject({ statusCode: 403 });
    expect(client.quotes.list).toHaveBeenCalledTimes(1);
    expect(cache.get(QuoteNumberCache.key('k1', 'Q-7'))).toBe(7);
  });

  it('does not cache a miss', async () => {
    const client = fakeClient([]);
    expect((await run(client, 'Q-7')).ok).toBe(false);
    expect((await run(client, 'Q-7')).ok).toBe(false);
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
  });

  it('does not cache several matches, a capped lookup or a failed lookup', async () => {
    const many = fakeClient([{ id: 1, quoteNumber: 'Q-7' }, { id: 2, quoteNumber: 'Q-7' }]);
    await run(many, 'Q-7');
    expect(cache.size).toBe(0);

    // Every page is full, so the scan stops at its 20-page cap; only page 1 has the number.
    const capped = fakeClient();
    capped.quotes.list.mockImplementation(async (p: Record<string, unknown>) =>
      Array.from({ length: 100 }, (_, i) => ({ id: Number(p.page) * 1000 + i, quoteNumber: p.page === 1 && i === 0 ? 'Q-7' : `Q-7${i}` }))
    );
    const res = await run(capped, 'Q-7');
    expect(res.ok && res.value.note).toMatch(/another quote with this number may exist/);
    expect(capped.quotes.list).toHaveBeenCalledTimes(20);
    expect(cache.size).toBe(0);

    const failing = fakeClient();
    failing.quotes.list.mockRejectedValue(Object.assign(new Error('Bad request'), { statusCode: 400 }));
    await expect(run(failing, 'Q-7')).rejects.toMatchObject({ statusCode: 400 });
    expect(cache.size).toBe(0);
  });

  it('keeps each credential separate', async () => {
    const client = fakeClient();
    await run(client, 'Q-7', 'k1');
    await run(client, 'Q-7', 'k2');
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
    await run(client, 'Q-7', 'k1');
    await run(client, 'Q-7', 'k2');
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
  });

  it('caches nothing without a credential key', async () => {
    const client = fakeClient();
    await run(client, 'Q-7', null);
    await run(client, 'Q-7', null);
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
  });

  it('shares one in-flight lookup between concurrent calls', async () => {
    const client = fakeClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    client.quotes.list.mockImplementation(async () => {
      await gate;
      return [{ id: 7, quoteNumber: 'Q-7' }];
    });
    const a = run(client, 'Q-7');
    const b = run(client, 'q-7');
    await new Promise((r) => setTimeout(r, 0));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(client.quotes.list).toHaveBeenCalledTimes(1);
    expect(ra.ok && rb.ok).toBe(true);
    expect(client.quotes.get).toHaveBeenCalledTimes(2);
  });

  it('shares a failed in-flight lookup, then tries again on the next call', async () => {
    const client = fakeClient();
    client.quotes.list.mockRejectedValueOnce(Object.assign(new Error('Bad request'), { statusCode: 400 }));
    const results = await Promise.allSettled([run(client, 'Q-7'), run(client, 'Q-7')]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(client.quotes.list).toHaveBeenCalledTimes(1);
    expect((await run(client, 'Q-7')).ok).toBe(true);
    expect(client.quotes.list).toHaveBeenCalledTimes(2);
  });
});

describe('QuoteNumberCache', () => {
  it('sweeps expired entries on insert, at most once a minute', () => {
    let now = 0;
    const cache = new QuoteNumberCache({ now: () => now, ttlMs: 1000, sweepIntervalMs: 60_000 });
    cache.set('a', 1);
    now = 2000;
    cache.set('b', 2); // within a minute of the first sweep: 'a' stays stored (but reads as expired)
    expect(cache.keys()).toEqual(['a', 'b']);
    now = 60_000;
    cache.set('c', 3); // a minute later: the sweep drops both expired entries
    expect(cache.keys()).toEqual(['c']);
  });

  it('holds at most maxEntries, dropping the oldest first', () => {
    let now = 0;
    const cache = new QuoteNumberCache({ now: () => now, maxEntries: 3 });
    for (const k of ['a', 'b', 'c']) {
      cache.set(k, 1);
      now += 1;
    }
    cache.set('a', 9); // refreshed: now the newest
    cache.set('d', 4);
    expect(cache.keys()).toEqual(['c', 'a', 'd']);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(9);
  });

  it('defaults to a 5,000-entry cap', () => {
    const cache = new QuoteNumberCache();
    for (let i = 0; i < 5001; i++) cache.set(`k${i}`, i + 1);
    expect(cache.size).toBe(5000);
    expect(cache.get('k0')).toBeUndefined();
    expect(cache.get('k5000')).toBe(5001);
  });
});

describe('kqm_quote_full handler cache keys', () => {
  let client: MockClient;

  afterEach(() => {
    quoteFullPacing.minIntervalMs = DEFAULT_MIN_INTERVAL_MS;
    quoteNumberCache.clear();
  });

  beforeEach(() => {
    quoteFullPacing.minIntervalMs = 0;
    quoteNumberCache.clear();
    client = createMockClient();
    vi.mocked(getClient).mockReturnValue(client as any);
    client.quotes.list.mockResolvedValue([{ id: 7, quoteNumber: 'Q-7' }]);
    client.quotes.get.mockResolvedValue({ id: 7, quoteNumber: 'Q-7' });
    client.quoteSections.list.mockResolvedValue([]);
    client.quoteLines.list.mockResolvedValue([]);
  });

  it('keys the cache by a hash of the API key, never the key itself, and keeps keys apart', async () => {
    vi.mocked(getCredentials).mockReturnValue({ apiKey: 'test-key-one' });
    await salesHandler.handleCall('kqm_quote_full', { quoteNumber: 'Q-7' });
    await salesHandler.handleCall('kqm_quote_full', { quoteNumber: 'Q-7' });
    expect(client.quotes.list).toHaveBeenCalledTimes(1);

    vi.mocked(getCredentials).mockReturnValue({ apiKey: 'test-key-two' });
    await salesHandler.handleCall('kqm_quote_full', { quoteNumber: 'Q-7' });
    expect(client.quotes.list).toHaveBeenCalledTimes(2);

    const keys = quoteNumberCache.keys();
    expect(keys).toHaveLength(2);
    expect(keys.some((k) => k.includes('test-key'))).toBe(false);
    expect(keys[0].startsWith(credentialKey('test-key-one'))).toBe(true);
  });

  it('leaves the output unchanged on a cache hit', async () => {
    vi.mocked(getCredentials).mockReturnValue({ apiKey: 'test-key-one' });
    const first = await salesHandler.handleCall('kqm_quote_full', { quoteNumber: 'Q-7' });
    const second = await salesHandler.handleCall('kqm_quote_full', { quoteNumber: 'Q-7' });
    expect(second).toEqual(first);
  });
});
