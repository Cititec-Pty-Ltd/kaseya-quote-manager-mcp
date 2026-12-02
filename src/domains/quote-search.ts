/**
 * Quote search and template lookup.
 *
 * The Quote Manager API lists quotes in id order and can filter them only by quote number and
 * modified date. It has no created-date filter, no status or customer filter, and no sort. These
 * helpers add those filters on our side:
 *
 * - {@link quoteSearch} finds the last page of the quote list, reads pages backwards (newest
 *   quotes first, because quote ids rise with their created date), filters the rows, and stops
 *   at the created-date floor or once it has enough matches. Rows come back short.
 * - {@link quoteTemplateFind} uses that search to find the newest quote of a kind (by words in
 *   its title, Won by default) and reads it in full, so a new quote can be built from it.
 *
 * Both are read-only. Pages are read one request at a time, so they stay inside the API rate limit.
 */

import { quoteFull, type QuoteFullClient } from './quote-full.js';

const PAGE_SIZE = 100;
/** Most pages of quotes one search reads and filters (2,000 quotes). */
export const MAX_SCAN_PAGES = 20;
/** Most extra page reads spent finding where to start (the last page, or the createdBefore page). */
const MAX_PROBE_PAGES = 24;
/** First page probed when looking for the end of the list. */
const FIRST_PROBE = 16;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const DEFAULT_LOOKBACK_DAYS = 365;
const MAX_TEMPLATES = 5;
const MAX_PRICE_LOOKUPS = 30;

type Rec = Record<string, unknown>;

/** Quote status values, from the Quote Manager API reference. */
export const QUOTE_STATUS: Record<number, string> = {
  0: 'Draft',
  1: 'Sent',
  2: 'Viewed',
  3: 'Won',
  4: 'PendingApproval',
  5: 'Approved',
  90: 'Declined',
};

const STATUS_BY_NAME: Record<string, number> = Object.fromEntries(
  Object.entries(QUOTE_STATUS).map(([k, v]) => [v.toLowerCase(), Number(k)])
);

/** The quote fields a search row keeps. */
const ROW_FIELDS = [
  'id', 'quoteNumber', 'title', 'status', 'customerID', 'deliveryCompany', 'contactName',
  'ownerEmployeeID', 'salesOrderId', 'createdDate', 'modifiedDate', 'expiryDate',
] as const;

export interface QuoteSearchClient {
  quotes: { list: (p: Rec) => Promise<unknown> };
}

export interface QuoteSearchArgs {
  createdAfter?: unknown;
  createdBefore?: unknown;
  modifiedAfter?: unknown;
  status?: unknown;
  customerID?: unknown;
  titleContains?: unknown;
  quoteNumber?: unknown;
  limit?: unknown;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface QuoteSearchValue {
  /** Quotes found that match every filter (a lower bound when `complete` is false). */
  matched: number;
  /** Rows returned (newest first, at most `limit`). */
  returned: number;
  /** False when the search stopped early (page cap or `limit`), so more quotes may match. */
  complete: boolean;
  /** Quote list pages read from the API. */
  pagesRead: number;
  quotes: Rec[];
  note?: string;
}

/** True when any argument that needs our own filtering is set. */
export function needsSearch(args: Rec): boolean {
  return ['createdAfter', 'createdBefore', 'status', 'customerID', 'titleContains'].some(
    (k) => args[k] !== undefined && args[k] !== null && args[k] !== ''
  );
}

function parseTime(name: string, value: unknown): Result<number | undefined> {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, error: `${name} must be an ISO 8601 date or date-time, for example "2026-11-01".` };
  const t = Date.parse(value);
  if (Number.isNaN(t)) return { ok: false, error: `${name} "${value}" is not a date. Use ISO 8601, for example "2026-11-01" or "2026-11-01T09:00:00+11:00".` };
  return { ok: true, value: t };
}

function parseStatuses(value: unknown): Result<Set<number> | undefined> {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  const items = Array.isArray(value) ? value : [value];
  const out = new Set<number>();
  for (const item of items) {
    if (typeof item === 'number' && QUOTE_STATUS[item] !== undefined) {
      out.add(item);
    } else if (typeof item === 'string' && STATUS_BY_NAME[item.trim().toLowerCase()] !== undefined) {
      out.add(STATUS_BY_NAME[item.trim().toLowerCase()]);
    } else if (typeof item === 'string' && /^\d+$/.test(item.trim()) && QUOTE_STATUS[Number(item)] !== undefined) {
      out.add(Number(item));
    } else {
      const known = Object.entries(QUOTE_STATUS).map(([k, v]) => `${k} ${v}`).join(', ');
      return { ok: false, error: `Unknown quote status ${JSON.stringify(item)}. Use one of: ${known}.` };
    }
  }
  return { ok: true, value: out };
}

