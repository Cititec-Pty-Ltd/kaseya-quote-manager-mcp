/**
 * kqm_product_search: find products by words, among the products sold in the last 12 months.
 *
 * The Quote Manager product list can filter only by exact manufacturer part number and modified
 * date, and a catalogue with distributor feeds holds hundreds of thousands of products, too many
 * to read per search. What people usually want is something already sold, and the sales order
 * line list can be filtered by modified date without naming an order. So this:
 *
 * 1. reads the sales order lines modified in the last 12 months (a few pages) and groups them by
 *    product, keeping every title the product was sold under;
 * 2. matches the query words against those titles, and, for a one-word query, also asks the API
 *    for a product with exactly that manufacturer part number;
 * 3. reads each candidate product (current price, part number, category, brand, active flags)
 *    in ranked order until it has enough that pass the filters.
 *
 * The sold-products list, product records, categories and brands are cached in memory per
 * credential for a few minutes. Every API request goes through the bounded rate-limit retry, one
 * request at a time.
 */

import { createHash } from 'node:crypto';
import { withRateLimitRetry } from '../utils/rate-limit.js';

const PAGE_SIZE = 100;
/** Most pages of sales order lines read to build the sold-products list (10,000 lines). */
export const MAX_LINE_PAGES = 100;
/** Most brand pages read to resolve brand names. */
const MAX_BRAND_PAGES = 30;
/** Most pages of exact part-number matches read for a one-word query (500 products). */
export const MAX_PART_NUMBER_PAGES = 5;
/** Most product records read (not already cached) in one search. */
export const MAX_PRODUCT_LOOKUPS = 60;
export const CACHE_TTL_MS = 10 * 60 * 1000;
const LOOKBACK_DAYS = 365;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_TITLES_SHOWN = 3;

type Rec = Record<string, unknown>;

export interface ProductSearchClient {
  salesOrderLines: { list: (p: Rec) => Promise<unknown> };
  products: { get: (id: number) => Promise<unknown>; list: (p: Rec) => Promise<unknown> };
  categories: { list: () => Promise<unknown> };
  brands: { list: (p: Rec) => Promise<unknown> };
}

interface SoldProduct {
  productID: number;
  /** Distinct titles it was sold under, newest first. */
  titles: string[];
  timesSold: number;
  quantitySold: number;
  lastSold: string;
  lastSoldPrice: unknown;
}

interface SoldList {
  products: Map<number, SoldProduct>;
  linesScanned: number;
  complete: boolean;
  since: string;
}

interface CredentialCache {
  sold?: { at: number; value: Promise<SoldList> };
  names?: { at: number; value: Promise<{ categories: Map<number, string>; brands: Map<number, string>; brandsComplete: boolean }> };
  /** Product records by id; null for a product the API no longer has. */
  productRecords: Map<number, { at: number; value: Rec | null }>;
  /**
   * Where an interrupted search (lookup cap reached) got to, by query and filters, so the next
   * identical search carries on from there instead of starting over. Kept apart from
   * productRecords, so evicting records never loses the place.
   */
  progress: Map<string, SearchProgress>;
  lastUsed: number;
}

interface SearchProgress {
  at: number;
  /** The sold list this progress was made against (its cache time). */
  soldAt: number;
  /** Index of the next candidate to read. */
  next: number;
  matches: Rec[];
  missing: number[];
}

/** Most interrupted searches remembered per credential; the oldest is dropped first. */
export const MAX_SEARCH_PROGRESS = 20;

/** Most credentials cached at once; the least recently used is dropped first. */
export const MAX_CACHED_CREDENTIALS = 50;
/** Most product records cached per credential; the oldest is dropped first. */
export const MAX_CACHED_PRODUCTS = 2000;

const caches = new Map<string, CredentialCache>();

/**
 * Drops expired entries: product records past the cache lifetime, and whole credentials whose
 * sold list and names have expired and that have no records left. Then keeps at most
 * {@link MAX_CACHED_CREDENTIALS} credentials, dropping the least recently used.
 */
