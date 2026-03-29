import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, ensureSchema, closeDb } from '../src/search/db.js';
import type { EmbeddingProvider } from '../src/search/provider.js';

const fakeProvider = (dimensions: number): EmbeddingProvider => ({
  name: 'test',
  apiBase: 'http://test',
  model: 'test-model',
  dimensions,
  headers: () => ({}),
});

let tmp: string;
let latDir: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'lat-db-'));
  latDir = join(tmp, 'lat.md');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('openDb', () => {
  it('creates the .cache directory under latDir', () => {
    const db = openDb(latDir);
    expect(existsSync(join(latDir, '.cache'))).toBe(true);
    db.close();
  });

  it('returns a client object with an execute method', () => {
    const db = openDb(latDir);
    expect(typeof db.execute).toBe('function');
    db.close();
  });
});

describe('ensureSchema', () => {
  it('creates the sections table with all required columns', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, fakeProvider(1536));

    const result = await db.execute(`SELECT name FROM pragma_table_info('sections')`);
    const cols = result.rows.map((r) => r.name as string);
    expect(cols).toContain('id');
    expect(cols).toContain('file');
    expect(cols).toContain('heading');
    expect(cols).toContain('content');
    expect(cols).toContain('content_hash');
    expect(cols).toContain('embedding');
    expect(cols).toContain('updated_at');

    await closeDb(db);
  });

  it('creates the meta table', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, fakeProvider(1536));

    const result = await db.execute(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='meta'`,
    );
    expect(result.rows).toHaveLength(1);

    await closeDb(db);
  });

  it('creates the sections_vec_idx index', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, fakeProvider(1536));

    const result = await db.execute(
      `SELECT name FROM sqlite_master WHERE type='index' AND name='sections_vec_idx'`,
    );
    expect(result.rows).toHaveLength(1);

    await closeDb(db);
  });

  it('is idempotent — calling twice does not throw', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, fakeProvider(1536));
    await expect(ensureSchema(db, fakeProvider(1536))).resolves.toBeDefined();
    await closeDb(db);
  });

  it('bakes the dimensions value into the F32_BLOB column DDL', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, fakeProvider(768));

    const result = await db.execute(
      `SELECT sql FROM sqlite_master WHERE type='table' AND name='sections'`,
    );
    const ddl = result.rows[0].sql as string;
    expect(ddl).toContain('F32_BLOB(768)');

    await closeDb(db);
  });

  it('returns { rebuilt: false } on first creation', async () => {
    const db = openDb(latDir);
    const result = await ensureSchema(db, fakeProvider(1536));
    expect(result.rebuilt).toBe(false);
    await closeDb(db);
  });

  it('returns { rebuilt: true } when dimensions change', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, fakeProvider(1536));
    const result = await ensureSchema(db, fakeProvider(768));
    expect(result.rebuilt).toBe(true);
    await closeDb(db);
  });
});

describe('closeDb', () => {
  it('resolves without error', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, fakeProvider(1536));
    await expect(closeDb(db)).resolves.toBeUndefined();
  });
});
