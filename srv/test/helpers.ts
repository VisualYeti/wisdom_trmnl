// Test environment. Imported first by every test file so it runs before the
// app's config module reads process.env (dotenv never overrides set values).
process.env.DATABASE_PATH = ':memory:';
process.env.NODE_ENV = 'test';
process.env.PUBLIC_RATE_LIMIT_MAX_REQUESTS = '1000';
process.env.RATE_LIMIT_MAX_REQUESTS = '1000';
// Production runs in America/Chicago; date logic must not depend on it.
process.env.TZ = 'America/Chicago';

const { initDb, closeDb, getDb } = await import('../src/db/index.js');

export { getDb };

export function freshDb(): void {
  closeDb();
  initDb();
}

export function addQuote(content: string): number {
  const result = getDb()
    .prepare('INSERT INTO quotes (content, content_hash, is_active) VALUES (?, ?, TRUE)')
    .run(content, `hash:${content}`);
  return Number(result.lastInsertRowid);
}

export function addRelation(parentId: number, relatedId: number, order: number): void {
  getDb()
    .prepare('INSERT INTO quote_relations (parent_quote_id, related_quote_id, relation_order) VALUES (?, ?, ?)')
    .run(parentId, relatedId, order);
}

export function addDailyQuote(date: string, quoteId: number): void {
  getDb()
    .prepare('INSERT INTO daily_quote (quote_date, quote_id, is_related, parent_chain_id, chain_position) VALUES (?, ?, 0, NULL, 0)')
    .run(date, quoteId);
}

export function tableCounts(): { daily: number; served: number } {
  const db = getDb();
  return {
    daily: (db.prepare('SELECT COUNT(*) AS n FROM daily_quote').get() as { n: number }).n,
    served: (db.prepare('SELECT COUNT(*) AS n FROM served_quotes').get() as { n: number }).n,
  };
}

export function dailyRow(date: string): { quote_id: number; is_related: number; chain_position: number } | undefined {
  return getDb()
    .prepare('SELECT quote_id, is_related, chain_position FROM daily_quote WHERE quote_date = ?')
    .get(date) as { quote_id: number; is_related: number; chain_position: number } | undefined;
}

export function todayUtc(offsetDays = 0): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}
