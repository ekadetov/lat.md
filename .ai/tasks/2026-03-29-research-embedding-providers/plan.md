# Plan: Multi-Provider Embedding Support

## Problem statement

`lat search` is hardcoded to OpenAI-style API keys (`sk-...`, `vck_...`). There is no way to
point it at Ollama (local, no key), Google Gemini via Vertex AI, or any other provider.
Every extension point — base URL, model, dimensions, request format — is baked into a 52-line
`provider.ts` and detected purely from the key prefix.

**Goal**: let users configure any OpenAI-compatible embedding provider (Ollama, Together AI,
HuggingFace TGI, etc.) via base URL + model, and additionally support Vertex AI which uses a
different request/response shape. Backward-compatible: existing `sk-...`/`vck_...` key users
need zero config changes.

---

## Test commands: check Vertex AI access before implementing

Run these in your terminal to confirm your corporate Vertex AI subscription has embedding access.
This is useful to do _now_, before the implementation, so we know whether Vertex AI is feasible.

```bash
# Authenticate (one-time; credentials cached in ~/.config/gcloud/)
gcloud auth application-default login

TOKEN=$(gcloud auth application-default print-access-token)
PROJECT=engineering-ai-coding-61bf

# Option 1: global endpoint (matches your CLOUD_ML_REGION=global)
curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  "https://aiplatform.googleapis.com/v1/projects/$PROJECT/locations/global/publishers/google/models/text-embedding-004:predict" \
  -d '{"instances": [{"content": "hello world"}]}' | head -c 300

# Option 2: us-central1 (try if global returns 404/403)
curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  "https://us-central1-aiplatform.googleapis.com/v1/projects/$PROJECT/locations/us-central1/publishers/google/models/text-embedding-004:predict" \
  -d '{"instances": [{"content": "hello world"}]}' | head -c 300
```

Expected success response shape:
```json
{
  "predictions": [{
    "embeddings": {
      "values": [0.023, ...],
      "statistics": { "truncated": false, "token_count": 2 }
    }
  }]
}
```

Note the different format vs OpenAI — `predictions[].embeddings.values[]` instead of
`data[].embedding[]`. This is why Vertex AI needs a separate adapter.

For production use, the Vertex token is short-lived (~1 hour). The existing `LAT_LLM_KEY_HELPER`
mechanism handles this automatically — users set:
```bash
export LAT_LLM_KEY_HELPER="gcloud auth print-access-token"
```
and lat re-invokes the helper on every search.

---

## Approach

### Configuration layer

Add an `embedding` block to `~/.config/lat/config.json`:

```json
{
  "llm_key": "sk-...",
  "embedding": {
    "provider": "ollama",
    "api_base": "http://localhost:11434/v1",
    "model": "nomic-embed-text",
    "dimensions": 768
  }
}
```

Also read from env vars (env vars override config):

| Env var                  | Config field           |
|--------------------------|------------------------|
| `LAT_EMBEDDING_PROVIDER` | `embedding.provider`   |
| `LAT_EMBEDDING_API_BASE` | `embedding.api_base`   |
| `LAT_EMBEDDING_MODEL`    | `embedding.model`      |
| `LAT_EMBEDDING_DIMENSIONS`| `embedding.dimensions`|

### Provider resolution flow (replaces bare key-prefix detection)

```
getEmbeddingConfig()         ← reads config + env vars
resolveProvider(config, key) ← builds EmbeddingProvider
```

Priority:
1. If `config.provider === 'vertex'` → Vertex AI provider (different request format)
2. If `config.provider === 'ollama'` → Ollama preset with OpenAI-compatible format
3. If `config.api_base` is set → generic OpenAI-compatible provider at that URL
4. Fallback → `detectProvider(key)` (existing prefix logic, backward compatible)

### Dimension mismatch: auto-rebuild

The `meta` table (already in schema) stores `embedding_model` and `embedding_dimensions`.
On `ensureSchema`, if the stored dimensions differ from the current provider's dimensions,
drop and recreate all tables automatically and return `{ rebuilt: true }`. This is the
correct approach — there's no way to mix vectors of different dimensions in the same index.
A warning is printed: `"Index rebuilt: model changed (1536 → 768 dimensions)."`.

