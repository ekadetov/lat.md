# Research: Multi-Provider Embedding Support

Goal: add support for Ollama and other embedding providers (e.g., Google Gemini via Vertex AI)
without tying the system to any single vendor.

---

## Architecture Overview

The current embedding system has four moving parts:

```
config.ts (getLlmKey)
    ↓
provider.ts (detectProvider → EmbeddingProvider)
    ↓
embeddings.ts (embed: POST /v1/embeddings)
    ↓
db.ts (store F32_BLOB(1536) vectors in libsql)
```

All AI calls are plain `fetch()` — no SDK, no framework. This is intentional;
the dependency tree is kept minimal.

---

## Current Provider Abstraction

### `EmbeddingProvider` type (`src/search/provider.ts`)

```typescript
export type EmbeddingProvider = {
  name: string;
  apiBase: string;
  model: string;
  dimensions: number;
  headers: (key: string) => Record<string, string>;
};
```

Two concrete providers exist:

| Name   | apiBase                         | model                        | dimensions |
|--------|---------------------------------|------------------------------|------------|
| openai | https://api.openai.com/v1       | text-embedding-3-small        | 1536       |
| vercel | https://ai-gateway.vercel.sh/v1 | openai/text-embedding-3-small | 1536       |

### `detectProvider(key: string): EmbeddingProvider`

Provider selection is based entirely on the key prefix:

| Key prefix              | Provider |
|-------------------------|----------|
| `sk-ant-`               | ❌ throws — Anthropic has no embeddings |
| `vck_`                  | vercel   |
| `sk-`                   | openai   |
| `REPLAY_LAT_LLM_KEY::<url>` | test replay (in-process HTTP server) |
| anything else           | ❌ throws — unrecognized prefix |

**Problem**: a key prefix can only identify a key type, not a provider. There is no way
today to say "use Ollama, which needs no API key" or "use Gemini with key AIza...".

---

## Key Resolution (`src/config.ts`)

`getLlmKey(): string | undefined` has a 4-level priority chain:

1. `process.env.LAT_LLM_KEY` — direct value
2. `process.env.LAT_LLM_KEY_FILE` — path to file, trims contents
3. `process.env.LAT_LLM_KEY_HELPER` — shell command, trims stdout (10s timeout)
4. `llm_key` in `~/.config/lat/config.json`

`LatConfig` currently has only one field: `{ llm_key?: string }`.
There is no concept of provider name, model, API base URL, or embedding dimensions in config.

---

## Embedding HTTP Call (`src/search/embeddings.ts`)

```
POST ${provider.apiBase}/embeddings
Authorization: ${provider.headers(key)}
{ "model": provider.model, "input": ["text1", "text2", ...] }
```

Response expected:
```json
{ "data": [{ "embedding": [...], "index": 0 }, ...] }
```

Batching: max 2048 texts per request (hardcoded `MAX_BATCH = 2048`).

This is the **OpenAI embedding API format**. The function assumes all providers use it.

---

## Database Dimension Coupling (`src/search/db.ts`)

The schema hard-codes dimensions at creation time:

```sql
embedding F32_BLOB(1536)   -- dimensions = provider.dimensions
```

The `ensureSchema(db, dimensions)` function creates the table only if it doesn't exist.
There is **no migration logic** — if dimensions change (e.g., switching from OpenAI 1536-dim
to an Ollama 768-dim model), the existing DB must be dropped and rebuilt manually.
`lat search --reindex` does NOT handle dimension changes (it re-embeds using the existing schema).

---

## Provider-Specific API Compatibility Analysis

### Ollama

- OpenAI-compatible endpoint: `/v1/embeddings` (since v0.1.24)
  - Request: `{ model, input: string[] }` — same as OpenAI ✅
  - Response: `{ data: [{ embedding, index }] }` — same as OpenAI ✅
- No API key required (or any string works as a key, e.g., `"ollama"`)
- Default base URL: `http://localhost:11434/v1`
- Popular embedding models and their dimensions:
  - `nomic-embed-text`: 768
  - `mxbai-embed-large`: 1024
  - `all-minilm`: 384
  - `bge-m3`: 1024
- **Conclusion**: plug-and-play via the `/v1/embeddings` endpoint — zero changes to `embeddings.ts`
  needed if we allow the user to configure `apiBase` and `model` explicitly.

### Google Gemini via Vertex AI

- **Does NOT use OpenAI-compatible format** — different request/response shape:
  - Request: `POST /v1/projects/{proj}/locations/{region}/publishers/google/models/{model}:predict`
    with body `{ instances: [{ content: "text" }] }`
  - Response: `{ predictions: [{ embeddings: { values: [...] } }] }`
- Auth: OAuth2 token or service account (not a simple Bearer key)
- Model examples:
  - `text-embedding-004`: 768 dimensions (configurable 1–768)
  - `text-multilingual-embedding-002`: 768 dimensions
- **Conclusion**: requires a response-format adapter — cannot reuse the current `embed()` function
  without an abstraction layer.

### Google Gemini via AI Studio (REST)

- Has an OpenAI-compatible mode via `https://generativelanguage.googleapis.com/v1beta/openai/`
- Key format: `AIza...` (Google AI Studio API key)
- Model: `models/text-embedding-004`
- **Conclusion**: may work as OpenAI-compatible if the base URL is configurable.

### Other OpenAI-compatible providers (simpler path)