function evictExpired(now: number): void {
  for (const [key, c] of caches) {
    for (const [id, r] of c.productRecords) if (!fresh(r.at, now)) c.productRecords.delete(id);
    if (c.sold && !fresh(c.sold.at, now)) c.sold = undefined;
    if (c.names && !fresh(c.names.at, now)) c.names = undefined;
    for (const [k, pg] of c.progress) if (!fresh(pg.at, now)) c.progress.delete(k);
    if (!c.sold && !c.names && c.productRecords.size === 0 && c.progress.size === 0) caches.delete(key);
  }
}

/** Caches a product record, dropping the oldest records beyond {@link MAX_CACHED_PRODUCTS}. */
function rememberProduct(c: CredentialCache, id: number, entry: { at: number; value: Rec | null }): void {
  c.productRecords.delete(id); // re-insert so Map order stays oldest first
  c.productRecords.set(id, entry);
  while (c.productRecords.size > MAX_CACHED_PRODUCTS) {
    const oldest = c.productRecords.keys().next().value as number;
    c.productRecords.delete(oldest);
  }
}

/** Number of cached credentials (tests). */
export function cachedCredentialCount(): number {
  return caches.size;
}

/** Cache key for a credential: a hash, so the key itself is never kept in memory as a map key. */
export function credentialKey(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 32);
}

/** Empties the cache (tests). */
export function clearProductSearchCache(): void {
  caches.clear();
}

function cacheFor(key: string, now: number): CredentialCache {
  evictExpired(now);
  let c = caches.get(key);
  if (!c) {
    c = { productRecords: new Map(), progress: new Map(), lastUsed: now };
    caches.set(key, c);
  }
  c.lastUsed = now;
  if (caches.size > MAX_CACHED_CREDENTIALS) {
    const byAge = [...caches.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [k] of byAge.slice(0, caches.size - MAX_CACHED_CREDENTIALS)) caches.delete(k);
  }
  return c;
}

function fresh(at: number, now: number): boolean {
  return now - at < CACHE_TTL_MS;
}

function statusOf(err: unknown): unknown {
  return (err as { statusCode?: unknown } | null)?.statusCode;
}

/**
 * One API request with the bounded retry. The server also wraps each whole tool call in
 * withRateLimitRetry, so a 5xx or network failure that has already used up its retries here is
 * rethrown as a plain Error (no statusCode, not a TypeError). The outer wrapper then reports it
 * instead of running the whole search again. A 429 that gives up is already a
 * KqmRateLimitedError, and 4xx errors pass through unchanged (callers check 400/404).
 */
async function request<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await withRateLimitRetry(fn);
  } catch (err) {
    const code = statusOf(err);
    const serverError = typeof code === 'number' && code >= 500;
    const networkFailure = err instanceof TypeError && code === undefined;
    if (!serverError && !networkFailure) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const prefix = serverError ? `HTTP ${code}: ` : '';
    throw new Error(`${prefix}${message} (gave up after retrying; try again shortly)`, { cause: err });
  }
}

/** Reads the sales order lines of the last 12 months and groups them by product. */
async function loadSold(client: ProductSearchClient, now: number): Promise<SoldList> {
  const since = new Date(now - LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const lines: Rec[] = [];
  let complete = false;
  for (let page = 1; page <= MAX_LINE_PAGES; page++) {
    const res = await request(() => client.salesOrderLines.list({ page, pageSize: PAGE_SIZE, modifiedAfter: since }));
    const batch = Array.isArray(res) ? (res as Rec[]) : [];
    lines.push(...batch);
    if (batch.length < PAGE_SIZE) { complete = true; break; }
  }

  // Newest lines first, so each product's first title is the latest one it was sold under.
  const time = (l: Rec) => {
    const t = typeof l.createdDate === 'string' ? Date.parse(l.createdDate) : NaN;
    return Number.isNaN(t) ? 0 : t;
  };
  lines.sort((a, b) => time(b) - time(a));

  // modifiedAfter also returns older sales whose line was edited recently; drop lines created
  // before the window so they don't count as sold in the last 12 months.
  const sinceMs = Date.parse(since);
  const products = new Map<number, SoldProduct>();
  for (const l of lines) {
    const created = typeof l.createdDate === 'string' ? Date.parse(l.createdDate) : NaN;
    if (!Number.isNaN(created) && created < sinceMs) continue;
    const id = l.productID;
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) continue;
    const title = typeof l.title === 'string' ? l.title.replace(/\s+/g, ' ').trim() : '';
    let p = products.get(id);
    if (!p) {
      p = {
        productID: id,
        titles: [],
        timesSold: 0,
        quantitySold: 0,
        lastSold: typeof l.createdDate === 'string' ? l.createdDate : '',
        lastSoldPrice: l.price,
      };
      products.set(id, p);
    }
    if (title && !p.titles.includes(title)) p.titles.push(title);
    p.timesSold++;
    if (typeof l.quantity === 'number') p.quantitySold += l.quantity;
  }
  return { products, linesScanned: lines.length, complete, since };
}

