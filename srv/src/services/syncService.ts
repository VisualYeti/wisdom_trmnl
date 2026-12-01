import crypto from 'crypto';
import cron from 'node-cron';
import { getDb } from '../db/index.js';
import { config } from '../config.js';
import { parseWisdomMarkdown, type ParsedQuote } from './quoteParser.js';

interface SyncResult {
  success: boolean;
  quotesAdded: number;
  quotesUpdated: number;
  error?: string;
}

const FETCH_TIMEOUT_MS = 15_000;

// Refuse a sync that would deactivate more than this share of active quotes.
// Protects against an upstream format change or an error page served with a
// 200, either of which would otherwise retire every quote at once.
const MAX_DEACTIVATED_SHARE = 0.5;

export async function fetchWisdomMarkdown(): Promise<string> {
  const response = await fetch(config.wisdomSourceUrl, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch wisdom.md: ${response.status} ${response.statusText}`);
  }

  return response.text();
}

export async function syncQuotesFromSource(): Promise<SyncResult> {
  const db = getDb();
  let quotesAdded = 0;
  let quotesUpdated = 0;

  try {
    const markdown = await fetchWisdomMarkdown();
    const { quotes, stats } = parseWisdomMarkdown(markdown);

    if (config.isDev) {
      console.log(`Parsed ${stats.quotesFound} quotes (${stats.relatedChains} with related chains)`);
    }

    if (quotes.length === 0) {
      throw new Error('Parsed 0 quotes from source; refusing to sync.');
    }

    const activeCount = (db.prepare('SELECT COUNT(*) as count FROM quotes WHERE is_active = TRUE').get() as { count: number }).count;
    if (activeCount > 0 && quotes.length < activeCount * (1 - MAX_DEACTIVATED_SHARE)) {
      throw new Error(
        `Parsed only ${quotes.length} quotes but ${activeCount} are active; refusing to sync.`
      );
    }

    // Insert only when the quote is new; otherwise just reactivate it. An
    // upsert would use up an AUTOINCREMENT id on every sync.
    const insertQuote = db.prepare(`
      INSERT INTO quotes (content, content_hash, is_active)
      VALUES (?, ?, TRUE)
    `);

    const activateQuote = db.prepare(`
      UPDATE quotes SET is_active = TRUE WHERE id = ?
    `);

    const upsertRelation = db.prepare(`
      INSERT INTO quote_relations (parent_quote_id, related_quote_id, relation_order)
      VALUES (?, ?, ?)
      ON CONFLICT(parent_quote_id, related_quote_id) DO UPDATE SET
        relation_order = excluded.relation_order
      RETURNING id
    `);

    const getQuoteByHash = db.prepare(`
      SELECT id FROM quotes WHERE content_hash = ?
    `);

    // Returns the quote's id and whether it was newly added
    const ensureQuote = (content: string, contentHash: string): { id: number; added: boolean } => {
      const existing = getQuoteByHash.get(contentHash) as { id: number } | undefined;
      if (existing) {
        activateQuote.run(existing.id);
        return { id: existing.id, added: false };
      }
      const result = insertQuote.run(content, contentHash);
      return { id: Number(result.lastInsertRowid), added: true };
    };

    const transaction = db.transaction((quotes: ParsedQuote[]) => {
      // Mark all quotes inactive; the ones still in the source are
      // reactivated below
      db.prepare('UPDATE quotes SET is_active = FALSE').run();
      const keptRelationIds: number[] = [];

      for (const quote of quotes) {
        const parent = ensureQuote(quote.content, quote.contentHash);
        if (parent.added) {
          quotesAdded++;
        } else {
          quotesUpdated++;
        }

        // Process related quotes
        for (let i = 0; i < quote.relatedQuotes.length; i++) {
          const relatedContent = quote.relatedQuotes[i];
          const relatedHash = crypto
            .createHash('sha256')
            .update(relatedContent)
            .digest('hex');

          const related = ensureQuote(relatedContent, relatedHash);
          const row = upsertRelation.get(parent.id, related.id, i + 1) as { id: number };
          keptRelationIds.push(row.id);
        }
      }

      // Drop relations the source no longer has (a follow-up moved to another
      // quote or became a quote of its own), so chains match the source and a
      // former follow-up can be picked at random again. Stored daily_quote rows
      // are not affected.
      db.prepare('DELETE FROM quote_relations WHERE id NOT IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(keptRelationIds));
    });

    transaction(quotes);

    // Log the sync
    db.prepare(`
      INSERT INTO sync_log (source_url, quotes_added, quotes_updated, success)
      VALUES (?, ?, ?, TRUE)
    `).run(config.wisdomSourceUrl, quotesAdded, quotesUpdated);

    if (config.isDev) {
      console.log(`Sync complete: ${quotesAdded} added, ${quotesUpdated} updated`);
    }

    return { success: true, quotesAdded, quotesUpdated };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';

    // Log the failed sync
    db.prepare(`
      INSERT INTO sync_log (source_url, success, error_message)
      VALUES (?, FALSE, ?)
    `).run(config.wisdomSourceUrl, errorMessage);

    console.error('Sync failed:', errorMessage);

    return { success: false, quotesAdded: 0, quotesUpdated: 0, error: errorMessage };
  }
}

export function getLastSyncTime(): Date | null {
  const db = getDb();
  const row = db.prepare(`
    SELECT sync_timestamp FROM sync_log
    WHERE success = TRUE
    ORDER BY sync_timestamp DESC
    LIMIT 1
  `).get() as { sync_timestamp: string } | undefined;

  // SQLite's CURRENT_TIMESTAMP is UTC ("YYYY-MM-DD HH:MM:SS") with no zone
  // marker; parsed as-is it would be read as server local time
  return row ? new Date(row.sync_timestamp.replace(' ', 'T') + 'Z') : null;
}

export function shouldSync(): boolean {
  const lastSync = getLastSyncTime();

  if (!lastSync) {
    return true; // Never synced
  }

  // Check if last sync was more than 24 hours ago
  const hoursSinceSync = (Date.now() - lastSync.getTime()) / (1000 * 60 * 60);
  return hoursSinceSync >= 24;
}

export async function syncIfNeeded(): Promise<void> {
  if (shouldSync()) {
    console.log('Syncing quotes from source...');
    await syncQuotesFromSource();
  }
}

let cronJob: cron.ScheduledTask | null = null;

export function startSyncScheduler(): void {
  if (cronJob) {
    return; // Already started
  }

  // Schedule daily sync at configured hour
  const cronExpression = `0 ${config.syncHour} * * *`;

  cronJob = cron.schedule(cronExpression, async () => {
    console.log('Running scheduled sync...');
    await syncQuotesFromSource();
  });

  console.log(`Sync scheduler started (runs daily at ${config.syncHour}:00)`);
}

export function stopSyncScheduler(): void {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
  }
}
