import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../utils/client.js', () => ({ getClient: vi.fn() }));

import { getClient } from '../utils/client.js';
import { salesHandler } from '../domains/sales.js';
import { createMockClient, type MockClient } from './helpers/mock-client.js';
import { quoteFullPacing, DEFAULT_MIN_INTERVAL_MS } from '../domains/quote-full.js';

// kqm_quote_template_find reads quotes through quoteFull, which paces its requests; not in tests.
beforeEach(() => {
  quoteFullPacing.minIntervalMs = 0;
});
afterEach(() => {
  quoteFullPacing.minIntervalMs = DEFAULT_MIN_INTERVAL_MS;
});

type Q = Record<string, unknown>;

/** `n` quotes with ids 1..n, one created per day from 2026-01-01, as the API returns them (oldest first). */
function makeQuotes(n: number, overrides: (id: number) => Q = () => ({})): Q[] {
  return Array.from({ length: n }, (_, i) => {
    const id = i + 1;
    const created = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString();
    return {
      id,
      quoteNumber: `Q-${id}`,
      title: id % 2 ? 'Laptop Quote' : 'Fortinet License Renewal Quote',
      status: id % 3 === 0 ? 3 : 1,
      customerID: id % 5 === 0 ? 7 : 9,
      deliveryCompany: 'Example Co',
      contactEmail: 'someone@example.com',
      createdDate: created,
      modifiedDate: created,
      ...overrides(id),
    };
  });
}

/** Serves `quotes` through a mock quotes.list that pages like the API (and filters by modifiedAfter / quoteNumber). */
function serve(client: MockClient, quotes: Q[]) {
  client.quotes.list.mockImplementation(async (p: { page?: number; pageSize?: number; modifiedAfter?: string; quoteNumber?: string }) => {
    let rows = quotes;
    if (p.modifiedAfter) rows = rows.filter((q) => Date.parse(q.modifiedDate as string) > Date.parse(p.modifiedAfter!));
    if (p.quoteNumber) rows = rows.filter((q) => q.quoteNumber === p.quoteNumber);
    const size = Math.min(p.pageSize ?? 100, 100);
    const page = p.page ?? 1;
    return rows.slice((page - 1) * size, page * size);
  });
}

function parse(result: { content: { text?: string }[]; isError?: boolean }) {
  return JSON.parse(result.content[0].text ?? '');
}

