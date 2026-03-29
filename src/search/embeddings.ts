import type { EmbeddingProvider } from './provider.js';

const DEFAULT_MAX_BATCH = 2048;

/** Conservative token estimate: ~2 chars per token (intentionally pessimistic for safety) */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2);
}

function* makeBatches(
  texts: string[],
  maxBatch: number,
  maxBatchTokens: number | undefined,
): Generator<string[]> {
  let batch: string[] = [];
  let batchTokens = 0;

  for (const text of texts) {
    const tokens = maxBatchTokens ? estimateTokens(text) : 0;
    const wouldExceedCount = batch.length >= maxBatch;
    const wouldExceedTokens =
      maxBatchTokens != null && batchTokens + tokens > maxBatchTokens;

    if (batch.length > 0 && (wouldExceedCount || wouldExceedTokens)) {
      yield batch;
      batch = [];
      batchTokens = 0;
    }

    batch.push(text);
    batchTokens += tokens;
  }

  if (batch.length > 0) yield batch;
}

export async function embed(
  texts: string[],
  provider: EmbeddingProvider,
  key: string,
): Promise<number[][]> {
  const maxBatch = provider.maxBatch ?? DEFAULT_MAX_BATCH;
  const results: number[][] = [];

  for (const batch of makeBatches(texts, maxBatch, provider.maxBatchTokens)) {
    const headers = provider.headers(key);

    if (provider.embed) {
      const vecs = await provider.embed(
        provider.apiBase,
        provider.model,
        headers,
        batch,
      );
      for (const v of vecs) results.push(v);
    } else {
      const resp = await fetch(`${provider.apiBase}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: provider.model,
          input: batch,
        }),
      });

      if (!resp.ok) {
        const body = await resp.text();
        throw new Error(
          `Embedding API error (${resp.status}): ${body.slice(0, 200)}`,
        );
      }

      const json = (await resp.json()) as {
        data: { embedding: number[]; index: number }[];
      };
      const sorted = json.data.sort((a, b) => a.index - b.index);
      for (const item of sorted) {
        results.push(item.embedding);
      }
    }
  }

  return results;
}