- **Together AI**: key prefix `tok_`, base `https://api.together.xyz/v1`
- **Mistral**: key prefix `sk-`, would collide with OpenAI detection
- **Cohere**: `/v1/embed` — different path and response format (requires adapter)
- **Hugging Face Inference**: OpenAI-compatible endpoints available for many models

---

## Proposed Extension Model

The cleanest path that avoids lock-in to any single provider while keeping the system simple:

### Option A: URL-encoded key (minimal config changes)

Add a `lat_` prefix convention encoding base URL + model:

```
LAT_LLM_KEY=lat_http://localhost:11434/v1?model=nomic-embed-text&key=ollama
```

**Pro**: no new config fields, backward compatible, single env var.
**Con**: awkward UX, hard to document, no dimension hint.

### Option B: Extend `config.json` + `detectProvider` override (recommended)

Add optional fields to `LatConfig`:

```typescript
export type LatConfig = {
  llm_key?: string;
  embedding?: {
    provider?: string;          // "ollama" | "openai" | "vercel" | "gemini-vertex" | ...
    api_base?: string;          // override apiBase (e.g., "http://localhost:11434/v1")
    model?: string;             // override model name
    dimensions?: number;        // override dimensions (needed for dimension-change migrations)
    format?: "openai" | "vertex"; // request/response format
  };
};
```

Also support the same fields as environment variables for CI use:

```
LAT_EMBEDDING_PROVIDER=ollama
LAT_EMBEDDING_API_BASE=http://localhost:11434/v1
LAT_EMBEDDING_MODEL=nomic-embed-text
LAT_EMBEDDING_DIMENSIONS=768
```

The `detectProvider()` function would be refactored into two steps:
1. `resolveProviderConfig()` — reads config + env vars, returns an `EmbeddingProvider`
2. Key prefix detection falls back only when no explicit provider/base is configured

### Option C: Named preset registry

Add a `providers` map with built-in presets for known providers, user selects by name:

```json
{ "embedding": { "preset": "ollama-nomic" } }
```

Each preset has hardcoded defaults that can be overridden.
**Pro**: discoverable, easy to document, good UX.
**Con**: adds maintenance burden for preset list.

---

## Files That Must Change

| File | Change |
|------|--------|
| `src/search/provider.ts` | Add new provider constants; refactor `detectProvider` to support explicit config |
| `src/config.ts` | Extend `LatConfig` with `embedding` block; add env var resolution |
| `src/search/embeddings.ts` | Abstract request/response format to support non-OpenAI providers (Vertex AI) |
| `src/search/db.ts` | Add dimension-change detection and automatic DB rebuild |
| `src/cli/init.ts` | Update setup wizard to ask about provider / show Ollama as an option |
| `src/cli/search.ts` | Pass resolved provider config (not just key) through to `withDb()` |
| `lat.md/*.md` | Update architecture docs |
| `tests/` | Update replay infrastructure for non-OpenAI providers if needed |

---

## Non-Obvious Behaviors and Edge Cases

1. **Dimension mismatch on provider switch**: If a user indexes with OpenAI (1536 dims) then
   switches to Ollama nomic-embed-text (768 dims), the DB schema is incompatible and queries
   will silently fail or return garbage. The system must detect this and either refuse or
   auto-rebuild.
NOTE: Yes, make sure it is robust, rebuild or whatever is the best approach.

2. **Ollama requires no key**: `headers()` must not send `Authorization: Bearer undefined`.
   The provider must be able to return empty headers.

3. **Ollama batch size**: Ollama's `/v1/embeddings` endpoint may have lower batch limits than
   OpenAI. Testing needed; `MAX_BATCH = 2048` may need to become a per-provider setting.

4. **Vertex AI auth complexity**: OAuth2 tokens expire; service account keys are large JSON blobs.
   The current single-string `llm_key` approach doesn't fit. Vertex may need its own key
   resolution path (e.g., `GOOGLE_APPLICATION_CREDENTIALS` env var).
NOTE: We can do something similar: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/embeddings/get-text-embeddings
Show we commands to try in my terminal to check if it will work for my corporate subscription. Some details: export CLOUD_ML_REGION=global
export ANTHROPIC_VERTEX_PROJECT_ID='engineering-ai-coding-61bf'


5. **The replay test system assumes 1536 dimensions**: `tests/cases/rag/replay-data/manifest.json`
   hardcodes `"dimensions": 1536`. Tests would break if the default provider changes.
   A dimension-agnostic replay manifest would be needed.

6. **`lat init` validation**: The setup wizard explicitly lists valid key prefixes and rejects
   others. It must be updated to handle Ollama (no key) and Gemini (AIza... prefix).

7. **Model name in stored schema vs config**: The DB does not store which model was used to
   create the embeddings. There is no warning if the model changes mid-index (hashes would
   match but vectors would be from different embedding spaces). The `content_hash` column
   should ideally include a model identifier to detect this.

---

## Integration Points for `lat.md` Documentation

The following `lat.md` sections would need updates:

- `lat.md/cli.md` — documents the current `detectProvider` logic and key format; needs new
  provider options documented
- `lat.md/search.md` (if it exists) — embedding pipeline description
- Any section mentioning `LAT_LLM_KEY` prefix conventions

Run `lat refs "provider"` and `lat search "embedding provider"` to find all cross-references
before starting implementation.
