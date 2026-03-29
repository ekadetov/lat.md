import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  detectProvider,
  resolveProvider,
  type EmbeddingProvider,
} from '../src/search/provider.js';
import { embed } from '../src/search/embeddings.js';
import { openDb, ensureSchema, closeDb } from '../src/search/db.js';
import { indexSections } from '../src/search/index.js';
import { searchSections } from '../src/search/search.js';
import { startReplayServer, hasReplayData } from './rag-replay-server.js';
import type { Client } from '@libsql/client';
import type { Server } from 'node:http';

// --- Unit tests (always run) ---

// @lat: [[search#Provider Detection]]
describe('detectProvider', () => {
  it('detects OpenAI key', () => {
    const p = detectProvider('sk-abc123');
    expect(p.name).toBe('openai');
  });

  it('detects Vercel key', () => {
    const p = detectProvider('vck_abc123');
    expect(p.name).toBe('vercel');
  });

  it('rejects Anthropic key with helpful message', () => {
    expect(() => detectProvider('sk-ant-abc123')).toThrow(/Anthropic/);
  });

  it('rejects unknown key', () => {
    expect(() => detectProvider('xyz_abc123')).toThrow(/Unrecognized/);
  });

  // @lat: [[search#Provider Detection#Replay provider properties]]
  it('replay key creates provider with correct name and apiBase, no auth header', () => {
    const p = detectProvider('REPLAY_LAT_LLM_KEY::http://localhost:9999');
    expect(p.name).toBe('replay');
    expect(p.apiBase).toBe('http://localhost:9999');
    expect(p.model).toBe('replay');
    expect(p.dimensions).toBe(1536);
    expect(p.headers('')).not.toHaveProperty('Authorization');
  });

  // @lat: [[search#Provider Detection#OpenAI provider properties]]
  it('openai provider has correct apiBase, model, dimensions and auth header', () => {
    const p = detectProvider('sk-abc123');
    expect(p.apiBase).toBe('https://api.openai.com/v1');
    expect(p.model).toBe('text-embedding-3-small');
    expect(p.dimensions).toBe(1536);
    expect(p.headers('sk-abc123')).toMatchObject({
      Authorization: 'Bearer sk-abc123',
      'Content-Type': 'application/json',
    });
  });

  // @lat: [[search#Provider Detection#Vercel provider properties]]
  it('vercel provider has correct apiBase, model and auth header', () => {
    const p = detectProvider('vck_abc123');
    expect(p.apiBase).toBe('https://ai-gateway.vercel.sh/v1');
    expect(p.model).toBe('openai/text-embedding-3-small');
    expect(p.dimensions).toBe(1536);
    expect(p.headers('vck_abc123')).toMatchObject({
      Authorization: 'Bearer vck_abc123',
    });
  });
});

