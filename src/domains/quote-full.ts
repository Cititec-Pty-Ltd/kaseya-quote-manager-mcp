/**
 * kqm_quote_full: one quote with all its sections and line items, by quote number or ID.
 *
 * Reading a quote otherwise takes several steps that are easy to get wrong: kqm_quote_get
 * needs the numeric quote ID (not the quote number shown to people, such as "Q-1001"),
 * sections come from kqm_quote_section_list, and line items can only be listed one section
 * at a time with kqm_quote_line_list. This does all of that in one call, sequentially.
 *
 * One quote can take a dozen or more requests (one per section), so they are paced: at least
 * {@link DEFAULT_MIN_INTERVAL_MS} apart, which keeps a single call under the API's 60 requests a
 * minute. Each request has its own bounded retry (withRateLimitRetry), so a 429 or a 5xx part-way
 * through repeats that one request instead of reading the whole quote again.
 *
 * A quote number found by the lookup is cached per credential for an hour (see
 * quote-number-cache.ts), so reading the same quote again skips the quote-list scan. A cached id
 * that now answers 404 is dropped and the number is looked up again, once.
 */

import { withRateLimitRetry } from '../utils/rate-limit.js';
import { QuoteNumberCache, quoteNumberCache, type LookupOutcome } from '../utils/quote-number-cache.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 20;

/** Least time between two API requests made by one kqm_quote_full call (about 54 a minute). */
export const DEFAULT_MIN_INTERVAL_MS = 1100;

