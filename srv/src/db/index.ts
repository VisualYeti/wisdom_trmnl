import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let db: Database.Database | null = null;
const statementCache = new Map<string, Database.Statement>();

export function getDb(): Database.Database {
  if (!db) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return db;
}

// Prepare a statement once per connection and reuse it on later calls.
export function prepare(sql: string): Database.Statement {
  let statement = statementCache.get(sql);
  if (!statement) {
    statement = getDb().prepare(sql);
    statementCache.set(sql, statement);
  }
  return statement;
}

export function initDb(): Database.Database {
  if (db) {
    return db;
  }

  // Ensure data directory exists
  const dbDir = path.dirname(config.databasePath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  db = new Database(config.databasePath);

  // Enable WAL mode for better concurrent access
  db.pragma('journal_mode = WAL');
  // Safe with WAL (no corruption on power loss) and avoids an fsync per write
  db.pragma('synchronous = NORMAL');

  // Run schema
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schema = fs.readFileSync(schemaPath, 'utf-8');
  db.exec(schema);

  if (config.isDev) {
    console.log(`Database initialized at ${config.databasePath}`);
  }

  return db;
}

export function closeDb(): void {
  if (db) {
    statementCache.clear();
    db.close();
    db = null;
  }
}