async function loadNames(client: ProductSearchClient) {
  const categories = new Map<number, string>();
  const catRes = await request(() => client.categories.list());
  for (const c of Array.isArray(catRes) ? (catRes as Rec[]) : []) {
    if (typeof c.id === 'number' && typeof c.name === 'string') categories.set(c.id, c.name);
  }
  const brands = new Map<number, string>();
  let brandsComplete = false;
  for (let page = 1; page <= MAX_BRAND_PAGES; page++) {
    const res = await request(() => client.brands.list({ page, pageSize: PAGE_SIZE }));
    const batch = Array.isArray(res) ? (res as Rec[]) : [];
    for (const b of batch) if (typeof b.id === 'number' && typeof b.name === 'string') brands.set(b.id, b.name);
    if (batch.length < PAGE_SIZE) { brandsComplete = true; break; }
  }
  return { categories, brands, brandsComplete };
}

/**
 * The cached value when fresh, otherwise a new load. A failed load is dropped from the cache, so
 * the next search tries again. Concurrent searches share one load.
 */
type Slot<T> = { at: number; value: Promise<T> } | undefined;

function cached<T>(get: () => Slot<T>, set: (s: Slot<T>) => void, now: number, load: () => Promise<T>): Promise<T> {
  const slot = get();
  if (slot && fresh(slot.at, now)) return slot.value;
  const entry = { at: now, value: load() };
  set(entry);
  entry.value.catch(() => { if (get() === entry) set(undefined); });
  return entry.value;
}

export interface ProductSearchArgs {
  query?: unknown;
  categoryId?: unknown;
  brandId?: unknown;
  activeOnly?: unknown;
  recurring?: unknown;
  limit?: unknown;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function positiveInt(name: string, v: unknown): Result<number | undefined> {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return { ok: true, value: v };
  return { ok: false, error: `${name} must be a positive whole number.` };
}

function optionalBool(name: string, v: unknown): Result<boolean | undefined> {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v === 'boolean') return { ok: true, value: v };
  return { ok: false, error: `${name} must be true or false.` };
}

/**
 * Searches the products sold in the last 12 months.
 *
 * Ranking: products whose latest sold title contains every query word, then products with every
 * word in an older title they were sold under, then exact manufacturer part number hits (one-word
 * queries only; these may never have been sold). Within a group, the most often sold first.
 *
 * Filters (applied to the current product record): `categoryId`, `brandId`, `activeOnly` (default
 * true: active and not hidden), `recurring`. Product records are read in ranked order until
 * `limit` pass, reading at most {@link MAX_PRODUCT_LOOKUPS} uncached records per search.
 */