### Vertex AI adapter

Vertex AI uses a different request/response format. The `EmbeddingProvider` type gets an
optional `embed` function override. When set, `embeddings.ts` delegates to it instead of
the default OpenAI path. Vertex batches are smaller (max 250 instances per request).

---

## Files changed

### 1. `src/config.ts`

Add `EmbeddingConfig` type and `getEmbeddingConfig()` function.

```typescript
// src/config.ts — additions

export type EmbeddingConfig = {
  provider?: string;     // 'openai' | 'vercel' | 'ollama' | 'vertex' | any
  api_base?: string;     // full base URL override
  model?: string;        // model name override
  dimensions?: number;   // embedding dimensions override
};

export type LatConfig = {
  llm_key?: string;
  embedding?: EmbeddingConfig;
};

/**
 * Returns the embedding config from (in priority order):
 *   LAT_EMBEDDING_* env vars → embedding block in config.json
 * Returns {} if nothing is configured.
 */
export function getEmbeddingConfig(): EmbeddingConfig {
  const config = readConfig();
  const base = config.embedding ?? {};

  const provider = process.env.LAT_EMBEDDING_PROVIDER ?? base.provider;
  const api_base = process.env.LAT_EMBEDDING_API_BASE ?? base.api_base;
  const model = process.env.LAT_EMBEDDING_MODEL ?? base.model;
  const dimensionsRaw = process.env.LAT_EMBEDDING_DIMENSIONS;
  const dimensions = dimensionsRaw
    ? parseInt(dimensionsRaw, 10)
    : base.dimensions;

  return { provider, api_base, model, dimensions };
}
```

### 2. `src/search/provider.ts`

Extend `EmbeddingProvider` type, add factory functions, add `resolveProvider`.

```typescript
// src/search/provider.ts

export type EmbeddingProvider = {
  name: string;
  apiBase: string;
  model: string;
  dimensions: number;
  headers: (key: string) => Record<string, string>;
  /** Optional: custom embed fn for non-OpenAI request/response shapes */
  embed?: (
    apiBase: string,
    model: string,
    headers: Record<string, string>,
    texts: string[],
  ) => Promise<number[][]>;
  /** Max texts per batch (default 2048) */
  maxBatch?: number;
};

// --- Existing providers (unchanged) ---
const openai: EmbeddingProvider = { ... };
const vercel: EmbeddingProvider = { ... };

// --- New: Ollama preset ---
export function makeOllamaProvider(
  apiBase: string,
  model: string,
  dimensions: number,
): EmbeddingProvider {
  return {
    name: 'ollama',
    apiBase,
    model,
    dimensions,
    // Ollama requires no auth. Never send Authorization header.
    headers: () => ({ 'Content-Type': 'application/json' }),
    maxBatch: 512,
  };
}

// --- New: Vertex AI preset ---
async function vertexEmbed(
  apiBase: string,
  model: string,
  headers: Record<string, string>,
  texts: string[],
): Promise<number[][]> {
  // Vertex AI endpoint: apiBase already includes the full path up to /models
  // Appends /:predict to the model name
  const url = `${apiBase}/${model}:predict`;
  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      instances: texts.map((content) => ({ content })),
    }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Vertex AI error (${resp.status}): ${body.slice(0, 200)}`);
  }
  const json = (await resp.json()) as {
    predictions: { embeddings: { values: number[] } }[];
  };
  return json.predictions.map((p) => p.embeddings.values);
}

export function makeVertexProvider(
  apiBase: string,  // e.g. "https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/publishers/google/models"
  model: string,    // e.g. "text-embedding-004"
  dimensions: number,
): EmbeddingProvider {
  return {
    name: 'vertex',
    apiBase,
    model,
    dimensions,
    headers: (key) => ({
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    }),
    embed: vertexEmbed,
    maxBatch: 250,
  };
}

// --- New: resolve provider from config ---
import type { EmbeddingConfig } from '../config.js';