/** Pacing for {@link quoteFull}; tests override it. */
export interface QuoteFullPacing {
  minIntervalMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const quoteFullPacing: QuoteFullPacing = {
  minIntervalMs: DEFAULT_MIN_INTERVAL_MS,
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/**
 * Wraps one API call: waits until at least minIntervalMs has passed since the previous request,
 * then makes it with its own bounded retry.
 */
function pacer(pacing: QuoteFullPacing) {
  let last = -Infinity;
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const wait = last + pacing.minIntervalMs - pacing.now();
    if (wait > 0) await pacing.sleep(wait);
    return withRateLimitRetry(() => {
      last = pacing.now();
      return fn();
    }, { sleep: pacing.sleep });
  };
}

type Rec = Record<string, unknown>;

/**
 * The parts of the Quote Manager client that {@link quoteFull} uses: the quote list (to find a
 * quote by its number), the quote get (to read it in full by id), and the section and line lists.
 */
export interface QuoteFullClient {
  quotes: { list: (p: Rec) => Promise<unknown>; get: (id: number) => Promise<unknown> };
  quoteSections: { list: (p: Rec) => Promise<unknown> };
  quoteLines: { list: (p: Rec) => Promise<unknown> };
}

const NAMED_ENTITIES: Record<string, string> = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

/** Decodes the named entities above and decimal or hex numeric ones (`&#8211;`, `&#x2013;`) in one pass. */
function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
      return code === 0xa0 ? ' ' : String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Section titles are stored as HTML; this gives readable text. */
export function htmlToText(html: unknown): string | null {
  if (typeof html !== 'string' || html.trim() === '') return null;
  const stripped = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p|li|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  const text = decodeEntities(stripped)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return text || null;
}

/** Every page of a list call (page size PAGE_SIZE, at most MAX_PAGES pages). */
async function allPages(list: (p: Rec) => Promise<unknown>, params: Rec): Promise<{ items: Rec[]; truncated: boolean }> {
  const items: Rec[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await list({ ...params, page, pageSize: PAGE_SIZE });
    const batch = Array.isArray(res) ? (res as Rec[]) : [];
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return { items, truncated: false };
  }
  return { items, truncated: true };
}

const LINE_FIELDS = [
  'id', 'lineNumber', 'title', 'description', 'productID', 'productNumber', 'quantity', 'price',
  'tax', 'taxRate', 'discountMethod', 'discountValue', 'isOptional', 'isSelected',
  'isQuantityEditable', 'isRecurring', 'recurringType', 'recurringDuration',
] as const;

function pick(rec: Rec, keys: readonly string[]): Rec {
  const out: Rec = {};
  for (const k of keys) if (k in rec) out[k] = rec[k];
  return out;
}

function byLineNumber(a: Rec, b: Rec): number {
  return (Number(a.lineNumber) || 0) - (Number(b.lineNumber) || 0);
}

/**
 * What {@link quoteFull} returns. `ok: false` covers only invalid arguments, a quote number that
 * matches no quote or several, and an id that returns nothing. A failed vendor call is not turned
 * into `ok: false`: it rejects the promise, so the caller's error handling sees the vendor's own
 * error and status code.
 */
export type QuoteFullResult =
  | { ok: true; value: Rec }
  | { ok: false; error: string };

type NumberLookup =
  | { kind: 'found'; id: number; truncated: boolean }
  | { kind: 'none'; truncated: boolean }
  | { kind: 'many'; ids: unknown[]; truncated: boolean };

/** Scans the quote list for one quote number (case-insensitive). */
async function findQuoteNumber(client: QuoteFullClient, wantedNumber: string): Promise<LookupOutcome<NumberLookup>> {
  const lookup = await allPages((p) => client.quotes.list(p), { quoteNumber: wantedNumber });
  const found = lookup.items.filter(
    (q) => typeof q.quoteNumber === 'string' && q.quoteNumber.toLowerCase() === wantedNumber.toLowerCase()
  );
  const truncated = lookup.truncated;
  if (found.length === 0) return { value: { kind: 'none', truncated }, cacheable: false };
  if (found.length > 1) return { value: { kind: 'many', ids: found.map((q) => q.id), truncated }, cacheable: false };
  const id = Number(found[0].id);
  // Only a single match from a complete scan is cached: a capped scan may have missed another.
  const cacheable = !truncated && Number.isInteger(id) && id > 0;
  return { value: { kind: 'found', id, truncated }, cacheable };
}

function isNotFound(err: unknown): boolean {
  return (err as { statusCode?: unknown } | null)?.statusCode === 404;
}

/** Options for {@link quoteFull}: the quote-number cache to use (tests pass their own). */
export interface QuoteFullCacheOptions {
  cache?: QuoteNumberCache;
}

/**
 * Reads one quote with all its sections and line items.
 *
 * Identifier precedence: a non-empty (trimmed) `quoteNumber` selects the lookup by number, matched
 * case-insensitively, and the match is then read in full by id. `id` is used only when no
 * `quoteNumber` is given.
 *
 * Pagination: every list (the quote-number lookup, the sections, and each section's lines) is read
 * with a page size of 100 and at most 20 pages. When a list reaches that cap, more records may
 * exist, and the result says so in `note` (or, for a failed lookup, in the error).
 *
 * Caching: when `cacheKey` (a hash of the API key, never the key itself) is given, a quote number
 * found by a complete lookup is cached for an hour. A miss, several matches, a capped lookup or a
 * failed lookup is not cached. A cached id that answers 404 (or nothing) is dropped and the number
 * is looked up again, once. Without `cacheKey` nothing is cached.
 *
 * Errors: see {@link QuoteFullResult}. A failed vendor call rejects the returned promise.
 */
export async function quoteFull(
  rawClient: QuoteFullClient,
  args: { quoteNumber?: unknown; id?: unknown; cacheKey?: string },
  pacing: QuoteFullPacing = quoteFullPacing,
  options: QuoteFullCacheOptions = {}
): Promise<QuoteFullResult> {
  const cache = options.cache ?? quoteNumberCache;
  const paced = pacer(pacing);
  const client: QuoteFullClient = {
    quotes: {
      list: (p) => paced(() => rawClient.quotes.list(p)),
      get: (id) => paced(() => rawClient.quotes.get(id)),
    },
    quoteSections: { list: (p) => paced(() => rawClient.quoteSections.list(p)) },
    quoteLines: { list: (p) => paced(() => rawClient.quoteLines.list(p)) },
  };
  const wantedNumber = typeof args.quoteNumber === 'string' ? args.quoteNumber.trim() : '';
  const wantedId = typeof args.id === 'number' && Number.isInteger(args.id) && args.id > 0 ? args.id : undefined;
  if (!wantedNumber && wantedId === undefined) {
    return { ok: false, error: 'Give quoteNumber (for example "Q-1001") or the numeric quote id.' };
  }

  const notes: string[] = [];
  let quoteId = wantedId as number;
  let res: unknown;
  if (wantedNumber) {
    const key = args.cacheKey ? QuoteNumberCache.key(args.cacheKey, wantedNumber) : undefined;
    const cachedId = key ? cache.get(key) : undefined;
    let usedCache = false;
    if (key && cachedId !== undefined) {
      try {
        res = await client.quotes.get(cachedId);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        res = undefined;
      }
      if (res && typeof res === 'object') {
        quoteId = cachedId;
        usedCache = true;
      } else {
        // The cached id no longer answers: forget it and look the number up again (once).
        cache.delete(key);
      }
    }
    if (!usedCache) {
      const load = () => findQuoteNumber(client, wantedNumber);
      const { value: lookup } = key
        ? await cache.lookup(key, load, (v) => (v.kind === 'found' ? v.id : NaN))
        : await load();
      const capped = lookup.truncated
        ? ` The lookup reached its limit of ${MAX_PAGES * PAGE_SIZE} records, so this may be incomplete.`
        : '';
      if (lookup.kind === 'none') {
        return { ok: false, error: `No quote with quote number "${wantedNumber}".${capped}` };
      }
      if (lookup.kind === 'many') {
        return { ok: false, error: `${lookup.ids.length} quotes have quote number "${wantedNumber}"; give the id instead (ids: ${lookup.ids.join(', ')}).${capped}` };
      }
      if (lookup.truncated) {
        notes.push(`The quote-number lookup reached its limit of ${MAX_PAGES * PAGE_SIZE} records, so another quote with this number may exist.`);
      }
      quoteId = lookup.id;
      res = await client.quotes.get(quoteId);
    }
  } else {
    res = await client.quotes.get(quoteId);
  }

  // The quote is always read by id: a list row may leave out fields the full record has.
  if (!res || typeof res !== 'object') return { ok: false, error: `No quote with id ${quoteId}.` };
  const quote = res as Rec;

  const sectionsRes = await allPages((p) => client.quoteSections.list(p), { quoteID: quoteId });
  const sections: Rec[] = [];
  let lineCount = 0;
  let truncated = sectionsRes.truncated;
  for (const s of [...sectionsRes.items].sort(byLineNumber)) {
    const linesRes = await allPages((p) => client.quoteLines.list(p), { quoteSectionID: s.id });
    truncated = truncated || linesRes.truncated;
    const lines = [...linesRes.items].sort(byLineNumber).map((l) => pick(l, LINE_FIELDS));
    lineCount += lines.length;
    sections.push({
      id: s.id,
      lineNumber: s.lineNumber,
      type: s.type,
      title: htmlToText(s.title),
      isMultiChoice: s.isMultiChoice,
      isSelected: s.isSelected,
      lines,
    });
  }
  if (truncated) {
    notes.push(`A section or line list reached the limit of ${MAX_PAGES * PAGE_SIZE} records, so more sections or lines may exist.`);
  }

  return {
    ok: true,
    value: {
      quote,
      sectionCount: sections.length,
      lineCount,
      sections,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    },
  };
}
