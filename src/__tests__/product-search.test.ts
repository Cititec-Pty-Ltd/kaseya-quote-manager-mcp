import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../utils/client.js', () => ({ getClient: vi.fn(), getCredentials: vi.fn() }));

import { getClient, getCredentials } from '../utils/client.js';
import { catalogHandler } from '../domains/catalog.js';
import {
  productSearch,
  clearProductSearchCache,
  credentialKey,
  CACHE_TTL_MS,
  MAX_LINE_PAGES,
  MAX_PRODUCT_LOOKUPS,
  MAX_PART_NUMBER_PAGES,
  MAX_CACHED_CREDENTIALS,
  MAX_CACHED_PRODUCTS,
  cachedCredentialCount,
} from '../domains/product-search.js';
import { runWithRetryBudget, withRequestRetry } from '../utils/rate-limit.js';
import { createMockClient, type MockClient } from './helpers/mock-client.js';

type R = Record<string, unknown>;
const NOW = Date.parse('2026-12-02T00:00:00Z');

function line(id: number, productID: number, title: string, created: string, extra: R = {}): R {
  return { id, salesOrderID: 1, productID, title, price: 10, quantity: 1, createdDate: created, ...extra };
}

const LINES: R[] = [
  // Product 1: latest title has every word.
  line(1, 1, 'Ubiquiti UniFi 24 Port PoE Switch', '2026-11-01T00:00:00Z', { quantity: 2 }),
  line(2, 1, 'Ubiquiti UniFi 24 Port PoE Switch', '2026-10-01T00:00:00Z'),
  // Product 2: only an older title has every word (latest title is different).
  line(3, 2, 'Network switch, refurbished', '2026-11-20T00:00:00Z'),
  line(4, 2, 'Netgear 24 port PoE switch', '2026-05-01T00:00:00Z'),
  // Product 3: latest title matches, sold more often than product 1.
  line(5, 3, 'Aruba 24-port PoE switch 24 port', '2026-09-01T00:00:00Z'),
  line(6, 3, 'Aruba 24-port PoE switch 24 port', '2026-08-01T00:00:00Z'),
  line(7, 3, 'Aruba 24-port PoE switch 24 port', '2026-07-01T00:00:00Z'),
  // Product 4: inactive in the catalogue.
  line(8, 4, 'Old 24 port PoE switch', '2026-06-01T00:00:00Z'),
  // Product 5: a recurring licence.
  line(9, 5, 'FortiGate 60F UTP licence', '2026-06-01T00:00:00Z'),
  // A line without a product is ignored.
  line(10, 0, '24 port poe switch labour', '2026-06-01T00:00:00Z'),
];

const PRODUCTS: Record<number, R> = {
  1: { id: 1, title: 'UniFi Switch 24 PoE', manufacturerPartNumber: 'USW-24-POE', productNumber: 'P1', price: 500, retailPrice: 600, categoryID: 10, brandID: 100, isActive: true, isHidden: false, isRecurring: false, recurringType: null },
  2: { id: 2, title: 'Netgear GS724', manufacturerPartNumber: 'GS724', productNumber: 'P2', price: 400, retailPrice: 450, categoryID: 10, brandID: 200, isActive: true, isHidden: false, isRecurring: false, recurringType: null },
  3: { id: 3, title: 'Aruba 1930 24G PoE', manufacturerPartNumber: 'JL684A', productNumber: 'P3', price: 700, retailPrice: 800, categoryID: 11, brandID: 300, isActive: true, isHidden: false, isRecurring: false, recurringType: null },
  4: { id: 4, title: 'Old switch', manufacturerPartNumber: 'OLD1', productNumber: 'P4', price: 1, retailPrice: 1, categoryID: 10, brandID: 100, isActive: false, isHidden: false, isRecurring: false, recurringType: null },
  5: { id: 5, title: 'FortiGate-60F UTP 1 year', manufacturerPartNumber: 'FC-10-0060F-950-02-12', productNumber: 'P5', price: 165, retailPrice: 200, categoryID: 12, brandID: 400, isActive: true, isHidden: false, isRecurring: true, recurringType: 0 },
  9: { id: 9, title: 'Never sold widget', manufacturerPartNumber: 'WIDGET-9', productNumber: 'P9', price: 9, retailPrice: 9, categoryID: 10, brandID: 100, isActive: true, isHidden: false, isRecurring: false, recurringType: null },
};

