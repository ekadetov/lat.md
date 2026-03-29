import type { EmbeddingConfig } from '../config.js';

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
  /** Max total estimated tokens per batch */
  maxBatchTokens?: number;
};

const openai: EmbeddingProvider = {
  name: 'openai',
  apiBase: 'https://api.openai.com/v1',
  model: 'text-embedding-3-small',
  dimensions: 1536,
  headers: (key) => ({
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  }),
};

const vercel: EmbeddingProvider = {
  name: 'vercel',
  apiBase: 'https://ai-gateway.vercel.sh/v1',
  model: 'openai/text-embedding-3-small',
  dimensions: 1536,
  headers: (key) => ({
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  }),
};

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
    headers: () => ({ 'Content-Type': 'application/json' }),
    maxBatch: 512,
  };
}

async function vertexEmbed(
  apiBase: string,
  model: string,
  headers: Record<string, string>,
  texts: string[],
): Promise<number[][]> {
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
  apiBase: string,
  model: string,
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
    maxBatchTokens: 18000,
  };
}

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
    return makeVertexProvider(
      api_base,
      model ?? 'text-embedding-004',
      dimensions ?? 768,
    );
  }

  if (api_base) {
    return {
      name: provider ?? 'custom',
      apiBase: api_base,
      model: model ?? 'text-embedding-3-small',
      dimensions: dimensions ?? 1536,
      headers: key
        ? (k) => ({
            Authorization: `Bearer ${k}`,
            'Content-Type': 'application/json',
          })
        : () => ({ 'Content-Type': 'application/json' }),
    };
  }

  return detectProvider(key);
}

export function detectProvider(key: string): EmbeddingProvider {
  if (key.startsWith('REPLAY_LAT_LLM_KEY::')) {
    const replayUrl = key.slice('REPLAY_LAT_LLM_KEY::'.length);
    return {
      name: 'replay',
      apiBase: replayUrl,
      model: 'replay',
      dimensions: 1536,
      headers: () => ({ 'Content-Type': 'application/json' }),
    };
  }
  if (key.startsWith('sk-ant-')) {
    throw new Error(
      "Anthropic doesn't offer an embedding model. Set LAT_LLM_KEY to an OpenAI (sk-...) or Vercel AI Gateway (vck_...) key.",
    );
  }
  if (key.startsWith('vck_')) return vercel;
  if (key.startsWith('sk-')) return openai;
  throw new Error(
    `Unrecognized LAT_LLM_KEY prefix. Supported: OpenAI (sk-...), Vercel AI Gateway (vck_...). ` +
      `For Ollama or other providers, set LAT_EMBEDDING_PROVIDER and LAT_EMBEDDING_API_BASE.`,
  );
}