function rowOf(q: Rec): Rec {
  const row: Rec = {};
  for (const k of ROW_FIELDS) if (k in q) row[k] = q[k];
  if (typeof q.status === 'number' && QUOTE_STATUS[q.status]) row.statusName = QUOTE_STATUS[q.status];
  return row;
}

function createdTime(q: Rec): number {
  const t = typeof q.createdDate === 'string' ? Date.parse(q.createdDate) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
}

/** Reads pages of the unfiltered quote list once each and counts the reads. */
class PageReader {
  private cache = new Map<number, Rec[]>();
  reads = 0;
  constructor(private client: QuoteSearchClient) {}

  has(n: number): boolean {
    return this.cache.has(n);
  }

  async page(n: number): Promise<Rec[]> {
    const hit = this.cache.get(n);
    if (hit) return hit;
    const res = await this.client.quotes.list({ page: n, pageSize: PAGE_SIZE });
    this.reads++;
    const rows = Array.isArray(res) ? (res as Rec[]) : [];
    this.cache.set(n, rows);
    return rows;
  }
}

/**
 * The number of the last non-empty page (0 when there are no quotes), or undefined when finding it
 * would take more than the probe budget. Probes pages 16, 32, 64, ... until one is short or empty,
 * then halves the gap.
 */
async function findLastPage(reader: PageReader, budget: number): Promise<number | undefined> {
  const start = reader.reads;
  const spent = () => reader.reads - start;
  let full = 0; // highest page known to be full
  let probe = FIRST_PROBE;
  let end: number | undefined; // a page known to be empty
  while (end === undefined) {
    if (spent() >= budget) return undefined;
    const rows = await reader.page(probe);
    if (rows.length === PAGE_SIZE) { full = probe; probe *= 2; continue; }
    if (rows.length > 0) return probe;
    end = probe;
  }
  // Pages up to `full` are full and page `end` is empty, so the last page is in (full, end).
  let lo = full; let hi = end;
  while (hi - lo > 1) {
    if (spent() >= budget) return undefined;
    const mid = Math.floor((lo + hi) / 2);
    const rows = await reader.page(mid);
    if (rows.length === PAGE_SIZE) lo = mid;
    else if (rows.length > 0) return mid;
    else hi = mid;
  }
  return lo;
}

/**
 * The highest page (1..last) whose first quote was created before `before`, 0 if none, or
 * undefined when the probe budget runs out.
 */
async function findPageBefore(reader: PageReader, last: number, before: number, budget: number): Promise<number | undefined> {
  const start = reader.reads;
  let lo = 0; let hi = last + 1; // page lo starts before `before` (0 = none); page hi does not
  while (hi - lo > 1) {
    if (reader.reads - start >= budget) return undefined;
    const mid = Math.floor((lo + hi) / 2);
    const rows = await reader.page(mid);
    if (rows.length > 0 && createdTime(rows[0]) < before) lo = mid; else hi = mid;
  }
  return lo;
}

/**
 * Lists quotes filtered by created date, status, customer and title words, newest first.
 *
 * Created dates: `createdAfter` is inclusive and `createdBefore` exclusive. A date without a time
 * (for example "2026-11-01") is read as midnight UTC, so add a time and offset for local midnight.
 *
 * Paging: the API returns quotes oldest first and quote ids rise with their created date. So the
 * search finds the last page, reads pages backwards, and stops at the first quote created before
 * `createdAfter` or once it has `limit` matches. With `createdBefore` it first jumps to the page
 * where those quotes start. With `modifiedAfter` or `quoteNumber` the API filters instead and the
 * pages are read forwards. At most {@link MAX_SCAN_PAGES} pages are filtered; `complete: false`
 * and `note` say when more matches may exist.
 */
