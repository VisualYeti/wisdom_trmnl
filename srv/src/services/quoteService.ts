import { getDb, prepare } from '../db/index.js';
import { markdownToHtml } from './quoteParser.js';

interface Quote {
  id: number;
  content: string;
  is_active: boolean;
}

interface DailyQuoteRecord {
  id: number;
  quote_id: number;
  quote_date: string;
  is_related: boolean;
  parent_chain_id: number | null;
  chain_position: number;
}

interface RelatedQuote {
  id: number;
  parent_quote_id: number;
  related_quote_id: number;
  relation_order: number;
  content: string;
}

export interface QuoteResponse {
  quote: string;
  quoteHtml: string;
  id: number;
  date: string;
  isRelated: boolean;
  chainInfo: {
    parentQuote: string;
    position: number;
    totalInChain: number;
  } | null;
  cycleProgress: {
    served: number;
    total: number;
  };
}

export type QuoteLookup =
  | { status: 'ok'; quote: QuoteResponse }
  // The quote table is empty (sync has not run or failed)
  | { status: 'no_quotes' }
  // The date is outside the write window and has no stored pick
  | { status: 'no_quote_for_date' };

export interface HistoryEntry {
  date: string;
  quote: string;
  quoteHtml: string;
}

// ---------------------------------------------------------------------------
// Date helpers. Dates are plain "YYYY-MM-DD" strings handled in UTC so the
// server's own time zone never affects which day is "yesterday".
// ---------------------------------------------------------------------------

