# Semantic Search Quickstart

`lat search` uses vector embeddings to find documentation by meaning, not just keywords. This guide explains how to configure it for every supported provider.

---

## How it works

1. On first run, `lat search` reads all sections from `lat.md/`, embeds them using your chosen provider, and stores the vectors in `lat.md/.cache/vectors.db` (SQLite).
2. On subsequent runs, only new or changed sections are re-embedded (content-hash tracking). A full re-index only happens when you delete the cache or when the embedding dimensions change (e.g. switching providers).
3. Your query is embedded with the same provider, then a KNN vector search (`vector_top_k`) finds the closest sections.

No third-party vector database or framework is needed — the index lives in a single local file.

---

## Configuration

Two mechanisms exist, and **env vars always win** over the config file.

### Config file

`~/.config/lat/config.json` (XDG-compliant; on Windows: `%APPDATA%\lat\config.json`):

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

All fields in `embedding` are optional — omit what you don't need.

### Environment variables

| Variable | Config equivalent | Description |
|---|---|---|
| `LAT_LLM_KEY` | `llm_key` | API key (direct value) |
| `LAT_LLM_KEY_FILE` | — | Path to a file containing the key |
| `LAT_LLM_KEY_HELPER` | — | Shell command that prints the key (re-run on every search — ideal for short-lived tokens) |
| `LAT_EMBEDDING_PROVIDER` | `embedding.provider` | `ollama`, `vertex`, or any label |
| `LAT_EMBEDDING_API_BASE` | `embedding.api_base` | Base URL of the embedding API |
| `LAT_EMBEDDING_MODEL` | `embedding.model` | Model name |
| `LAT_EMBEDDING_DIMENSIONS` | `embedding.dimensions` | Vector dimensions (integer) |

### Provider resolution order

`resolveProvider` picks a provider in this priority:

1. `provider=ollama` → Ollama preset (no auth, localhost default)
2. `provider=vertex` → Vertex AI / Gemini (requires `api_base`)
3. `api_base` set (any provider) → generic OpenAI-compatible endpoint
4. Key prefix fallback — `sk-...` → OpenAI, `vck_...` → Vercel AI Gateway

---

## Dimension mismatch auto-rebuild

When you switch providers and the new embedding size differs from what is stored in the cache, `lat search` automatically drops and rebuilds the index. You will see:

```
Index rebuilt: provider dimensions changed to 768.
Building index... done (21 added, 0 updated, 0 removed)
```

You can also wipe the cache manually: `rm lat.md/.cache/vectors.db`

---

## Provider guides

### OpenAI (default)

**No config needed if you already set `LAT_LLM_KEY`.** The key prefix `sk-...` is detected automatically.

```bash
export LAT_LLM_KEY=sk-...
lat search "how does indexing work?"
```

Defaults used:
- Model: `text-embedding-3-small`
- Dimensions: `1536`
- Batch size: `2048` texts per request

To use a different model (e.g. `text-embedding-3-large`, 3072 dims):

```bash
export LAT_LLM_KEY=sk-...
export LAT_EMBEDDING_API_BASE=https://api.openai.com/v1
export LAT_EMBEDDING_MODEL=text-embedding-3-large
export LAT_EMBEDDING_DIMENSIONS=3072
lat search "your query"
```

---

### Vercel AI Gateway

Works the same as OpenAI — key prefix `vck_...` is detected automatically.

```bash
export LAT_LLM_KEY=vck_...
lat search "your query"
```

Defaults used:
- Model: `openai/text-embedding-3-small`
- Dimensions: `1536`

---

### Ollama (local, no API key)