export async function quoteSearch(client: QuoteSearchClient, args: QuoteSearchArgs): Promise<Result<QuoteSearchValue>> {
  const after = parseTime('createdAfter', args.createdAfter);
  if (!after.ok) return after;
  const before = parseTime('createdBefore', args.createdBefore);
  if (!before.ok) return before;
  const modified = parseTime('modifiedAfter', args.modifiedAfter);
  if (!modified.ok) return modified;
  if (after.value !== undefined && before.value !== undefined && after.value >= before.value) {
    return { ok: false, error: 'createdAfter must be earlier than createdBefore.' };
  }
  const statuses = parseStatuses(args.status);
  if (!statuses.ok) return statuses;
  if (args.customerID !== undefined && args.customerID !== null &&
      !(typeof args.customerID === 'number' && Number.isInteger(args.customerID) && args.customerID > 0)) {
    return { ok: false, error: 'customerID must be a positive whole number (the Quote Manager customer id).' };
  }
  const customerID = args.customerID as number | undefined;
  const words = typeof args.titleContains === 'string'
    ? args.titleContains.toLowerCase().split(/\s+/).filter(Boolean)
    : [];
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0
    ? Math.min(args.limit, MAX_LIMIT)
    : DEFAULT_LIMIT;
  const quoteNumber = typeof args.quoteNumber === 'string' && args.quoteNumber.trim() ? args.quoteNumber.trim() : undefined;

  /** Every filter except the created-date range, which the scans handle themselves. */
  const passes = (q: Rec): boolean => {
    if (statuses.value && !(typeof q.status === 'number' && statuses.value.has(q.status))) return false;
    if (customerID !== undefined && q.customerID !== customerID) return false;
    if (words.length) {
      const title = typeof q.title === 'string' ? q.title.toLowerCase() : '';
      if (!words.every((w) => title.includes(w))) return false;
    }
    return true;
  };

  const matches: Rec[] = [];
  let pagesRead = 0;
  let complete = true;
  const notes: string[] = [];

  if (modified.value !== undefined || quoteNumber !== undefined) {
    // The API filters; read forwards, keep every match, then sort newest first.
    const modifiedFrom = modified.value !== undefined ? (args.modifiedAfter as string) : undefined;
    for (let page = 1; page <= MAX_SCAN_PAGES; page++) {
      const res = await client.quotes.list({ quoteNumber, page, pageSize: PAGE_SIZE, modifiedAfter: modifiedFrom });
      pagesRead++;
      const batch = Array.isArray(res) ? (res as Rec[]) : [];
      for (const q of batch) {
        const created = createdTime(q);
        if (after.value !== undefined && !(created >= after.value)) continue;
        if (before.value !== undefined && !(created < before.value)) continue;
        if (passes(q)) matches.push(q);
      }
      if (batch.length < PAGE_SIZE) break;
      if (page === MAX_SCAN_PAGES) {
        complete = false;
        notes.push(`Read the limit of ${MAX_SCAN_PAGES * PAGE_SIZE} quotes, so more matches may exist. Use a later modifiedAfter.`);
      }
    }
    matches.sort((a, b) => createdTime(b) - createdTime(a) || (Number(b.id) || 0) - (Number(a.id) || 0));
    if (matches.length > limit) {
      notes.push(`${matches.length} quotes matched; showing the newest ${limit}. Raise limit (up to ${MAX_LIMIT}) or narrow the filters to see more.`);
    }
  } else {
    // Read the unfiltered list backwards from its last page: newest quotes first.
    const reader = new PageReader(client);
    let top = await findLastPage(reader, MAX_PROBE_PAGES);
    if (top !== undefined && top > 0 && before.value !== undefined) {
      top = await findPageBefore(reader, top, before.value, MAX_PROBE_PAGES);
    }
    if (top === undefined) {
      return { ok: false, error: 'Could not find the end of the quote list within the page budget. Try again, or use modifiedAfter.' };
    }
    const probeReads = reader.reads;
    let hitLimit = false;
    let reachedFloor = false;
    for (let page = top; page >= 1 && !hitLimit && !reachedFloor; page--) {
      if (!reader.has(page) && reader.reads - probeReads >= MAX_SCAN_PAGES) {
        complete = false;
        notes.push(`Read the limit of ${MAX_SCAN_PAGES * PAGE_SIZE} quotes, so older matches may exist. Narrow the search with createdAfter or createdBefore.`);
        break;
      }
      const rows = await reader.page(page);
      for (let i = rows.length - 1; i >= 0; i--) {
        const q = rows[i];
        const created = createdTime(q);
        if (before.value !== undefined && !(created < before.value)) continue;
        if (after.value !== undefined && created < after.value) { reachedFloor = true; break; }
        if (!passes(q)) continue;
        matches.push(q);
        if (matches.length >= limit) { hitLimit = true; break; }
      }
    }
    if (hitLimit) {
      complete = false;
      notes.push(`Showing the newest ${limit} matches; older quotes may also match. Raise limit (up to ${MAX_LIMIT}) or narrow the filters.`);
    }
    pagesRead = reader.reads;
  }

  const quotes = matches.slice(0, limit).map(rowOf);
  return {
    ok: true,
    value: {
      matched: matches.length,
      returned: quotes.length,
      complete,
      pagesRead,
      quotes,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    },
  };
}

