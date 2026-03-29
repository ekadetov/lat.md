# Plan: Pre-Refactoring Test Coverage

## Problem statement

The embedding provider refactoring (`plan.md`) touches six source files. Several of those files have
**zero unit tests** — they are only covered indirectly via the RAG replay integration suite (which
spins up a local HTTP server and requires cached fixture data). Before changing any signatures or
logic, we need targeted unit tests that will immediately catch regressions.

### Coverage gaps (files changed by the refactoring)

| File | What changes | Unit tests today |
|------|-------------|-----------------|
| `src/config.ts` | Adds `EmbeddingConfig`, `getEmbeddingConfig()` | **None** |
| `src/search/provider.ts` | Extends type, adds factory fns, `resolveProvider` | 4 tests for `detectProvider` only |
| `src/search/embeddings.ts` | Batching uses `provider.maxBatch`, delegates to `provider.embed` | **None** |
| `src/search/db.ts` | `ensureSchema` signature changes | **None** |
| `src/cli/search.ts` | `withDb` + `searchCommand` rewired | 0 unit tests (RAG replay only) |
| `src/cli/init.ts` | `setupLlmKey` text updated | **None** |

---

## Goal

Achieve near-100% unit-test coverage on the code **before** any refactoring changes land.
The tests must pass today (on current code). After refactoring, these same tests should still
pass (with minor updates to imports where needed). The RAG replay integration tests are left
unchanged.

---

## Approach

Four new test files + additions to the existing `tests/search.test.ts`:

```
tests/
  config.test.ts          # getLlmKey() — all 4 resolution paths
  embeddings.test.ts      # embed() — batching, sorting, error handling, fetch mock
  db.test.ts              # openDb, ensureSchema, closeDb — schema creation, idempotency
  cli-search.test.ts      # cliProgress — beforeIndex/afterIndex output logic
tests/search.test.ts      # additions: replay provider properties, detectProvider edge cases
```

`setupLlmKey` in `init.ts` is private (not exported). Testing it directly requires either
exporting it or invoking the full `lat init` CLI. Given it only changes text output, it is
**deferred** — the plan notes the gap but does not block on it.

---

## Test file 1: `tests/config.test.ts`

```typescript
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Env var setup/teardown helpers
const saved: Record<string, string | undefined> = {};
const VAR_NAMES = ['LAT_LLM_KEY', 'LAT_LLM_KEY_FILE', 'LAT_LLM_KEY_HELPER'];

beforeEach(() => {
  for (const v of VAR_NAMES) {
    saved[v] = process.env[v];
    delete process.env[v];
  }
});
afterEach(() => {
  for (const v of VAR_NAMES) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});
```

### `getLlmKey` tests