function setup(client: MockClient, lines: R[] = LINES) {
  client.salesOrderLines.list.mockImplementation(async (p: { page: number; pageSize: number }) =>
    lines.slice((p.page - 1) * p.pageSize, p.page * p.pageSize));
  client.products.get.mockImplementation(async (id: number) => {
    if (PRODUCTS[id]) return { ...PRODUCTS[id] };
    throw Object.assign(new Error('not found'), { statusCode: 400 });
  });
  client.products.list.mockImplementation(async (p: { manufacturerPartNumber?: string }) =>
    Object.values(PRODUCTS).filter((pr) => pr.manufacturerPartNumber === p.manufacturerPartNumber));
  client.categories.list.mockResolvedValue([{ id: 10, name: 'Switches' }, { id: 11, name: 'Managed switches' }]);
  client.brands.list.mockResolvedValue([{ id: 100, name: 'Ubiquiti' }, { id: 300, name: 'Aruba' }]);
}

async function search(client: MockClient, args: R, key = 'k1', now = NOW) {
  const res = await productSearch(client as any, key, args, now);
  if (!res.ok) throw new Error(res.error);
  return res.value as R & { matches: R[] };
}

describe('kqm_product_search', () => {
  let client: MockClient;

  beforeEach(() => {
    clearProductSearchCache();
    client = createMockClient();
    setup(client);
  });

  it('matches every word against sold titles and ranks latest-title hits, then older-title hits', async () => {
    const v = await search(client, { query: '24 PORT poe Switch' });
    // 3 (latest title, sold 3 times), 1 (latest title, sold twice), then 2 (older title). 4 is inactive.
    expect(v.matches.map((m) => m.id)).toEqual([3, 1, 2]);
    expect(v.matches[0]).toMatchObject({
      title: 'Aruba 1930 24G PoE',
      manufacturerPartNumber: 'JL684A',
      price: 700,
      retailPrice: 800,
      categoryID: 11,
      categoryName: 'Managed switches',
      brandID: 300,
      brandName: 'Aruba',
      isRecurring: false,
      matchedBy: 'title',
      soldInLast12Months: true,
      timesSold: 3,
    });
    expect(v.matches[2].soldAs).toEqual(['Network switch, refurbished', 'Netgear 24 port PoE switch']);
    expect(v.salesOrderLinesScanned).toBe(10);
    expect(v.productsSold).toBe(5);
    // Only the 12 months back from now are read.
    expect(client.salesOrderLines.list).toHaveBeenCalledWith({ page: 1, pageSize: 100, modifiedAfter: '2025-12-02T00:00:00.000Z' });
  });

  it('ignores sales created before the 12 months even when the line was edited since', async () => {
    setup(client, [
      ...LINES,
      line(11, 9, 'Widget switch from 2020', '2020-03-01T00:00:00Z', { modifiedDate: '2026-11-01T00:00:00Z' }),
    ]);
    const v = await search(client, { query: 'widget' });
    expect(v.matches).toEqual([]);
    expect(v.productsSold).toBe(5);
  });

  it('applies activeOnly, category, brand and recurring filters', async () => {
    expect((await search(client, { query: 'switch', activeOnly: false })).matches.map((m) => m.id)).toContain(4);
    expect((await search(client, { query: 'switch', categoryId: 11 })).matches.map((m) => m.id)).toEqual([3]);
    expect((await search(client, { query: 'switch', brandId: 100 })).matches.map((m) => m.id)).toEqual([1]);
    expect((await search(client, { query: 'fortigate', recurring: true })).matches.map((m) => m.id)).toEqual([5]);
    expect((await search(client, { query: 'fortigate', recurring: false })).matches).toEqual([]);
  });

  it('excludes hidden products unless activeOnly is false', async () => {
    PRODUCTS[1].isHidden = true;
    try {
      expect((await search(client, { query: 'ubiquiti' })).matches).toEqual([]);
      expect((await search(client, { query: 'ubiquiti', activeOnly: false })).matches.map((m) => m.id)).toEqual([1]);
    } finally {
      PRODUCTS[1].isHidden = false;
    }
  });

  it('tries a one-word query as an exact part number, after title hits', async () => {
    const v = await search(client, { query: 'widget-9' });
    expect(client.products.list).not.toHaveBeenCalledWith(expect.objectContaining({ manufacturerPartNumber: 'WIDGET-9' }));
    expect(v.matches).toEqual([]);
    const hit = await search(client, { query: 'WIDGET-9' });
    expect(hit.matches.map((m) => m.id)).toEqual([9]);
    expect(hit.matches[0]).toMatchObject({ matchedBy: 'partNumber', soldInLast12Months: false });
    expect(hit.matches[0].timesSold).toBeUndefined();
  });

  it('reads every page of exact part-number matches, up to a stated cap', async () => {
    const rows = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: from + i, title: `P${from + i}`, manufacturerPartNumber: 'DUP-1', isActive: from + i === 9100, isHidden: false }));
    client.products.list.mockImplementation(async (p: { page: number }) => (p.page === 1 ? rows(9000, 100) : p.page === 2 ? rows(9100, 1) : []));
    const v = await search(client, { query: 'DUP-1' });
    expect(v.matches.map((m) => m.id)).toEqual([9100]);
    expect(client.products.list).toHaveBeenCalledTimes(2);
    expect(v.note ?? '').not.toMatch(/part number; only/);

    clearProductSearchCache();
    client.products.list.mockReset();
    client.products.list.mockImplementation(async (p: { page: number }) => rows(10000 + p.page * 100, 100));
    const capped = await search(client, { query: 'DUP-1' });
    expect(client.products.list).toHaveBeenCalledTimes(MAX_PART_NUMBER_PAGES);
    expect(capped.note).toMatch(/More than 500 catalogue products have this part number/);
  });

  it('caches per credential: a second search reads nothing it already has', async () => {
    await search(client, { query: 'switch' });
    const lineCalls = client.salesOrderLines.list.mock.calls.length;
    const getCalls = client.products.get.mock.calls.length;
    const v = await search(client, { query: 'switch', limit: 2 }, 'k1', NOW + 60_000);
    expect(v.cached).toBe(true);
    expect(client.salesOrderLines.list.mock.calls.length).toBe(lineCalls);
    expect(client.products.get.mock.calls.length).toBe(getCalls);
    expect(client.categories.list).toHaveBeenCalledTimes(1);
    expect(client.brands.list).toHaveBeenCalledTimes(1);

    // Another credential has its own cache.
    await search(client, { query: 'switch' }, 'k2', NOW + 60_000);
    expect(client.salesOrderLines.list.mock.calls.length).toBe(lineCalls * 2);

    // After the cache lifetime the sales lines are read again.
    const later = await search(client, { query: 'switch' }, 'k1', NOW + CACHE_TTL_MS + 1);
    expect(later.cached).toBe(false);
    expect(client.salesOrderLines.list.mock.calls.length).toBe(lineCalls * 3);
  });

  it('drops expired credentials and keeps at most 50', async () => {
    await search(client, { query: 'switch' }, 'old', NOW);
    expect(cachedCredentialCount()).toBe(1);
    // A search after the cache lifetime evicts the expired credential.
    await search(client, { query: 'switch' }, 'new', NOW + CACHE_TTL_MS + 1);
    expect(cachedCredentialCount()).toBe(1);

    clearProductSearchCache();
    for (let i = 0; i < MAX_CACHED_CREDENTIALS + 5; i++) {
      await search(client, { query: 'ubiquiti' }, `key-${i}`, NOW + i);
    }
    expect(cachedCredentialCount()).toBe(MAX_CACHED_CREDENTIALS);
    // The least recently used credentials went first: key-0 has to read the sales lines again.
    const before = client.salesOrderLines.list.mock.calls.length;
    await search(client, { query: 'ubiquiti' }, 'key-0', NOW + 100);
    expect(client.salesOrderLines.list.mock.calls.length).toBe(before + 1);
    const before2 = client.salesOrderLines.list.mock.calls.length;
    await search(client, { query: 'ubiquiti' }, `key-${MAX_CACHED_CREDENTIALS + 4}`, NOW + 101);
    expect(client.salesOrderLines.list.mock.calls.length).toBe(before2);
  });

  it('keeps at most 2,000 product records per credential', async () => {
    const many = Array.from({ length: 2100 }, (_, i) => line(i + 1, 5000 + i, `Gadget switch ${i}`, '2026-11-01T00:00:00Z'));
    setup(client, many);
    client.products.get.mockImplementation(async (id: number) => ({ id, title: `G${id}`, isActive: false, isHidden: false }));
    // 60 new records per search; 36 searches pass the 2,000 cap.
    for (let i = 0; i < 36; i++) await search(client, { query: 'gadget switch', limit: 100 }, 'k1', NOW + i);
    const calls = client.products.get.mock.calls.length;
    expect(calls).toBe(36 * MAX_PRODUCT_LOOKUPS);
    // The oldest records were dropped, so the first candidates are read again.
    await search(client, { query: 'gadget switch', limit: 1 }, 'k1', NOW + 40);
    expect(client.products.get.mock.calls.length).toBeGreaterThan(calls);
    expect(MAX_CACHED_PRODUCTS).toBe(2000);
  });

  it('does not keep a failed load in the cache', async () => {
    client.salesOrderLines.list.mockRejectedValueOnce(Object.assign(new Error('bad request'), { statusCode: 400 }));
    await expect(search(client, { query: 'switch' })).rejects.toThrow('bad request');
    const v = await search(client, { query: 'switch' });
    expect(v.matches.length).toBeGreaterThan(0);
  });

  it('says so when it hits the sales line cap', async () => {
    client.salesOrderLines.list.mockImplementation(async (p: { page: number }) =>
      Array.from({ length: 100 }, (_, i) => line(p.page * 1000 + i, 1, 'UniFi switch', '2026-11-01T00:00:00Z')));
    const v = await search(client, { query: 'switch' });
    expect(client.salesOrderLines.list).toHaveBeenCalledTimes(MAX_LINE_PAGES);
    expect(v.salesOrderLinesScanned).toBe(MAX_LINE_PAGES * 100);
    expect(v.note).toMatch(/limit of 10000 sales order lines/);
  });

  it('caps uncached product reads per search and says how many are left', async () => {
    const many = Array.from({ length: 80 }, (_, i) => line(i + 1, 1000 + i, `Widget switch ${i}`, '2026-11-01T00:00:00Z'));
    setup(client, many);
    client.products.get.mockImplementation(async (id: number) => ({ id, title: `W${id}`, isActive: false, isHidden: false }));
    const v = await search(client, { query: 'widget switch', limit: 100 });
    expect(client.products.get).toHaveBeenCalledTimes(MAX_PRODUCT_LOOKUPS);
    expect(v.note).toMatch(/Stopped after reading 60 product records; 20 more/);
  });

  it('carries an interrupted search on from where it stopped, even after records are evicted', async () => {
    // 2,100 identically titled candidates, only the last one active: more than the record cache holds.
    const many = Array.from({ length: 2100 }, (_, i) => line(i + 1, 5000 + i, 'Gadget switch', '2026-11-01T00:00:00Z'));
    setup(client, many);
    client.products.get.mockImplementation(async (id: number) => ({ id, title: `G${id}`, isActive: id === 7099, isHidden: false }));
    let v: Awaited<ReturnType<typeof search>> | undefined;
    let searches = 0;
    do {
      v = await search(client, { query: 'gadget switch' }, 'k1', NOW + searches);
      searches++;
    } while (v.matches.length === 0 && searches < 40);
    expect(v.matches.map((m) => m.id)).toEqual([7099]);
    expect(searches).toBe(35); // 2,100 / 60 reads per search
    expect(client.products.get).toHaveBeenCalledTimes(2100); // each product read once
    // Different filters start their own search from the beginning.
    const other = await search(client, { query: 'gadget switch', activeOnly: false, limit: 1 }, 'k1', NOW + 50);
    expect(other.matches).toHaveLength(1);
  });

  it('keeps matches found before the lookup cap when it carries on', async () => {
    const many = Array.from({ length: 80 }, (_, i) => line(i + 1, 1000 + i, `Widget switch ${i}`, '2026-11-01T00:00:00Z'));
    setup(client, many);
    client.products.get.mockImplementation(async (id: number) => ({ id, title: `W${id}`, isActive: id === 1000 || id === 1070, isHidden: false }));
    const first = await search(client, { query: 'widget switch', limit: 5 });
    expect(first.matches.map((m) => m.id)).toEqual([1000]);
    const second = await search(client, { query: 'widget switch', limit: 5 });
    expect(second.matches.map((m) => m.id)).toEqual([1000, 1070]);
    expect(client.products.get).toHaveBeenCalledTimes(80);
    expect(second.note ?? '').not.toMatch(/Stopped after/);
  });

  it('notes sold products that are no longer in the catalogue, and still fails on a rate limit', async () => {
    setup(client, [line(1, 77, 'Gone switch', '2026-11-01T00:00:00Z')]);
    const v = await search(client, { query: 'switch' });
    expect(v.note).toMatch(/no longer in the catalogue: 77/);

    clearProductSearchCache();
    client.products.get.mockRejectedValue(Object.assign(new Error('rate limited'), { statusCode: 429, retryAfter: 30 }));
    // Through the retrying client (as getClient builds it), a 429 gives up with its wait.
    await expect(productSearch(withRequestRetry(client) as any, 'k', { query: 'switch' }, NOW)).rejects.toThrow(/HTTP 429/);
  });

  it('reports a request that used up its retries, without running the search again', async () => {
    vi.useFakeTimers();
    try {
      client.salesOrderLines.list.mockRejectedValue(Object.assign(new Error('Server error: 503'), { statusCode: 500 }));
      // As in production: the client retries each request, and the server runs the tool call once
      // with one retry budget.
      const outer = runWithRetryBudget(() => productSearch(withRequestRetry(client) as any, 'k', { query: 'switch' }, NOW));
      const settled = outer.then(() => 'resolved', (e: Error) => e);
      await vi.runAllTimersAsync();
      const err = (await settled) as Error & { statusCode?: unknown };
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/HTTP 500: Server error: 503 \(gave up after retrying/);
      expect(err.statusCode).toBeUndefined();
      // One request plus its two retries, not three runs of the whole search.
      expect(client.salesOrderLines.list).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('points to the part-number lookup when nothing sold matches', async () => {
    const v = await search(client, { query: 'teams room bar' });
    expect(v.matches).toEqual([]);
    expect(v.note).toMatch(/kqm_product_list \(manufacturerPartNumber\)/);
  });

  it('checks its arguments before calling the API', async () => {
    for (const [args, msg] of [
      [{}, /Give query/],
      [{ query: '  ' }, /Give query/],
      [{ query: 'x', limit: 0 }, /limit must be/],
      [{ query: 'x', limit: 2.5 }, /limit must be/],
      [{ query: 'x', categoryId: -1 }, /categoryId must be/],
      [{ query: 'x', brandId: '5' }, /brandId must be/],
      [{ query: 'x', activeOnly: 'yes' }, /activeOnly must be/],
      [{ query: 'x', recurring: 1 }, /recurring must be/],
    ] as const) {
      const res = await productSearch(client as any, 'k', args as R, NOW);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(msg);
    }
    expect(client.salesOrderLines.list).not.toHaveBeenCalled();
  });

  it('caps limit at 100', async () => {
    const v = await search(client, { query: 'switch', limit: 500 });
    expect(v.returned).toBeLessThanOrEqual(100);
  });
});

describe('kqm_product_search through the catalog handler', () => {
  beforeEach(() => clearProductSearchCache());

  it('keys the cache by a hash of the API key and returns JSON', async () => {
    const client = createMockClient();
    setup(client);
    vi.mocked(getClient).mockReturnValue(client as any);
    vi.mocked(getCredentials).mockReturnValue({ apiKey: 'secret-key' });
    const result = await catalogHandler.handleCall('kqm_product_search', { query: 'ubiquiti' });
    expect(result.isError).toBeUndefined();
    const v = JSON.parse(result.content[0].text);
    expect(v.matches[0].id).toBe(1);
    expect(credentialKey('secret-key')).not.toContain('secret');
    expect(credentialKey('secret-key')).toHaveLength(32);
  });

  it('returns argument errors as tool errors', async () => {
    vi.mocked(getClient).mockReturnValue(createMockClient() as any);
    vi.mocked(getCredentials).mockReturnValue({ apiKey: 'secret-key' });
    const result = await catalogHandler.handleCall('kqm_product_search', {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/Give query/);
  });
});