describe('kqm_quote_list search filters', () => {
  let client: MockClient;

  beforeEach(() => {
    client = createMockClient();
    vi.mocked(getClient).mockReturnValue(client as any);
  });

  it('keeps the raw single-page behaviour when no search filter is given', async () => {
    serve(client, makeQuotes(5));
    const result = await salesHandler.handleCall('kqm_quote_list', { page: 1, pageSize: 2 });
    expect(client.quotes.list).toHaveBeenCalledTimes(1);
    expect(parse(result)).toHaveLength(2);
  });

  it('filters by created date, newest first, reading only the newest pages', async () => {
    serve(client, makeQuotes(250)); // 3 pages; quote 250 created 2026-09-07
    const result = await salesHandler.handleCall('kqm_quote_list', { createdAfter: '2026-09-01' });
    const v = parse(result);
    expect(v.quotes.map((q: Q) => q.id)).toEqual([250, 249, 248, 247, 246, 245, 244]);
    expect(v.complete).toBe(true);
    // Short rows: no contact email, but a status name.
    expect(v.quotes[0].contactEmail).toBeUndefined();
    expect(v.quotes[1].statusName).toBe('Won');
    // Page 1 (the oldest quotes) is never read.
    const pagesAsked = client.quotes.list.mock.calls.map((c) => c[0].page);
    expect(pagesAsked).not.toContain(1);
  });

  it('combines createdBefore, status, customer and title words', async () => {
    serve(client, makeQuotes(250));
    const v = parse(await salesHandler.handleCall('kqm_quote_list', {
      createdAfter: '2026-03-01',
      createdBefore: '2026-04-01',
      status: 'Won',
      customerID: 9,
      titleContains: 'laptop',
    }));
    // March 2026 is ids 60..90; Won = id % 3 == 0; customer 9 = id % 5 != 0; Laptop = odd ids.
    expect(v.quotes.map((q: Q) => q.id)).toEqual([87, 81, 69, 63]);
  });

  it('accepts a list of statuses as numbers or names', async () => {
    serve(client, makeQuotes(30, (id) => ({ status: id === 30 ? 90 : id === 29 ? 0 : 1 })));
    const v = parse(await salesHandler.handleCall('kqm_quote_list', { status: [90, 'draft'] }));
    expect(v.quotes.map((q: Q) => q.id)).toEqual([30, 29]);
  });

  it('stops at limit and says more may match', async () => {
    serve(client, makeQuotes(120));
    const v = parse(await salesHandler.handleCall('kqm_quote_list', { titleContains: 'Laptop', limit: 3 }));
    expect(v.quotes.map((q: Q) => q.id)).toEqual([119, 117, 115]);
    expect(v.complete).toBe(false);
    expect(v.note).toMatch(/newest 3 matches/);
  });

  it('jumps to the createdBefore page instead of reading every newer page', async () => {
    serve(client, makeQuotes(1000)); // 10 pages
    const v = parse(await salesHandler.handleCall('kqm_quote_list', { createdBefore: '2026-01-05', limit: 10 }));
    expect(v.quotes.map((q: Q) => q.id)).toEqual([4, 3, 2, 1]);
    expect(v.pagesRead).toBeLessThan(10);
  });

  it('lets the API filter when modifiedAfter is given', async () => {
    serve(client, makeQuotes(50, (id) => ({ modifiedDate: id === 3 ? '2026-12-01T00:00:00Z' : '2026-01-01T00:00:00Z' })));
    const v = parse(await salesHandler.handleCall('kqm_quote_list', { modifiedAfter: '2026-11-01', status: 3 }));
    expect(client.quotes.list).toHaveBeenCalledWith({ quoteNumber: undefined, page: 1, pageSize: 100, modifiedAfter: '2026-11-01' });
    expect(v.quotes.map((q: Q) => q.id)).toEqual([3]);
  });

  it('handles an empty quote list', async () => {
    serve(client, []);
    const v = parse(await salesHandler.handleCall('kqm_quote_list', { createdAfter: '2026-01-01' }));
    expect(v.quotes).toEqual([]);
    expect(v.matched).toBe(0);
  });

  it('rejects bad dates, statuses and ranges with a clear message', async () => {
    serve(client, makeQuotes(5));
    const bad = await salesHandler.handleCall('kqm_quote_list', { createdAfter: 'last week' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/not a date/);
    const status = await salesHandler.handleCall('kqm_quote_list', { status: 'lost' });
    expect(status.isError).toBe(true);
    expect(status.content[0].text).toMatch(/Unknown quote status/);
    const range = await salesHandler.handleCall('kqm_quote_list', { createdAfter: '2026-02-01', createdBefore: '2026-01-01' });
    expect(range.isError).toBe(true);
    expect(client.quotes.list).not.toHaveBeenCalled();
  });

  it('lets a vendor failure reject, so the server reports it', async () => {
    client.quotes.list.mockRejectedValue(new Error('upstream 500'));
    await expect(salesHandler.handleCall('kqm_quote_list', { createdAfter: '2026-01-01' })).rejects.toThrow('upstream 500');
  });
});

describe('kqm_quote_template_find', () => {
  let client: MockClient;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
    client = createMockClient();
    vi.mocked(getClient).mockReturnValue(client as any);
    serve(client, makeQuotes(320)); // ids 1..320, created 2026-01-01 .. 2026-11-16
    client.quotes.get.mockImplementation(async (id: number) => ({ id, quoteNumber: `Q-${id}`, title: 'Fortinet License Renewal Quote', status: 3 }));
    client.quoteSections.list.mockResolvedValue([{ id: 5, lineNumber: 1, type: 0, title: 'Option 1' }]);
    client.quoteLines.list.mockResolvedValue([
      { id: 50, lineNumber: 1, title: 'FG-60F renewal', productID: 900, quantity: 1, price: 165 },
      { id: 51, lineNumber: 2, title: 'Labour', productID: 901, quantity: 2, price: 180 },
    ]);
    client.products.get.mockImplementation(async (id: number) =>
      id === 900 ? { id, price: 172, isActive: true } : { id, price: 180, isActive: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the newest Won quote with that title, read in full with current prices', async () => {
    const v = parse(await salesHandler.handleCall('kqm_quote_template_find', { titleContains: 'fortinet renewal' }));
    // Won = id % 3 == 0, Fortinet = even ids, so the newest is 318.
    expect(v.candidates[0].id).toBe(318);
    expect(v.templates).toHaveLength(1);
    expect(v.templates[0].quote.id).toBe(318);
    expect(v.templates[0].quote.statusName).toBe('Won');
    const [renewal, labour] = v.templates[0].sections[0].lines;
    expect(renewal).toMatchObject({ price: 165, currentPrice: 172, priceChanged: true, productIsActive: true });
    expect(labour).toMatchObject({ price: 180, currentPrice: 180, priceChanged: false });
    expect(v.note).toMatch(/read-only/);
  });

  it('looks each product up once and skips prices when asked', async () => {
    await salesHandler.handleCall('kqm_quote_template_find', { titleContains: 'Fortinet', count: 2 });
    expect(client.products.get).toHaveBeenCalledTimes(2);
    client.products.get.mockClear();
    const v = parse(await salesHandler.handleCall('kqm_quote_template_find', { titleContains: 'Fortinet', withCurrentPrices: false }));
    expect(client.products.get).not.toHaveBeenCalled();
    expect(v.templates[0].sections[0].lines[0].currentPrice).toBeUndefined();
  });

  it('notes products no longer in the catalogue instead of failing', async () => {
    client.products.get.mockImplementation(async (id: number) => {
      if (id === 900) throw Object.assign(new Error('not found'), { statusCode: 400 });
      return { id, price: 180, isActive: true };
    });
    const v = parse(await salesHandler.handleCall('kqm_quote_template_find', { titleContains: 'Fortinet' }));
    expect(v.note).toMatch(/no longer in the catalogue: 900/);
  });

  it('still fails on a rate limit or server error during a price lookup', async () => {
    client.products.get.mockRejectedValue(Object.assign(new Error('rate limited'), { statusCode: 429 }));
    await expect(salesHandler.handleCall('kqm_quote_template_find', { titleContains: 'Fortinet' })).rejects.toThrow('rate limited');
  });

  it('says so when nothing matches, and requires titleContains', async () => {
    const none = await salesHandler.handleCall('kqm_quote_template_find', { titleContains: 'Teams Room' });
    expect(none.isError).toBe(true);
    expect(none.content[0].text).toMatch(/No quote created since/);
    const missing = await salesHandler.handleCall('kqm_quote_template_find', {});
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/Give titleContains/);
  });
});