```typescript
import { getLlmKey } from '../src/config.js';

describe('getLlmKey', () => {
  it('returns LAT_LLM_KEY when set', async () => {
    process.env.LAT_LLM_KEY = 'sk-test-direct';
    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-test-direct');
  });

  it('reads key from LAT_LLM_KEY_FILE', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-config-'));
    const keyFile = join(tmp, 'key.txt');
    writeFileSync(keyFile, '  sk-from-file  \n');
    process.env.LAT_LLM_KEY_FILE = keyFile;

    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-from-file');

    rmSync(tmp, { recursive: true, force: true });
  });

  it('throws when LAT_LLM_KEY_FILE points to empty file', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-config-'));
    const keyFile = join(tmp, 'key.txt');
    writeFileSync(keyFile, '   ');
    process.env.LAT_LLM_KEY_FILE = keyFile;

    const { getLlmKey } = await import('../src/config.js');
    expect(() => getLlmKey()).toThrow(/empty/);

    rmSync(tmp, { recursive: true, force: true });
  });

  it('runs LAT_LLM_KEY_HELPER and returns trimmed output', async () => {
    process.env.LAT_LLM_KEY_HELPER = 'echo sk-from-helper';
    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-from-helper');
  });

  it('throws when LAT_LLM_KEY_HELPER returns empty string', async () => {
    // `echo -n ""` or `printf ""` outputs nothing
    process.env.LAT_LLM_KEY_HELPER = 'printf ""';
    const { getLlmKey } = await import('../src/config.js');
    expect(() => getLlmKey()).toThrow(/empty/);
  });

  it('returns undefined when no env vars and no config', async () => {
    // Redirect XDG config dir to an empty temp dir so readConfig returns {}
    const tmp = mkdtempSync(join(tmpdir(), 'lat-xdg-'));
    process.env.XDG_CONFIG_HOME = tmp;
    // Re-import to pick up new env
    vi.resetModules();
    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBeUndefined();
    delete process.env.XDG_CONFIG_HOME;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns key from config.json when no env vars', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-xdg-'));
    const latDir = join(tmp, 'lat');
    mkdirSync(latDir, { recursive: true });
    writeFileSync(join(latDir, 'config.json'), JSON.stringify({ llm_key: 'sk-from-config' }));
    process.env.XDG_CONFIG_HOME = tmp;
    vi.resetModules();
    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-from-config');
    delete process.env.XDG_CONFIG_HOME;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('env var takes priority over config file', async () => {
    process.env.LAT_LLM_KEY = 'sk-env-wins';
    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-env-wins');
  });
});
```

**Note on `vi.resetModules()`**: `getLlmKey` calls `readConfig()` which calls `getConfigDir()` which
calls `xdg()` at call time. Since `XDG_CONFIG_HOME` is read lazily (not cached at module load), we
may or may not need `vi.resetModules()`. Verify during implementation — if `xdg()` is called at
module-load time, we need `vi.resetModules()` before each re-import.

---

## Test file 2: `tests/embeddings.test.ts`

Uses `vi.stubGlobal('fetch', ...)` to mock the HTTP call without starting a real server.

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { embed } from '../src/search/embeddings.js';
import type { EmbeddingProvider } from '../src/search/provider.js';

const fakeProvider: EmbeddingProvider = {
  name: 'test',
  apiBase: 'http://test-api',
  model: 'test-model',
  dimensions: 3,
  headers: (key) => ({
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  }),
};

function makeResponse(data: { embedding: number[]; index: number }[]) {
  return Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ data }),
    text: () => Promise.resolve(''),
  } as Response);
}

