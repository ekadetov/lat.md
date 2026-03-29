import type { EmbeddingProvider } from './provider.js';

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