// @lat: [[search#Provider Resolution]]
describe('resolveProvider', () => {
  // @lat: [[search#Provider Resolution#Ollama defaults]]
  it('resolves ollama preset with defaults', () => {
    const p = resolveProvider({ provider: 'ollama' }, '');
    expect(p.name).toBe('ollama');
    expect(p.apiBase).toBe('http://localhost:11434/v1');
    expect(p.model).toBe('nomic-embed-text');
    expect(p.dimensions).toBe(768);
    expect(p.headers('')).not.toHaveProperty('Authorization');
  });

  // @lat: [[search#Provider Resolution#Ollama custom config]]
  it('resolves ollama with custom apiBase, model, and dimensions', () => {
    const p = resolveProvider(
      { provider: 'ollama', api_base: 'http://gpu:11434/v1', model: 'bge-m3', dimensions: 1024 },
      '',
    );
    expect(p.apiBase).toBe('http://gpu:11434/v1');
    expect(p.model).toBe('bge-m3');
    expect(p.dimensions).toBe(1024);
  });

  // @lat: [[search#Provider Resolution#Vertex provider]]
  it('resolves vertex preset with embed function and auth header', () => {
    const p = resolveProvider(
      {
        provider: 'vertex',
        api_base:
          'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models',
      },
      'token123',
    );
    expect(p.name).toBe('vertex');
    expect(p.embed).toBeDefined();
    expect(p.headers('token123').Authorization).toBe('Bearer token123');
  });

  // @lat: [[search#Provider Resolution#Vertex requires api_base]]
  it('resolves vertex throws when api_base is missing', () => {
    expect(() => resolveProvider({ provider: 'vertex' }, 'tok')).toThrow(/api_base/);
  });

  // @lat: [[search#Provider Resolution#Custom OpenAI-compatible provider]]
  it('resolves generic api_base as custom provider without embed function', () => {
    const p = resolveProvider(
      {
        api_base: 'https://api.together.xyz/v1',
        model: 'togethercomputer/m2-bert-80M-2k-retrieval',
        dimensions: 768,
      },
      'tok_abc',
    );
    expect(p.name).toBe('custom');
    expect(p.embed).toBeUndefined();
  });

  // @lat: [[search#Provider Resolution#Falls back to key prefix detection]]
  it('falls back to detectProvider when no embedding config is set', () => {
    const p = resolveProvider({}, 'sk-abc123');
    expect(p.name).toBe('openai');
  });

  // @lat: [[search#Provider Resolution#Vertex provider sets maxBatchTokens]]
  it('vertex provider has maxBatchTokens defined', () => {
    const p = resolveProvider(
      {
        provider: 'vertex',
        api_base:
          'https://us-central1-aiplatform.googleapis.com/v1/projects/my-proj/locations/us-central1/publishers/google/models',
      },
      'token123',
    );
    expect(p.maxBatchTokens).toBeDefined();
    expect(p.maxBatchTokens).toBeLessThanOrEqual(20000);
  });
});

// --- Embedding batching tests ---

function makeMockProvider(overrides: Partial<EmbeddingProvider> = {}): {
  provider: EmbeddingProvider;
  batches: string[][];
} {
  const batches: string[][] = [];
  const provider: EmbeddingProvider = {
    name: 'mock',
    apiBase: '',
    model: 'mock',
    dimensions: 3,
    headers: () => ({}),
    embed: async (_base, _model, _headers, texts) => {
      batches.push([...texts]);
      return texts.map(() => [0, 0, 0]);
    },
    ...overrides,
  };
  return { provider, batches };
}

// @lat: [[search#Embedding Batching]]
describe('embed batching', () => {
  // @lat: [[search#Embedding Batching#Splits by item count]]
  it('splits by item count when maxBatch is set', async () => {
    const { provider, batches } = makeMockProvider({ maxBatch: 2 });
    await embed(['a', 'b', 'c', 'd', 'e'], provider, '');
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(2);
    expect(batches[1]).toHaveLength(2);
    expect(batches[2]).toHaveLength(1);
  });

  // @lat: [[search#Embedding Batching#Splits by token budget]]
  it('splits by token budget when maxBatchTokens is set', async () => {
    // 40 chars / 2 = 20 tokens each; budget 50 → max 2 per batch before overflow
    const text = 'x'.repeat(40);
    const { provider, batches } = makeMockProvider({ maxBatch: 100, maxBatchTokens: 50 });
    await embed([text, text, text, text, text], provider, '');
    expect(batches).toHaveLength(3);
    expect(batches[0]).toHaveLength(2);
    expect(batches[1]).toHaveLength(2);
    expect(batches[2]).toHaveLength(1);
  });

  // @lat: [[search#Embedding Batching#Token limit absent uses only item count]]
  it('uses only item count when maxBatchTokens is undefined', async () => {
    const longText = 'x'.repeat(10000);
    const { provider, batches } = makeMockProvider({ maxBatch: 3 });
    await embed([longText, longText, longText, longText], provider, '');
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(3);
    expect(batches[1]).toHaveLength(1);
  });
});