beforeEach(() => {
  vi.unstubAllGlobals();
});
```

### `embed` tests

```typescript
describe('embed', () => {
  it('sends correct request and returns embedding vectors', async () => {
    const mockFetch = vi.fn().mockReturnValue(
      makeResponse([{ embedding: [0.1, 0.2, 0.3], index: 0 }]),
    );
    vi.stubGlobal('fetch', mockFetch);

    const result = await embed(['hello world'], fakeProvider, 'sk-test');

    expect(result).toEqual([[0.1, 0.2, 0.3]]);
    expect(mockFetch).toHaveBeenCalledOnce();

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('http://test-api/embeddings');
    expect(opts.method).toBe('POST');
    expect(JSON.parse(opts.body)).toMatchObject({
      model: 'test-model',
      input: ['hello world'],
    });
    expect(opts.headers.Authorization).toBe('Bearer sk-test');
  });

  it('sorts results by index when response is out of order', async () => {
    const mockFetch = vi.fn().mockReturnValue(
      makeResponse([
        { embedding: [0.9, 0.9, 0.9], index: 1 },
        { embedding: [0.1, 0.1, 0.1], index: 0 },
      ]),
    );
    vi.stubGlobal('fetch', mockFetch);

    const result = await embed(['first', 'second'], fakeProvider, 'sk-test');

    expect(result[0]).toEqual([0.1, 0.1, 0.1]); // index 0 first
    expect(result[1]).toEqual([0.9, 0.9, 0.9]); // index 1 second
  });

  it('throws on non-OK response with status in message', async () => {
    const mockFetch = vi.fn().mockReturnValue(
      Promise.resolve({
        ok: false,
        status: 429,
        text: () => Promise.resolve('Rate limit exceeded'),
      } as Response),
    );
    vi.stubGlobal('fetch', mockFetch);

    await expect(embed(['hello'], fakeProvider, 'sk-test')).rejects.toThrow(
      /429/,
    );
    await expect(embed(['hello'], fakeProvider, 'sk-test')).rejects.toThrow(
      /Rate limit exceeded/,
    );
  });

  it('splits into multiple batches when texts exceed MAX_BATCH', async () => {
    // MAX_BATCH = 2048 — use a small override via a custom provider for testing
    // Since MAX_BATCH is hardcoded, test with exactly 2049 texts to confirm 2 batches
    const texts = Array.from({ length: 2049 }, (_, i) => `text-${i}`);
    let callCount = 0;

    const mockFetch = vi.fn().mockImplementation((_url, opts) => {
      const body = JSON.parse(opts.body);
      const batchSize = body.input.length;
      const data = body.input.map((_: string, i: number) => ({
        embedding: [callCount, i, 0],
        index: i,
      }));
      callCount++;
      return makeResponse(data);
    });
    vi.stubGlobal('fetch', mockFetch);

    const result = await embed(texts, fakeProvider, 'sk-test');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(2049);
    // First batch: 2048 items
    expect(mockFetch.mock.calls[0]).toBeDefined();
    const firstBatchBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(firstBatchBody.input).toHaveLength(2048);
    // Second batch: 1 item
    const secondBatchBody = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(secondBatchBody.input).toHaveLength(1);
  });

  it('returns empty array for empty input', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const result = await embed([], fakeProvider, 'sk-test');

    expect(result).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
```

---

## Test file 3: `tests/db.test.ts`

Tests use the real `@libsql/client` against a temp SQLite file. No mocking needed — libsql is
fast enough for unit tests.

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, ensureSchema, closeDb } from '../src/search/db.js';

let tmp: string;
let latDir: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'lat-db-'));
  latDir = join(tmp, 'lat.md');
});

afterEach(async () => {
  rmSync(tmp, { recursive: true, force: true });
});
```

### `openDb` / `ensureSchema` / `closeDb` tests

```typescript
describe('openDb', () => {
  it('creates .cache directory and returns a client', () => {
    const db = openDb(latDir);
    expect(db).toBeDefined();
    // .cache directory should now exist
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(latDir, '.cache'))).toBe(true);
    await closeDb(db);
  });
});

describe('ensureSchema', () => {
  it('creates sections table with correct columns', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, 1536);

    const result = await db.execute(
      `SELECT name FROM pragma_table_info('sections')`,
    );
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

  it('creates meta table', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, 1536);

    const result = await db.execute(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='meta'`,
    );
    expect(result.rows).toHaveLength(1);

    await closeDb(db);
  });

  it('creates vector index', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, 1536);

    const result = await db.execute(
      `SELECT name FROM sqlite_master WHERE type='index' AND name='sections_vec_idx'`,
    );
    expect(result.rows).toHaveLength(1);

    await closeDb(db);
  });

  it('is idempotent — calling twice does not error', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, 1536);
    await expect(ensureSchema(db, 1536)).resolves.toBeUndefined();
    await closeDb(db);
  });

  it('bakes dimensions into F32_BLOB column type', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, 768);

    const result = await db.execute(
      `SELECT sql FROM sqlite_master WHERE type='table' AND name='sections'`,
    );
    const ddl = result.rows[0].sql as string;
    expect(ddl).toContain('F32_BLOB(768)');

    await closeDb(db);
  });
});

describe('closeDb', () => {
  it('closes the database without error', async () => {
    const db = openDb(latDir);
    await ensureSchema(db, 1536);
    await expect(closeDb(db)).resolves.toBeUndefined();
  });
});
```

---

## Test file 4: `tests/cli-search.test.ts`

Tests for `cliProgress` — the only pure-logic export in `cli/search.ts` that can be tested
without a real DB. The `searchCommand` "no key" error path can also be tested with env var
manipulation.

```typescript
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cliProgress, searchCommand } from '../src/cli/search.js';
import type { Styler } from '../src/context.js';