export function resolveProvider(
  embedding: EmbeddingConfig,
  key: string,
): EmbeddingProvider {
  const { provider, api_base, model, dimensions } = embedding;

  if (provider === 'ollama') {
    return makeOllamaProvider(
      api_base ?? 'http://localhost:11434/v1',
      model ?? 'nomic-embed-text',
      dimensions ?? 768,
    );
  }

  if (provider === 'vertex') {
    if (!api_base) {
      throw new Error(
        'LAT_EMBEDDING_API_BASE (or embedding.api_base) is required for Vertex AI. ' +
        'Example: https://us-central1-aiplatform.googleapis.com/v1/projects/MY_PROJECT/locations/us-central1/publishers/google/models',
      );
    }
    return makeVertexProvider(api_base, model ?? 'text-embedding-004', dimensions ?? 768);
  }

  if (api_base) {
    // Generic OpenAI-compatible provider at a custom URL
    return {
      name: provider ?? 'custom',
      apiBase: api_base,
      model: model ?? 'text-embedding-3-small',
      dimensions: dimensions ?? 1536,
      headers: key
        ? (k) => ({ Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' })
        : () => ({ 'Content-Type': 'application/json' }),
      ...(dimensions ? {} : {}),
    };
  }

  // Fallback: key prefix detection (existing behavior, backward compatible)
  return detectProvider(key);
}

// --- Existing detectProvider (unchanged, used as fallback) ---
export function detectProvider(key: string): EmbeddingProvider {
  if (key.startsWith('REPLAY_LAT_LLM_KEY::')) { ... }
  if (key.startsWith('sk-ant-')) { throw ... }
  if (key.startsWith('vck_')) return vercel;
  if (key.startsWith('sk-')) return openai;
  throw new Error(
    'Unrecognized LAT_LLM_KEY prefix. Supported: OpenAI (sk-...), Vercel AI Gateway (vck_...). ' +
    'For Ollama or other providers, set LAT_EMBEDDING_PROVIDER and LAT_EMBEDDING_API_BASE.',
  );
}
```

### 3. `src/search/embeddings.ts`

Use `provider.maxBatch`, delegate to `provider.embed` when set, handle empty key.

```typescript
// src/search/embeddings.ts

const DEFAULT_MAX_BATCH = 2048;

export async function embed(
  texts: string[],
  provider: EmbeddingProvider,
  key: string,
): Promise<number[][]> {
  const maxBatch = provider.maxBatch ?? DEFAULT_MAX_BATCH;
  const results: number[][] = [];

  for (let i = 0; i < texts.length; i += maxBatch) {
    const batch = texts.slice(i, i + maxBatch);
    const headers = provider.headers(key);

    if (provider.embed) {
      // Custom request format (e.g. Vertex AI)
      const vecs = await provider.embed(provider.apiBase, provider.model, headers, batch);
      for (const v of vecs) results.push(v);
    } else {
      // Default: OpenAI-compatible /embeddings endpoint
      const resp = await fetch(`${provider.apiBase}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: provider.model, input: batch }),
      });
      if (!resp.ok) {
        const body = await resp.text();
        throw new Error(`Embedding API error (${resp.status}): ${body.slice(0, 200)}`);
      }
      const json = (await resp.json()) as {
        data: { embedding: number[]; index: number }[];
      };
      for (const item of json.data.sort((a, b) => a.index - b.index)) {
        results.push(item.embedding);
      }
    }
  }

  return results;
}
```

### 4. `src/search/db.ts`

Add dimension-change detection and auto-rebuild. Change `ensureSchema` signature.

```typescript
// src/search/db.ts

import type { EmbeddingProvider } from './provider.js';

export type SchemaResult = { rebuilt: boolean };

export async function ensureSchema(
  db: Client,
  provider: EmbeddingProvider,
): Promise<SchemaResult> {
  // Check if the sections table already exists
  const existing = await db.execute(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='sections'`,
  );
  const tableExists = existing.rows.length > 0;

  if (tableExists) {
    // Check stored dimensions — meta table may not exist in old DBs
    let storedDimensions: number | null = null;
    try {
      const row = await db.execute(
        `SELECT value FROM meta WHERE key = 'embedding_dimensions'`,
      );
      if (row.rows[0]) storedDimensions = parseInt(row.rows[0].value as string, 10);
    } catch {
      // meta table doesn't exist yet (old schema) — treat as unknown
    }

    if (storedDimensions !== null && storedDimensions !== provider.dimensions) {
      // Dimension mismatch — drop everything and rebuild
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

async function createTables(db: Client, provider: EmbeddingProvider): Promise<void> {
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

async function upsertMeta(db: Client, provider: EmbeddingProvider): Promise<void> {
  await db.execute({
    sql: `INSERT OR REPLACE INTO meta (key, value) VALUES ('embedding_dimensions', ?)`,
    args: [String(provider.dimensions)],
  });
  await db.execute({
    sql: `INSERT OR REPLACE INTO meta (key, value) VALUES ('embedding_model', ?)`,
    args: [provider.model],
  });
}
```

**Note**: the existing `ensureSchema(db, dimensions: number)` call signature changes to
`ensureSchema(db, provider: EmbeddingProvider)`. Only called from `src/cli/search.ts` — one callsite to update.

### 5. `src/cli/search.ts`

- Import `getEmbeddingConfig` from `config.js`
- Call `resolveProvider` instead of `detectProvider`
- Pass full provider to `ensureSchema` instead of `provider.dimensions`
- Show "rebuilding" message when `rebuilt === true`
- Key is now optional (Ollama may have no key); pass empty string when undefined

```typescript
// src/cli/search.ts — withDb changes

import { getEmbeddingConfig } from '../config.js';
import { resolveProvider } from '../search/provider.js';

async function withDb<T>(
  latDir: string,
  key: string,
  progress: IndexProgress | undefined,
  fn: (...) => Promise<T>,
): Promise<T> {
  const embeddingConfig = getEmbeddingConfig();
  const provider = resolveProvider(embeddingConfig, key);
  const db = openDb(latDir);

  try {
    const { rebuilt } = await ensureSchema(db, provider);
    if (rebuilt) {
      process.stderr.write(
        `Index rebuilt: provider dimensions changed to ${provider.dimensions}.\n`,
      );
    }

    const countResult = await db.execute('SELECT COUNT(*) as n FROM sections');
    const isEmpty = (countResult.rows[0].n as number) === 0;

    progress?.beforeIndex?.(isEmpty || rebuilt);
    const stats = await indexSections(latDir, db, provider, key);
    progress?.afterIndex?.(stats, isEmpty || rebuilt);

    return await fn(db, provider);
  } finally {
    await closeDb(db);
  }
}
```

Also update `searchCommand`: when `!key` (no key configured), only error out if the
resolved provider actually needs a key. Ollama doesn't need one. Logic:

```typescript
// If no key AND the resolved provider requires auth, then error
const embeddingConfig = getEmbeddingConfig();
const needsKey = embeddingConfig.provider !== 'ollama' && !embeddingConfig.api_base?.startsWith('http://localhost');

if (!key && needsKey) {
  return { output: 'No API key configured...', isError: true };
}

// Pass empty string for keyless providers
const effectiveKey = key ?? '';
```

Actually, to keep it clean: `resolveProvider` should be callable even with an empty key.
The `detectProvider` fallback is the only path that actually requires a key for routing.
So change `getLlmKey()` result handling: only error out if key is undefined AND no
embedding config is present.

### 6. `src/cli/init.ts` — `setupLlmKey()`

Update user-facing text to mention Ollama and the new env vars. No key validation changes
(it already says "Saving anyway" for unknown prefixes — leave that behavior).

```typescript
// Around line 1065 — update the description text:
console.log(
  '  lat.md includes semantic search (' + chalk.cyan('lat search') + ') that lets agents find',
);
console.log(
  '  relevant documentation by meaning, not just keywords. Supported providers:',
);
console.log(
  '    • OpenAI (' + chalk.dim('sk-...') + ') or Vercel AI Gateway (' + chalk.dim('vck_...') + ')',
);
console.log(
  '    • Ollama (no key — set ' + chalk.cyan('LAT_EMBEDDING_PROVIDER=ollama') + ' in your shell)',
);
console.log(
  '    • Any OpenAI-compatible API (set ' + chalk.cyan('LAT_EMBEDDING_API_BASE') + ')',
);
console.log(
  '    • Vertex AI / Gemini (set ' + chalk.cyan('LAT_EMBEDDING_PROVIDER=vertex') + ')',
);
```

Around line 1098 — update the "Supported:" hint in the prompt:
```typescript
console.log(
  '  For Ollama or other providers, set LAT_EMBEDDING_PROVIDER and skip this step.',
);
console.log(
  '  Supported keys: OpenAI (' + chalk.dim('sk-...') + ') or Vercel AI Gateway (' + chalk.dim('vck_...') + ')',
);
```

### 7. Tests: `tests/search.test.ts`

Add test cases for the new provider resolution:

```typescript
// @lat: [[search#Provider Detection]]
describe('resolveProvider', () => {
  it('resolves ollama preset with defaults', () => {
    const p = resolveProvider({ provider: 'ollama' }, '');
    expect(p.name).toBe('ollama');
    expect(p.apiBase).toBe('http://localhost:11434/v1');
    expect(p.dimensions).toBe(768);
    expect(p.headers('')).not.toHaveProperty('Authorization');
  });

  it('resolves ollama with custom base URL and model', () => {
    const p = resolveProvider({ provider: 'ollama', api_base: 'http://gpu:11434/v1', model: 'bge-m3', dimensions: 1024 }, '');
    expect(p.apiBase).toBe('http://gpu:11434/v1');
    expect(p.model).toBe('bge-m3');
    expect(p.dimensions).toBe(1024);
  });

  it('resolves vertex preset', () => {
    const p = resolveProvider({
      provider: 'vertex',
      api_base: 'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models',
    }, 'token123');
    expect(p.name).toBe('vertex');
    expect(p.embed).toBeDefined();
    expect(p.headers('token123').Authorization).toBe('Bearer token123');
  });

  it('resolves vertex requires api_base', () => {
    expect(() => resolveProvider({ provider: 'vertex' }, 'tok')).toThrow(/api_base/);
  });

  it('resolves custom openai-compatible via api_base', () => {
    const p = resolveProvider({ api_base: 'https://api.together.xyz/v1', model: 'togethercomputer/m2-bert-80M-2k-retrieval', dimensions: 768 }, 'tok_abc');
    expect(p.name).toBe('custom');
    expect(p.embed).toBeUndefined();
  });

  it('falls back to key prefix when no embedding config', () => {
    const p = resolveProvider({}, 'sk-abc123');
    expect(p.name).toBe('openai');
  });
});
```

The existing RAG replay tests are unaffected — they use `REPLAY_LAT_LLM_KEY::` prefix which
goes through `detectProvider` (the fallback path) and the replay provider is untouched.

### 8. `lat.md/tests/search.md`

Add a `Provider Resolution` section describing the new test cases.

### 9. `lat.md/cli.md`

Add a `## search` subsection (or find the existing one) documenting `LAT_EMBEDDING_*` env vars.

---

## What will NOT change

- The replay test infrastructure (`tests/rag-replay-server.ts`, `tests/cases/rag/`) — unchanged
- The OpenAI-compatible request path in `embeddings.ts` — kept as-is, only wrapped
- The `LAT_LLM_KEY` / `LAT_LLM_KEY_FILE` / `LAT_LLM_KEY_HELPER` resolution — unchanged
- `detectProvider` function — kept for backward compat (used as fallback in `resolveProvider`)
- The libsql vector DB engine — unchanged
- MCP server and all non-search CLI commands — unchanged

---

## Risks and trade-offs

| Risk | Mitigation |
|------|-----------|
| `ensureSchema` signature change | Only one callsite in `search.ts` — low risk |
| Vertex AI token expires mid-session | `LAT_LLM_KEY_HELPER` re-runs the command on every lat invocation — fine |
| Ollama batch size is provider-dependent | `maxBatch: 512` is conservative; can be overridden to `maxBatch: 1` if needed |
| Rebuild on every dimension mismatch | Only happens on provider switch, not on normal indexing |
| `resolveProvider` called before key is available | Ollama path doesn't use the key at all; safe |
| Vertex batching (max 250) | `makeVertexProvider` sets `maxBatch: 250`; `embed()` already loops in batches |

---

## Implementation order

1. `src/config.ts` — add `EmbeddingConfig`, `getEmbeddingConfig()`
2. `src/search/provider.ts` — add new fields, factory functions, `resolveProvider`
3. `src/search/embeddings.ts` — use `maxBatch`, delegate to `provider.embed`
4. `src/search/db.ts` — add `ensureSchema` dimension-change detection + auto-rebuild
5. `src/cli/search.ts` — wire up `resolveProvider`, handle keyless providers, pass `provider` (not `provider.dimensions`) to `ensureSchema`
6. `src/cli/init.ts` — update `setupLlmKey()` user-facing text
7. `tests/search.test.ts` — add `resolveProvider` unit tests
8. `lat.md/` — update docs

---

## Todo

### Phase 1 — Config layer (`src/config.ts`)

- [x] Add `EmbeddingConfig` type with fields: `provider`, `api_base`, `model`, `dimensions`
- [x] Extend `LatConfig` with optional `embedding?: EmbeddingConfig` field
- [x] Implement `getEmbeddingConfig()`: read `embedding` block from config file, then overlay `LAT_EMBEDDING_PROVIDER`, `LAT_EMBEDDING_API_BASE`, `LAT_EMBEDDING_MODEL`, `LAT_EMBEDDING_DIMENSIONS` env vars (env wins)
- [x] Parse `LAT_EMBEDDING_DIMENSIONS` as integer with `parseInt(..., 10)`
- [x] Export `getEmbeddingConfig` from `config.ts`

### Phase 2 — Provider abstraction (`src/search/provider.ts`)

- [x] Add `embed?: (apiBase, model, headers, texts) => Promise<number[][]>` optional field to `EmbeddingProvider` type
- [x] Add `maxBatch?: number` optional field to `EmbeddingProvider` type
- [x] Import `EmbeddingConfig` type from `../config.js`
- [x] Implement `makeOllamaProvider(apiBase, model, dimensions)`: name=`'ollama'`, no-auth headers (no `Authorization`), `maxBatch: 512`
- [x] Implement private `vertexEmbed(apiBase, model, headers, texts)`: POST `${apiBase}/${model}:predict` with `{ instances: [{ content }] }`, parse `predictions[].embeddings.values`
- [x] Implement `makeVertexProvider(apiBase, model, dimensions)`: name=`'vertex'`, bearer auth headers, `embed: vertexEmbed`, `maxBatch: 250`
- [x] Implement `resolveProvider(embedding, key)`: dispatch on `provider === 'ollama'`, `provider === 'vertex'`, `api_base` set (custom OpenAI-compatible), fallback to `detectProvider(key)`
- [x] In `resolveProvider`: Ollama defaults — `api_base ?? 'http://localhost:11434/v1'`, `model ?? 'nomic-embed-text'`, `dimensions ?? 768`
- [x] In `resolveProvider`: Vertex — throw helpful error if `api_base` is missing
- [x] In `resolveProvider`: Vertex defaults — `model ?? 'text-embedding-004'`, `dimensions ?? 768`
- [x] In `resolveProvider`: generic `api_base` path — use keyless headers when `key` is empty string
- [x] Update `detectProvider` error message to mention `LAT_EMBEDDING_PROVIDER` / `LAT_EMBEDDING_API_BASE` for non-keyed providers
- [x] Export `makeOllamaProvider`, `makeVertexProvider`, `resolveProvider`

### Phase 3 — Embedding call (`src/search/embeddings.ts`)

- [x] Replace hardcoded `MAX_BATCH = 2048` with `const DEFAULT_MAX_BATCH = 2048`
- [x] Use `provider.maxBatch ?? DEFAULT_MAX_BATCH` for the loop stride
- [x] Add branch: if `provider.embed` is set, call it with `(provider.apiBase, provider.model, headers, batch)` and push results
- [x] Keep existing OpenAI fetch path as the `else` branch (no changes to that path)

### Phase 4 — DB schema migration (`src/search/db.ts`)

- [x] Add `import type { EmbeddingProvider } from './provider.js'`
- [x] Add `SchemaResult = { rebuilt: boolean }` export type
- [x] Change `ensureSchema(db, dimensions: number)` signature to `ensureSchema(db, provider: EmbeddingProvider): Promise<SchemaResult>`
- [x] Extract table/index/meta creation into private `createTables(db, provider)` helper
- [x] Implement `upsertMeta(db, provider)`: INSERT OR REPLACE `embedding_dimensions` and `embedding_model` into `meta`
- [x] In `ensureSchema`: check if `sections` table exists via `sqlite_master` query
- [x] In `ensureSchema`: if table exists, try to read `embedding_dimensions` from `meta` (catch if `meta` missing — old schema)
- [x] In `ensureSchema`: if stored dimensions ≠ current provider dimensions → drop index, drop sections, drop meta, call `createTables`, return `{ rebuilt: true }`
- [x] In `ensureSchema`: if no mismatch → call `createTables` (IF NOT EXISTS — safe) then `upsertMeta`, return `{ rebuilt: false }`

### Phase 5 — Search orchestration (`src/cli/search.ts`)

- [x] Import `getEmbeddingConfig` from `'../config.js'`
- [x] Import `resolveProvider` from `'../search/provider.js'`
- [x] In `withDb`: call `getEmbeddingConfig()`, then `resolveProvider(embeddingConfig, key)` to get provider (replaces `detectProvider(key)`)
- [x] In `withDb`: pass full `provider` to `ensureSchema(db, provider)` instead of `provider.dimensions`
- [x] In `withDb`: if `rebuilt === true`, write a stderr message: `Index rebuilt: provider dimensions changed to ${provider.dimensions}.\n`
- [x] In `withDb`: treat `rebuilt` as `isEmpty` for `beforeIndex`/`afterIndex` progress callbacks (show "Building index..." on rebuild)
- [x] In `searchCommand`: change key-absent logic — only error if key is `undefined` AND no explicit embedding config is set (i.e., `resolveProvider` would fall through to `detectProvider` which needs a key)
- [x] In `searchCommand`: compute `effectiveKey = key ?? ''` and pass it through (so Ollama/keyless paths get empty string, not `undefined`)
- [x] Update `withDb` signature: `key` becomes `string` (not `string | undefined`) — callers pass `effectiveKey`

### Phase 6 — Init wizard (`src/cli/init.ts`)

- [x] In `setupLlmKey()`: replace the single-line "Supported: OpenAI / Vercel" description with a multi-line provider menu listing OpenAI, Vercel, Ollama, generic OpenAI-compatible, and Vertex AI
- [x] Add a hint line: "For Ollama or other providers, set `LAT_EMBEDDING_PROVIDER` and skip this step."
- [x] Keep the key-saving path unchanged (it already warns on unknown prefix and saves anyway)

### Phase 7 — Tests (`tests/search.test.ts`)

- [x] Import `resolveProvider` from `'../src/search/provider.js'`
- [x] Add `describe('resolveProvider', ...)` block under the `// @lat: [[search#Provider Detection]]` comment
- [x] Test: Ollama defaults (name, apiBase, dimensions, no Authorization header)
- [x] Test: Ollama with custom apiBase, model, dimensions
- [x] Test: Vertex returns provider with `embed` defined and correct auth header
- [x] Test: Vertex throws when `api_base` is missing
- [x] Test: generic `api_base` returns `custom` provider with no `embed` field
- [x] Test: empty config falls back to key prefix (`sk-` → openai)
- [x] Verify existing `detectProvider` tests still pass unchanged

### Phase 8 — lat.md documentation

- [x] In `lat.md/tests/search.md`: add `Provider Resolution` section with 6 subsections for the new `resolveProvider` test cases
- [x] In `lat.md/cli.md`: update `Provider Detection` subsection with resolveProvider priority order and LAT_EMBEDDING_* env var table; update Configuration File section with `embedding` block docs
- [x] Run `lat check` and fix any broken wiki links or code refs

### Phase 9 — Verification

- [x] Run `pnpm tsc --noEmit` (or `pnpm build`) — zero type errors
- [x] Run `pnpm test` — all existing tests pass, new `resolveProvider` tests pass
- [x] Run `lat check` — all wiki links and code refs valid