// --- RAG functional tests ---
//
// Two modes:
// - Normal (default): replays cached vectors from tests/cases/rag/replay-data/
// - Capture (_LAT_TEST_CAPTURE_EMBEDDINGS=1): proxies to real API via LAT_LLM_KEY,
//   records vectors to replay-data/, then runs assertions against live results
//
// To re-cook: pnpm cook-test-rag

const capturing = !!process.env._LAT_TEST_CAPTURE_EMBEDDINGS;
const replayDir = join(import.meta.dirname, 'cases', 'rag', 'replay-data');
const canRun = capturing || hasReplayData(replayDir);

describe.skipIf(!canRun)('search (rag)', () => {
  let tmp: string;
  let latDir: string;
  let db: Client;
  let server: Server;
  let provider: EmbeddingProvider;
  let replayKey: string;
  let flushCapture: () => void;

  beforeAll(async () => {
    if (capturing) {
      // Capture mode: proxy to real API, record vectors
      const realKey = process.env.LAT_LLM_KEY;
      if (!realKey) throw new Error('LAT_LLM_KEY must be set in capture mode');
      const realProvider = detectProvider(realKey);

      const replay = await startReplayServer(replayDir, {
        capture: true,
        provider: realProvider,
        key: realKey,
      });
      server = replay.server;
      flushCapture = replay.flush;
      replayKey = `REPLAY_LAT_LLM_KEY::${replay.url}`;
      provider = detectProvider(replayKey);
    } else {
      // Replay mode: serve cached vectors
      const replay = await startReplayServer(replayDir);
      server = replay.server;
      flushCapture = replay.flush;
      replayKey = `REPLAY_LAT_LLM_KEY::${replay.url}`;
      provider = detectProvider(replayKey);
    }

    // Copy fixture to tmp so .cache doesn't pollute the repo
    tmp = mkdtempSync(join(tmpdir(), 'lat-rag-'));
    latDir = join(tmp, 'lat.md');
    cpSync(join(import.meta.dirname, 'cases', 'rag', 'lat.md'), latDir, {
      recursive: true,
    });

    db = openDb(latDir);
    await ensureSchema(db, provider);
  });

  afterAll(async () => {
    if (capturing) flushCapture();
    if (db) await closeDb(db);
    if (server) server.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  // @lat: [[search#RAG Replay Tests#Indexes all sections]]
  it('indexes all sections', async () => {
    const stats = await indexSections(latDir, db, provider, replayKey);
    expect(stats.added).toBe(9);
    expect(stats.updated).toBe(0);
    expect(stats.removed).toBe(0);
    expect(stats.unchanged).toBe(0);
  });

  // @lat: [[search#RAG Replay Tests#Finds auth section for login query]]
  it('finds auth section for login query', async () => {
    const results = await searchSections(
      db,
      'how do we handle user login and security?',
      provider,
      replayKey,
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].id).toContain('Authentication');
  });

  // @lat: [[search#RAG Replay Tests#Finds performance section for latency query]]
  it('finds performance section for latency query', async () => {
    const results = await searchSections(
      db,
      'what tools do we use to measure response times?',
      provider,
      replayKey,
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].id).toContain('Performance');
  });

  // @lat: [[search#RAG Replay Tests#Incremental index skips unchanged sections]]
  it('incremental index skips unchanged sections', async () => {
    const stats = await indexSections(latDir, db, provider, replayKey);
    expect(stats.unchanged).toBe(9);
    expect(stats.added).toBe(0);
    expect(stats.updated).toBe(0);
    expect(stats.removed).toBe(0);
  });

  // @lat: [[search#RAG Replay Tests#Detects deleted sections when file is removed]]
  it('detects deleted sections when file is removed', async () => {
    rmSync(join(latDir, 'testing.md'));

    const stats = await indexSections(latDir, db, provider, replayKey);
    expect(stats.removed).toBe(4); // testing + unit + integration + performance
    expect(stats.unchanged).toBe(5); // architecture sections remain
  });
});