export async function productSearch(
  client: ProductSearchClient,
  cacheKey: string,
  args: ProductSearchArgs,
  now: number = Date.now(),
): Promise<Result<Rec>> {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return { ok: false, error: 'Give query: words to look for in product titles, for example "24 port poe switch" or "fortigate 60f".' };
  }
  const categoryId = positiveInt('categoryId', args.categoryId);
  if (!categoryId.ok) return categoryId;
  const brandId = positiveInt('brandId', args.brandId);
  if (!brandId.ok) return brandId;
  const activeOnlyArg = optionalBool('activeOnly', args.activeOnly);
  if (!activeOnlyArg.ok) return activeOnlyArg;
  const recurring = optionalBool('recurring', args.recurring);
  if (!recurring.ok) return recurring;
  let limit = DEFAULT_LIMIT;
  if (args.limit !== undefined && args.limit !== null) {
    if (!(typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0)) {
      return { ok: false, error: `limit must be a whole number from 1 to ${MAX_LIMIT}.` };
    }
    limit = Math.min(args.limit, MAX_LIMIT);
  }
  const activeOnly = activeOnlyArg.value !== false;

  const cache = cacheFor(cacheKey, now);
  const soldWasCached = !!cache.sold && fresh(cache.sold.at, now);
  const sold = await cached(() => cache.sold, (s) => { cache.sold = s; }, now, () => loadSold(client, now));

  // Rank sold products by their titles.
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hasAll = (text: string) => { const t = text.toLowerCase(); return words.every((w) => t.includes(w)); };
  type Candidate = { productID: number; rank: number; sold?: SoldProduct };
  const candidates: Candidate[] = [];
  for (const p of sold.products.values()) {
    if (p.titles.length && hasAll(p.titles[0])) candidates.push({ productID: p.productID, rank: 0, sold: p });
    else if (p.titles.some(hasAll)) candidates.push({ productID: p.productID, rank: 1, sold: p });
  }
  candidates.sort((a, b) => a.rank - b.rank || (b.sold!.timesSold - a.sold!.timesSold) || (b.sold!.quantitySold - a.sold!.quantitySold));

  // A one-word query may be a manufacturer part number: the API can match that exactly.
  let partNumberLookup = false;
  let partNumberCapped = false;
  if (words.length === 1) {
    partNumberLookup = true;
    const found: Rec[] = [];
    for (let page = 1; ; page++) {
      const res = await request(() => client.products.list({ manufacturerPartNumber: query, page, pageSize: PAGE_SIZE }));
      const rows = Array.isArray(res) ? (res as Rec[]) : [];
      found.push(...rows);
      if (rows.length < PAGE_SIZE) break;
      if (page >= MAX_PART_NUMBER_PAGES) { partNumberCapped = true; break; }
    }
    const seen = new Set(candidates.map((c) => c.productID));
    for (const pr of found) {
      if (typeof pr.id !== 'number') continue;
      const mpn = typeof pr.manufacturerPartNumber === 'string' ? pr.manufacturerPartNumber : '';
      if (mpn.toLowerCase() !== query.toLowerCase()) continue;
      // Keep the record so it isn't read again.
      rememberProduct(cache, pr.id, { at: now, value: pr });
      if (!seen.has(pr.id)) {
        candidates.push({ productID: pr.id, rank: 2, sold: sold.products.get(pr.id) });
        seen.add(pr.id);
      }
    }
  }

  const names = await cached(() => cache.names, (s) => { cache.names = s; }, now, () => loadNames(client));

  // Read candidates in ranked order until `limit` pass the filters. An identical search that
  // stopped at the lookup cap carries on from where it got to.
  const progressKey = JSON.stringify([words, activeOnly, categoryId.value ?? null, brandId.value ?? null, recurring.value ?? null]);
  const soldAt = cache.sold?.at ?? now;
  const saved = cache.progress.get(progressKey);
  const resume = saved && fresh(saved.at, now) && saved.soldAt === soldAt && saved.next <= candidates.length ? saved : undefined;
  const matches: Rec[] = resume ? resume.matches.slice(0, limit) : [];
  const missing: number[] = resume ? [...resume.missing] : [];
  let lookups = 0;
  let lookupCapped = false;
  let i = resume ? resume.next : 0;
  for (; i < candidates.length; i++) {
    const c = candidates[i];
    if (matches.length >= limit) break;
    let entry = cache.productRecords.get(c.productID);
    if (!entry || !fresh(entry.at, now)) {
      if (lookups >= MAX_PRODUCT_LOOKUPS) { lookupCapped = true; break; }
      lookups++;
      let record: Rec | null = null;
      try {
        const res = await request(() => client.products.get(c.productID));
        record = res && typeof res === 'object' ? (res as Rec) : null;
      } catch (err) {
        // A product removed from the catalogue answers 400 or 404. Anything else still fails.
        const code = statusOf(err);
        if (code !== 400 && code !== 404) throw err;
      }
      entry = { at: now, value: record };
      rememberProduct(cache, c.productID, entry);
    }
    const pr = entry.value;
    if (!pr) { missing.push(c.productID); continue; }
    if (activeOnly && (pr.isActive === false || pr.isHidden === true)) continue;
    if (categoryId.value !== undefined && pr.categoryID !== categoryId.value) continue;
    if (brandId.value !== undefined && pr.brandID !== brandId.value) continue;
    if (recurring.value !== undefined && Boolean(pr.isRecurring) !== recurring.value) continue;

    const categoryName = typeof pr.categoryID === 'number' ? names.categories.get(pr.categoryID) : undefined;
    const brandName = typeof pr.brandID === 'number' ? names.brands.get(pr.brandID) : undefined;
    matches.push({
      id: pr.id,
      title: pr.title,
      manufacturerPartNumber: pr.manufacturerPartNumber,
      productNumber: pr.productNumber,
      price: pr.price,
      retailPrice: pr.retailPrice,
      categoryID: pr.categoryID,
      ...(categoryName ? { categoryName } : {}),
      brandID: pr.brandID,
      ...(brandName ? { brandName } : {}),
      isRecurring: pr.isRecurring,
      recurringType: pr.recurringType,
      isActive: pr.isActive,
      isHidden: pr.isHidden,
      matchedBy: c.rank === 2 ? 'partNumber' : 'title',
      soldInLast12Months: !!c.sold,
      ...(c.sold
        ? {
            soldAs: c.sold.titles.slice(0, MAX_TITLES_SHOWN),
            timesSold: c.sold.timesSold,
            quantitySold: c.sold.quantitySold,
            lastSold: c.sold.lastSold,
            lastSoldPrice: c.sold.lastSoldPrice,
          }
        : {}),
    });
  }

  cache.progress.delete(progressKey);
  if (lookupCapped) {
    cache.progress.set(progressKey, { at: now, soldAt, next: i, matches: [...matches], missing: [...missing] });
    while (cache.progress.size > MAX_SEARCH_PROGRESS) cache.progress.delete(cache.progress.keys().next().value as string);
  }

  const notes: string[] = [];
  if (!sold.complete) {
    notes.push(`Read the limit of ${MAX_LINE_PAGES * PAGE_SIZE} sales order lines, so older sales in the 12 months may be missing.`);
  }
  if (lookupCapped) {
    notes.push(`Stopped after reading ${MAX_PRODUCT_LOOKUPS} product records; ${candidates.length - i} more sold products match the words. Search again with the same words and filters to carry on from there, or use more specific words or filters.`);
  }
  if (partNumberCapped) {
    notes.push(`More than ${MAX_PART_NUMBER_PAGES * PAGE_SIZE} catalogue products have this part number; only the first ${MAX_PART_NUMBER_PAGES * PAGE_SIZE} were checked.`);
  }
  if (missing.length) notes.push(`Sold products no longer in the catalogue: ${missing.join(', ')}.`);
  if (!names.brandsComplete) notes.push('Some brand names could not be resolved (too many brands).');
  if (matches.length === 0) {
    notes.push('Nothing sold in the last 12 months matches. For a product never sold, look it up by exact manufacturer part number with kqm_product_list (manufacturerPartNumber).');
  }

  return {
    ok: true,
    value: {
      query,
      soldSince: sold.since,
      salesOrderLinesScanned: sold.linesScanned,
      productsSold: sold.products.size,
      cached: soldWasCached,
      candidates: candidates.length,
      partNumberLookup,
      returned: matches.length,
      matches,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    },
  };
}