export interface QuoteTemplateClient extends QuoteFullClient {
  products: { get: (id: number) => Promise<unknown> };
}

export interface QuoteTemplateArgs {
  titleContains?: unknown;
  status?: unknown;
  customerID?: unknown;
  lookbackDays?: unknown;
  count?: unknown;
  withCurrentPrices?: unknown;
}

/**
 * Finds the newest quote(s) whose title contains every given word (Won quotes by default, created
 * in the last `lookbackDays`, default 365) and reads each in full with its sections and lines.
 *
 * With `withCurrentPrices` (default true) each line also gets the product's current catalogue
 * price and active flag, so prices that changed since the template was sent stand out. Prices are
 * looked up once per product, for at most 30 products.
 */
export async function quoteTemplateFind(client: QuoteTemplateClient, args: QuoteTemplateArgs): Promise<Result<Rec>> {
  const titleContains = typeof args.titleContains === 'string' ? args.titleContains.trim() : '';
  if (!titleContains) {
    return { ok: false, error: 'Give titleContains: words from the title of the kind of quote you want, for example "Fortinet License Renewal" or "Laptop".' };
  }
  const lookbackDays = typeof args.lookbackDays === 'number' && args.lookbackDays > 0
    ? Math.min(args.lookbackDays, 3650)
    : DEFAULT_LOOKBACK_DAYS;
  const count = typeof args.count === 'number' && Number.isInteger(args.count) && args.count > 0
    ? Math.min(args.count, MAX_TEMPLATES)
    : 1;
  const status = args.status === undefined || args.status === null || args.status === '' ? [3] : args.status;
  const createdAfter = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();

  const search = await quoteSearch(client, {
    titleContains,
    status,
    customerID: args.customerID,
    createdAfter,
    limit: 10,
  });
  if (!search.ok) return search;
  if (search.value.matched === 0) {
    return {
      ok: false,
      error: `No quote created since ${createdAfter.slice(0, 10)} has all of "${titleContains}" in its title with that status. ` +
        'Try fewer or different words, a longer lookbackDays, or another status.' +
        (search.value.note ? ` ${search.value.note}` : ''),
    };
  }

  const withPrices = args.withCurrentPrices !== false;
  const priceCache = new Map<number, Rec | null>();
  let priceLookupsSkipped = false;
  const missingProducts: number[] = [];
  const templates: Rec[] = [];
  for (const row of search.value.quotes.slice(0, count)) {
    const full = await quoteFull(client, { id: Number(row.id) });
    if (!full.ok) return full;
    const value = full.value;
    if (withPrices) {
      for (const section of value.sections as Rec[]) {
        for (const line of section.lines as Rec[]) {
          const pid = typeof line.productID === 'number' ? line.productID : undefined;
          if (pid === undefined) continue;
          if (!priceCache.has(pid)) {
            if (priceCache.size >= MAX_PRICE_LOOKUPS) { priceLookupsSkipped = true; continue; }
            let product: unknown = null;
            try {
              product = await client.products.get(pid);
            } catch (err) {
              // A product deleted from the catalogue answers 400 or 404; any other failure
              // (rate limit, auth, server error) still fails the call.
              const code = (err as { statusCode?: unknown })?.statusCode;
              if (code !== 400 && code !== 404) throw err;
              missingProducts.push(pid);
            }
            priceCache.set(pid, product && typeof product === 'object' ? (product as Rec) : null);
          }
          const product = priceCache.get(pid);
          if (product) {
            line.currentPrice = product.price;
            line.productIsActive = product.isActive;
            if (typeof product.price === 'number' && typeof line.price === 'number') {
              line.priceChanged = Math.abs(product.price - line.price) > 0.005;
            }
          }
        }
      }
    }
    if (typeof (value.quote as Rec).status === 'number') {
      (value.quote as Rec).statusName = QUOTE_STATUS[(value.quote as Rec).status as number];
    }
    templates.push(value);
  }

  const notes: string[] = [];
  if (search.value.note) notes.push(search.value.note);
  if (priceLookupsSkipped) notes.push(`Current prices were looked up for the first ${MAX_PRICE_LOOKUPS} products only.`);
  if (missingProducts.length) notes.push(`These products are no longer in the catalogue: ${missingProducts.join(', ')}.`);
  notes.push('Text, acceptance and splash sections (types 1, 2, 3) carry wording the API does not return; check it in Quote Manager. The API is read-only, so build the new quote in Quote Manager (copy this quote there).');

  return {
    ok: true,
    value: {
      matched: search.value.matched,
      candidates: search.value.quotes,
      templates,
      note: notes.join(' '),
    },
  };
}