// No-op styler that passes strings through (no chalk colors)
const plain: Styler = {
  dim: (s) => s,
  red: (s) => s,
  green: (s) => s,
  cyan: (s) => s,
  bold: (s) => s,
  yellow: (s) => s,
};
```

### `cliProgress` tests

```typescript
describe('cliProgress', () => {
  let stderrWrites: string[];

  beforeEach(() => {
    stderrWrites = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((msg) => {
      stderrWrites.push(String(msg));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('beforeIndex writes "Building index" when isEmpty=true and reindex=false', () => {
    const progress = cliProgress(false, plain);
    progress.beforeIndex?.(true);
    expect(stderrWrites.join('')).toContain('Building index');
  });

  it('beforeIndex writes "Re-indexing" when reindex=true', () => {
    const progress = cliProgress(true, plain);
    progress.beforeIndex?.(false);
    expect(stderrWrites.join('')).toContain('Re-indexing');
  });

  it('beforeIndex is silent when isEmpty=false and reindex=false', () => {
    const progress = cliProgress(false, plain);
    progress.beforeIndex?.(false);
    expect(stderrWrites).toHaveLength(0);
  });

  it('afterIndex writes stats when isEmpty=true', () => {
    const progress = cliProgress(false, plain);
    progress.afterIndex?.({ added: 3, updated: 1, removed: 0, unchanged: 0 }, true);
    const out = stderrWrites.join('');
    expect(out).toContain('3 added');
    expect(out).toContain('1 updated');
  });

  it('afterIndex writes update line when not empty but changes present', () => {
    const progress = cliProgress(false, plain);
    progress.afterIndex?.({ added: 2, updated: 0, removed: 1, unchanged: 10 }, false);
    const out = stderrWrites.join('');
    expect(out).toContain('2 added');
    expect(out).toContain('1 removed');
  });

  it('afterIndex is silent when no changes and not isEmpty/reindex', () => {
    const progress = cliProgress(false, plain);
    progress.afterIndex?.({ added: 0, updated: 0, removed: 0, unchanged: 5 }, false);
    expect(stderrWrites).toHaveLength(0);
  });
});
```

### `searchCommand` — key-error paths

```typescript
describe('searchCommand — key resolution errors', () => {
  const saved: Record<string, string | undefined> = {};
  const ENV_VARS = ['LAT_LLM_KEY', 'LAT_LLM_KEY_FILE', 'LAT_LLM_KEY_HELPER'];

  beforeEach(() => {
    for (const v of ENV_VARS) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
    vi.resetModules();
  });

  afterEach(() => {
    for (const v of ENV_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });

  it('returns error when no key is configured', async () => {
    // Point XDG to empty temp dir so no config.json key either
    const tmp = mkdtempSync(join(tmpdir(), 'lat-xdg-'));
    process.env.XDG_CONFIG_HOME = tmp;
    vi.resetModules();

    const { searchCommand } = await import('../src/cli/search.js');
    const ctx = {
      latDir: '/nonexistent',
      styler: plain,
      mode: 'cli' as const,
    };
    const result = await searchCommand(ctx, 'some query', { limit: 5 });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/No API key/i);

    delete process.env.XDG_CONFIG_HOME;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns error when LAT_LLM_KEY_HELPER throws', async () => {
    process.env.LAT_LLM_KEY_HELPER = 'exit 1';
    const { searchCommand } = await import('../src/cli/search.js');
    const ctx = {
      latDir: '/nonexistent',
      styler: plain,
      mode: 'cli' as const,
    };
    const result = await searchCommand(ctx, 'query', { limit: 5 });
    expect(result.isError).toBe(true);
  });
});
```

**Note on `CmdContext`**: Check the actual shape of `CmdContext` in `src/context.ts` before
writing the tests — `styler` may be a function rather than a `Styler` object. Adjust the
mock accordingly.

---

## Additions to `tests/search.test.ts`

Add to the existing `detectProvider` describe block:

```typescript
// @lat: [[search#Provider Detection]]
describe('detectProvider', () => {
  // … existing 4 tests unchanged …

  it('replay key creates provider pointing to replay URL', () => {
    const p = detectProvider('REPLAY_LAT_LLM_KEY::http://localhost:9999');
    expect(p.name).toBe('replay');
    expect(p.apiBase).toBe('http://localhost:9999');
    expect(p.model).toBe('replay');
    expect(p.dimensions).toBe(1536);
    // No Authorization header for replay provider
    expect(p.headers('')).not.toHaveProperty('Authorization');
  });

  it('openai provider has correct apiBase and model', () => {
    const p = detectProvider('sk-abc123');
    expect(p.apiBase).toBe('https://api.openai.com/v1');
    expect(p.model).toBe('text-embedding-3-small');
    expect(p.dimensions).toBe(1536);
    expect(p.headers('sk-abc123')).toMatchObject({
      Authorization: 'Bearer sk-abc123',
      'Content-Type': 'application/json',
    });
  });

  it('vercel provider has correct apiBase and model', () => {
    const p = detectProvider('vck_abc123');
    expect(p.apiBase).toBe('https://ai-gateway.vercel.sh/v1');
    expect(p.model).toBe('openai/text-embedding-3-small');
    expect(p.dimensions).toBe(1536);
    expect(p.headers('vck_abc123')).toMatchObject({
      Authorization: 'Bearer vck_abc123',
    });
  });
});
```

---

## `setupLlmKey` in `init.ts` (deferred)

`setupLlmKey` is a private `async function` — not exported. Testing it directly requires either:
1. **Export it** (add `export` keyword) — minimal change, clean solution
2. **Test via `lat init` CLI spawn** — expensive, brittle for a text-output test

**Recommendation**: export `setupLlmKey` for testability (it's an internal helper, not public
API, so the export is just for tests). If the team prefers not to pollute the public surface,
skip it — the function only changes output text in the refactoring, so regression risk is low.

If exported, test cases would cover:
- Key already configured → prints green "found" line and returns
- `rl=null`, no key → prints yellow warning and returns
- User presses Enter (empty input) → prints "Skipped" and returns
- User provides `sk-ant-...` → prints Anthropic error and returns
- User provides unrecognized prefix → warns and saves anyway
- User provides `sk-...` → saves to config, prints confirmation
- User provides `vck_...` → saves to config, prints confirmation

---

## lat.md documentation updates

After writing the tests, update `lat.md/tests/search.md`:

1. Rename `## Provider Detection` intro to cover both `detectProvider` and (future) `resolveProvider`
2. Add subsections for the new `detectProvider` test cases:
   - `### Replay provider properties` — verifies replay URL, no-auth headers
   - `### OpenAI provider properties` — verifies apiBase, model, dimensions, auth header
   - `### Vercel provider properties` — verifies apiBase, model, auth header

These sections need `// @lat:` comments in the test code (since `require-code-mention: true`).

---

## Implementation order

1. `tests/search.test.ts` — add 3 new `detectProvider` tests (simplest, zero setup)
2. `tests/embeddings.test.ts` — new file, pure fetch mocking
3. `tests/db.test.ts` — new file, real SQLite via tmpdir
4. `tests/config.test.ts` — new file, env var manipulation + XDG override
5. `tests/cli-search.test.ts` — new file, stderr spy + env var manipulation
6. `lat.md/tests/search.md` — add subsections for new `detectProvider` tests
7. `lat check` — verify all wiki links and `@lat:` refs pass
8. `pnpm test` — all tests pass (existing + new)

---

## Todo

### Phase 1 — Extend existing `tests/search.test.ts`

- [x] Add test: `detectProvider` replay key creates provider with correct name, apiBase, model, dimensions, no-auth headers
- [x] Add test: `detectProvider` OpenAI provider has correct apiBase, model, dimensions, auth header
- [x] Add test: `detectProvider` Vercel provider has correct apiBase, model, auth header
- [x] Add `// @lat:` comments for new test cases (requires adding subsections to `lat.md/tests/search.md` first)

### Phase 2 — `tests/embeddings.test.ts` (new file)

- [x] Set up `fakeProvider` fixture and `makeResponse` helper
- [x] Test: single text returns correct embedding vector
- [x] Test: request URL is `${apiBase}/embeddings`
- [x] Test: request body contains `model` and `input`
- [x] Test: response sorted by index (out-of-order response)
- [x] Test: throws on non-OK response with status code in message
- [x] Test: error message includes response body excerpt
- [x] Test: 2049 texts → 2 fetch calls (first batch 2048, second batch 1)
- [x] Test: empty input → zero fetch calls, empty array returned
- [x] Test: Authorization header passed from `provider.headers(key)`

### Phase 3 — `tests/db.test.ts` (new file)

- [x] Set up tmpdir `beforeEach` / `afterEach` cleanup
- [x] Test: `openDb` creates `.cache` subdirectory
- [x] Test: `openDb` returns a client object
- [x] Test: `ensureSchema(db, provider)` creates sections table with all 7 columns
- [x] Test: `ensureSchema` creates meta table
- [x] Test: `ensureSchema` creates `sections_vec_idx` index
- [x] Test: `ensureSchema` is idempotent (second call does not throw)
- [x] Test: F32_BLOB dimensions baked into DDL (query `sqlite_master`)
- [x] Test: `closeDb` resolves without error

### Phase 4 — `tests/config.test.ts` (new file)

- [x] Set up env var save/restore in `beforeEach`/`afterEach`
- [x] Test: `LAT_LLM_KEY` env var returned directly
- [x] Test: `LAT_LLM_KEY_FILE` reads file and trims whitespace
- [x] Test: `LAT_LLM_KEY_FILE` empty file throws with message containing "empty"
- [x] Test: `LAT_LLM_KEY_HELPER` runs command and returns trimmed output
- [x] Test: `LAT_LLM_KEY_HELPER` empty output throws
- [x] Test: config file fallback (create real config.json in XDG temp dir)
- [x] Test: returns `undefined` when nothing configured
- [x] Test: env var takes priority over config file (set both)

### Phase 5 — `tests/cli-search.test.ts` (new file)

- [x] Read `src/context.ts` to understand actual `CmdContext` / `Styler` shapes
- [x] Create `plain` styler mock (identity functions)
- [x] Test: `cliProgress.beforeIndex` writes "Building index" when `isEmpty=true`
- [x] Test: `cliProgress.beforeIndex` writes "Re-indexing" when `reindex=true`
- [x] Test: `cliProgress.beforeIndex` is silent when `isEmpty=false` and `reindex=false`
- [x] Test: `cliProgress.afterIndex` writes stats including "added"/"updated"/"removed" when `isEmpty=true`
- [x] Test: `cliProgress.afterIndex` writes "Index updated" when not empty but changes > 0
- [x] Test: `cliProgress.afterIndex` is silent when no changes and `isEmpty=false`
- [x] Test: `searchCommand` returns `isError=true` when no key configured
- [x] Test: `searchCommand` error output contains "No API key"
- [x] Test: `searchCommand` returns `isError=true` when helper command fails

### Phase 6 — `lat.md/tests/search.md` documentation

- [x] Add `### Replay provider properties` subsection under `## Provider Detection`
- [x] Add `### OpenAI provider properties` subsection
- [x] Add `### Vercel provider properties` subsection
- [x] Add `// @lat:` comments in the test code for each new subsection

### Phase 7 — Verification

- [x] `pnpm test` — all existing tests pass
- [x] New test files run without errors
- [x] `lat check` — all wiki links and code refs valid
- [x] `pnpm typecheck` — zero type errors