export function utcDateString(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function isValidDateString(date?: unknown): date is string {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  // Round-trip so impossible dates such as 2026-02-31 are rejected
  const parsed = new Date(date + 'T00:00:00Z');
  return !isNaN(parsed.getTime()) && utcDateString(parsed) === date;
}

export function addDays(date: string, days: number): string {
  const parsed = new Date(date + 'T00:00:00Z');
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return utcDateString(parsed);
}

// A new pick may only be created for the server's UTC yesterday, today or
// tomorrow. Every real client's local date falls inside that window
// (UTC-12 to UTC+14), and it stops stray or hostile dates from consuming the
// cycle or writing junk rows.
export function isDateInWriteWindow(date: string, now: Date = new Date()): boolean {
  const today = utcDateString(now);
  return date >= addDays(today, -1) && date <= addDays(today, 1);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function getCycleProgress(): { served: number; total: number } {
  const totalResult = prepare(`
    SELECT COUNT(*) as count FROM quotes WHERE is_active = TRUE
  `).get() as { count: number };

  const servedResult = prepare(`
    SELECT COUNT(DISTINCT quote_id) as count FROM served_quotes
  `).get() as { count: number };

  return {
    served: servedResult.count,
    total: totalResult.count,
  };
}

function getQuoteById(id: number): Quote | undefined {
  return prepare('SELECT * FROM quotes WHERE id = ?').get(id) as Quote | undefined;
}

function getDailyQuote(date: string): DailyQuoteRecord | undefined {
  return prepare('SELECT * FROM daily_quote WHERE quote_date = ?').get(date) as DailyQuoteRecord | undefined;
}

function saveDailyQuote(
  date: string,
  quoteId: number,
  isRelated: boolean,
  parentChainId: number | null,
  chainPosition: number
): void {
  prepare(`
    INSERT INTO daily_quote (quote_date, quote_id, is_related, parent_chain_id, chain_position)
    VALUES (?, ?, ?, ?, ?)
  `).run(date, quoteId, isRelated ? 1 : 0, parentChainId, chainPosition);
}

function markAsServed(quoteId: number, date: string): void {
  prepare(`
    INSERT INTO served_quotes (quote_id, served_date)
    VALUES (?, ?)
  `).run(quoteId, date);
}

// Active related quotes for a parent, in chain order. Quotes that were
// removed upstream (inactive) are skipped so a chain never serves them.
function getRelatedQuotes(parentQuoteId: number): RelatedQuote[] {
  return prepare(`
    SELECT qr.*, q.content
    FROM quote_relations qr
    JOIN quotes q ON qr.related_quote_id = q.id
    WHERE qr.parent_quote_id = ?
    AND q.is_active = TRUE
    ORDER BY qr.relation_order
  `).all(parentQuoteId) as RelatedQuote[];
}

function resetCycleIfNeeded(): boolean {
  // Count unserved active quotes
  const unservedResult = prepare(`
    SELECT COUNT(*) as count FROM quotes q
    WHERE q.is_active = TRUE
    AND q.id NOT IN (SELECT quote_id FROM served_quotes)
  `).get() as { count: number };

  if (unservedResult.count === 0) {
    // Reset the cycle
    prepare('DELETE FROM served_quotes').run();
    console.log('Quote cycle reset - all quotes have been served');
    return true;
  }

  return false;
}

function selectRandomUnservedQuote(): Quote | undefined {
  // Select a random unserved quote that is either:
  // 1. Not a related quote (standalone)
  // 2. A parent quote (has related quotes itself)
  // This prevents selecting quotes that only appear as "Related:" entries
  return prepare(`
    SELECT q.* FROM quotes q
    WHERE q.is_active = TRUE
    AND q.id NOT IN (SELECT quote_id FROM served_quotes)
    AND (
      q.id NOT IN (SELECT related_quote_id FROM quote_relations)
      OR q.id IN (SELECT parent_quote_id FROM quote_relations)
    )
    ORDER BY RANDOM()
    LIMIT 1
  `).get() as Quote | undefined;
}

function buildResponse(quote: Quote, date: string, record: DailyQuoteRecord | null): QuoteResponse {
  let chainInfo: QuoteResponse['chainInfo'] = null;

  if (record?.is_related && record.parent_chain_id) {
    chainInfo = {
      parentQuote: getQuoteById(record.parent_chain_id)?.content || '',
      position: record.chain_position,
      totalInChain: getRelatedQuotes(record.parent_chain_id).length,
    };
  }

  return {
    quote: quote.content,
    quoteHtml: markdownToHtml(quote.content),
    id: quote.id,
    date,
    isRelated: Boolean(record?.is_related),
    chainInfo,
    cycleProgress: getCycleProgress(),
  };
}

// Pick and store the quote for a date that has no row yet. "Yesterday" is the
// requested date minus one day, so a Related: chain continues on the next day
// no matter which time zone asks for the new day first.
function pickQuoteForDate(date: string): DailyQuoteRecord | null {
  const yesterdayRecord = getDailyQuote(addDays(date, -1));

  if (yesterdayRecord) {
    // Yesterday was a main quote: start its chain. Yesterday was mid-chain:
    // continue it. Either way, take the next related quote after the last one
    // served.
    const parentId = yesterdayRecord.is_related
      ? yesterdayRecord.parent_chain_id
      : yesterdayRecord.quote_id;
    const lastPosition = yesterdayRecord.is_related ? yesterdayRecord.chain_position : 0;

    if (parentId) {
      const next = getRelatedQuotes(parentId).find((r) => r.relation_order > lastPosition);
      if (next) {
        saveDailyQuote(date, next.related_quote_id, true, parentId, next.relation_order);
        markAsServed(next.related_quote_id, date);
        return getDailyQuote(date) ?? null;
      }
    }
    // No chain to continue, fall through to random selection
  }

  resetCycleIfNeeded();

  const randomQuote = selectRandomUnservedQuote();
  if (!randomQuote) {
    return null; // No quotes available
  }

  saveDailyQuote(date, randomQuote.id, false, null, 0);
  markAsServed(randomQuote.id, date);
  return getDailyQuote(date) ?? null;
}

// Get the quote for a client's local date (or the server's UTC date when the
// client sends none or an invalid one). Stored picks are always returned; a
// new pick is only created for dates inside the write window.
export function getQuoteForDate(clientDate?: unknown, now: Date = new Date()): QuoteLookup {
  const date = isValidDateString(clientDate) ? clientDate : utcDateString(now);

  const stored = getDailyQuote(date);
  if (stored) {
    const quote = getQuoteById(stored.quote_id);
    if (quote) {
      return { status: 'ok', quote: buildResponse(quote, date, stored) };
    }
  }

  if (!isDateInWriteWindow(date, now)) {
    return { status: 'no_quote_for_date' };
  }

  const db = getDb();
  const record = db.transaction(() => pickQuoteForDate(date))();
  const quote = record ? getQuoteById(record.quote_id) : undefined;

  if (!record || !quote) {
    return { status: 'no_quotes' };
  }

  return { status: 'ok', quote: buildResponse(quote, date, record) };
}

// Stored picks for the `days` days before `date`, newest first. Days with no
// stored pick are left out. Read only: never creates a pick.
export function getQuoteHistory(date: string, days: number): HistoryEntry[] {
  const rows = prepare(`
    SELECT d.quote_date, q.content
    FROM daily_quote d
    JOIN quotes q ON q.id = d.quote_id
    WHERE d.quote_date BETWEEN ? AND ?
    ORDER BY d.quote_date DESC
  `).all(addDays(date, -days), addDays(date, -1)) as { quote_date: string; content: string }[];

  return rows.map((row) => ({
    date: row.quote_date,
    quote: row.content,
    quoteHtml: markdownToHtml(row.content),
  }));
}

export function getRandomQuote(now: Date = new Date()): QuoteResponse | null {
  // Exclude quotes that only appear as related quotes (not parent quotes)
  const quote = prepare(`
    SELECT q.* FROM quotes q
    WHERE q.is_active = TRUE
    AND (
      q.id NOT IN (SELECT related_quote_id FROM quote_relations)
      OR q.id IN (SELECT parent_quote_id FROM quote_relations)
    )
    ORDER BY RANDOM()
    LIMIT 1
  `).get() as Quote | undefined;

  if (!quote) {
    return null;
  }

  return buildResponse(quote, utcDateString(now), null);
}

export function getQuoteStats(): {
  totalQuotes: number;
  activeQuotes: number;
  servedQuotes: number;
  relatedChains: number;
} {
  const total = (prepare('SELECT COUNT(*) as count FROM quotes').get() as { count: number }).count;
  const active = (prepare('SELECT COUNT(*) as count FROM quotes WHERE is_active = TRUE').get() as { count: number }).count;
  const served = (prepare('SELECT COUNT(DISTINCT quote_id) as count FROM served_quotes').get() as { count: number }).count;
  const chains = (prepare('SELECT COUNT(DISTINCT parent_quote_id) as count FROM quote_relations').get() as { count: number }).count;

  return {
    totalQuotes: total,
    activeQuotes: active,
    servedQuotes: served,
    relatedChains: chains,
  };
}

// Admin reset. Note this also wipes daily_quote, which empties every client's
// history view.
export function resetServedQuotes(): void {
  const db = getDb();
  db.transaction(() => {
    prepare('DELETE FROM served_quotes').run();
    prepare('DELETE FROM daily_quote').run();
  })();
  console.log('Served quotes and daily quote cache reset');
}