[Ollama](https://ollama.com) runs models locally. No key needed.

**1. Install Ollama and pull a model**

```bash
# Install: https://ollama.com/download
ollama pull nomic-embed-text   # 274 MB, 768 dims — good general-purpose model
# alternatives:
# ollama pull mxbai-embed-large   # 670 MB, 1024 dims — higher quality
# ollama pull all-minilm           # 46 MB, 384 dims  — very fast, lower quality
```

**2. Confirm Ollama is running**

```bash
curl http://localhost:11434/api/embeddings \
  -d '{"model":"nomic-embed-text","prompt":"hello"}'
# should return {"embedding":[0.023,...]}
```

**3. Configure lat**

```bash
export LAT_EMBEDDING_PROVIDER=ollama
# Optional overrides (these are the defaults):
# export LAT_EMBEDDING_API_BASE=http://localhost:11434/v1
# export LAT_EMBEDDING_MODEL=nomic-embed-text
# export LAT_EMBEDDING_DIMENSIONS=768
```

Or in `~/.config/lat/config.json`:

```json
{
  "embedding": {
    "provider": "ollama",
    "model": "nomic-embed-text",
    "dimensions": 768
  }
}
```

**4. Run**

```bash
lat search --reindex          # build index
lat search "your query"
```

**Ollama on a remote machine**

```bash
export LAT_EMBEDDING_PROVIDER=ollama
export LAT_EMBEDDING_API_BASE=http://gpu-server:11434/v1
export LAT_EMBEDDING_MODEL=nomic-embed-text
export LAT_EMBEDDING_DIMENSIONS=768
```

**Model dimensions reference**

| Model | Dimensions | Size |
|---|---|---|
| `nomic-embed-text` | 768 | 274 MB |
| `mxbai-embed-large` | 1024 | 670 MB |
| `all-minilm` | 384 | 46 MB |
| `bge-large-en-v1.5` | 1024 | 670 MB |

Always set `LAT_EMBEDDING_DIMENSIONS` to match the model you pulled.

---

### Vertex AI / Google Gemini

Google's `text-embedding-004` model via Vertex AI. Tokens are short-lived (~1 hour) so use `LAT_LLM_KEY_HELPER` to refresh them automatically.

**1. Authenticate**

```bash
gcloud auth application-default login
gcloud config set project YOUR_PROJECT_ID
# Enable the API if not already:
gcloud services enable aiplatform.googleapis.com
```

**2. Find your endpoint**

Try the global endpoint first:

```bash
TOKEN=$(gcloud auth application-default print-access-token)
PROJECT=YOUR_PROJECT_ID

curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  "https://aiplatform.googleapis.com/v1/projects/$PROJECT/locations/global/publishers/google/models/text-embedding-004:predict" \
  -d '{"instances":[{"content":"hello"}]}' | head -c 200
```

If you get a 404 or 403, try a regional endpoint:

```bash
curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  "https://us-central1-aiplatform.googleapis.com/v1/projects/$PROJECT/locations/us-central1/publishers/google/models/text-embedding-004:predict" \
  -d '{"instances":[{"content":"hello"}]}' | head -c 200
```

Expected response:
```json
{"predictions":[{"embeddings":{"values":[0.023,...],"statistics":{"truncated":false}}}]}
```

Note which URL worked — everything up to and including `.../models` is your `api_base`.

**3. Configure lat**

```bash
# Token refreshed automatically on every search:
export LAT_LLM_KEY_HELPER="gcloud auth application-default print-access-token"

export LAT_EMBEDDING_PROVIDER=vertex
export LAT_EMBEDDING_MODEL=text-embedding-004
export LAT_EMBEDDING_DIMENSIONS=768

# Use whichever endpoint worked in step 2:
export LAT_EMBEDDING_API_BASE="https://aiplatform.googleapis.com/v1/projects/YOUR_PROJECT_ID/locations/global/publishers/google/models"
# or regional:
# export LAT_EMBEDDING_API_BASE="https://us-central1-aiplatform.googleapis.com/v1/projects/YOUR_PROJECT_ID/locations/us-central1/publishers/google/models"
```

Or in `~/.config/lat/config.json` (still need `LAT_LLM_KEY_HELPER` in your shell for token refresh):

```json
{
  "embedding": {
    "provider": "vertex",
    "api_base": "https://aiplatform.googleapis.com/v1/projects/YOUR_PROJECT_ID/locations/global/publishers/google/models",
    "model": "text-embedding-004",
    "dimensions": 768
  }
}
```

**4. Run**

```bash
lat search --reindex
lat search "your query"
```

**Why `LAT_LLM_KEY_HELPER` and not `LAT_LLM_KEY`?**

Vertex AI access tokens expire in ~1 hour. `LAT_LLM_KEY_HELPER` runs the command fresh on every search invocation, so the token is always current. If you set `LAT_LLM_KEY` to a static token it will start failing after an hour.

---

### Custom OpenAI-compatible endpoint

Any API that speaks the OpenAI `/v1/embeddings` request/response format works — Together AI, HuggingFace TGI, Fireworks, a self-hosted `text-embeddings-inference` server, etc.

```bash
export LAT_EMBEDDING_API_BASE=https://api.together.xyz/v1
export LAT_EMBEDDING_MODEL=togethercomputer/m2-bert-80M-2k-retrieval
export LAT_EMBEDDING_DIMENSIONS=768
export LAT_LLM_KEY=your-together-api-key
```

No `LAT_EMBEDDING_PROVIDER` needed — setting `LAT_EMBEDDING_API_BASE` is enough to route to the custom path.

For a keyless local server (e.g. `text-embeddings-inference` on localhost):

```bash
export LAT_EMBEDDING_API_BASE=http://localhost:8080/v1
export LAT_EMBEDDING_MODEL=BAAI/bge-large-en-v1.5
export LAT_EMBEDDING_DIMENSIONS=1024
# No LAT_LLM_KEY needed
```

---

## Switching providers

When you change providers — especially if the dimension count changes — the old index is incompatible. `lat` detects this automatically and rebuilds, but you can also wipe it manually:

```bash
rm lat.md/.cache/vectors.db
lat search --reindex
```

If you switch between two providers that happen to use the same dimensions (e.g. OpenAI 1536 and Vercel 1536), the old vectors remain in the DB. They were computed by a different model so search quality will be poor until you force a reindex:

```bash
lat search --reindex
```

---

## Troubleshooting

**`No API key configured`**
You are using OpenAI or Vercel (key-prefix detection) without a key. Set `LAT_LLM_KEY` or switch to Ollama.

**`Unrecognized LAT_LLM_KEY prefix`**
Your key doesn't start with `sk-` or `vck_`. Either set `LAT_EMBEDDING_PROVIDER` / `LAT_EMBEDDING_API_BASE` explicitly, or check that you have the right key.

**`Anthropic doesn't offer an embedding model`**
You set `LAT_LLM_KEY` to a Claude API key (`sk-ant-...`). Embeddings need a different key from a supported provider.

**`LAT_LLM_KEY_HELPER command returned an empty string`**
Your helper command produced no output. Test it manually: `gcloud auth application-default print-access-token`. If it prints a token, check that your shell exports the variable before running `lat`.

**`Vertex AI error (401)`**
Token expired. If you used `LAT_LLM_KEY` (static), switch to `LAT_LLM_KEY_HELPER="gcloud auth application-default print-access-token"`.

**`Vertex AI error (404)`**
Wrong endpoint. Run the curl test in step 2 of the Vertex section to find the correct URL (global vs regional).

**`Vertex AI error (403)`**
Project lacks the Vertex AI API or your account lacks the `aiplatform.user` role. Run `gcloud services enable aiplatform.googleapis.com`.

**`LAT_EMBEDDING_API_BASE is required for Vertex AI`**
You set `LAT_EMBEDDING_PROVIDER=vertex` but forgot the URL. See the Vertex section above.

**Search returns irrelevant results after switching providers**
Old vectors from the previous model are still in the DB. Force a rebuild: `rm lat.md/.cache/vectors.db && lat search --reindex`.

**Ollama returns wrong results**
Confirm `LAT_EMBEDDING_DIMENSIONS` matches the model. Run `ollama show nomic-embed-text` and check the embedding size field.
