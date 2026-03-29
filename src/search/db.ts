import { createClient, type Client } from '@libsql/client';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { EmbeddingProvider } from './provider.js';

export type SchemaResult = { rebuilt: boolean };

export function openDb(latDir: string): Client {
  const cacheDir = join(latDir, '.cache');
  mkdirSync(cacheDir, { recursive: true });

  const client = createClient({
    url: `file:${join(cacheDir, 'vectors.db')}`,
  });

  return client;
}

export async function ensureSchema(
  db: Client,
  provider: EmbeddingProvider,
): Promise<SchemaResult> {
  const existing = await db.execute(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='sections'`,
  );
  const tableExists = existing.rows.length > 0;

  if (tableExists) {
    let storedDimensions: number | null = null;
    try {
      const row = await db.execute(
        `SELECT value FROM meta WHERE key = 'embedding_dimensions'`,
      );
      if (row.rows[0])
        storedDimensions = parseInt(row.rows[0].value as string, 10);
    } catch {
      // meta table doesn't exist yet (old schema) — treat as unknown
    }

    if (storedDimensions !== null && storedDimensions !== provider.dimensions) {
      await db.execute('DROP INDEX IF EXISTS sections_vec_idx');
      await db.execute('DROP TABLE IF EXISTS sections');
      await db.execute('DROP TABLE IF EXISTS meta');
      await createTables(db, provider);
      return { rebuilt: true };
    }
  }

  await createTables(db, provider);
  await upsertMeta(db, provider);
  return { rebuilt: false };
}

async function createTables(
  db: Client,
  provider: EmbeddingProvider,
): Promise<void> {
  await db.execute(
    `CREATE TABLE IF NOT EXISTS sections (
      id TEXT PRIMARY KEY,
      file TEXT NOT NULL,
      heading TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      embedding F32_BLOB(${provider.dimensions}),
      updated_at INTEGER NOT NULL
    )`,
  );

  await db.execute(
    `CREATE INDEX IF NOT EXISTS sections_vec_idx
     ON sections (libsql_vector_idx(embedding))`,
  );

  await db.execute(
    `CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
  );
}

async function upsertMeta(
  db: Client,
  provider: EmbeddingProvider,
): Promise<void> {
  await db.execute({
    sql: `INSERT OR REPLACE INTO meta (key, value) VALUES ('embedding_dimensions', ?)`,
    args: [String(provider.dimensions)],
  });
  await db.execute({
    sql: `INSERT OR REPLACE INTO meta (key, value) VALUES ('embedding_model', ?)`,
    args: [provider.model],
  });
}

export async function closeDb(db: Client): Promise<void> {
  db.close();
}
