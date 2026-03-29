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

describe('embed', () => {
  it('sends correct request URL, method, headers and body', async () => {
    const mockFetch = vi.fn().mockReturnValue(
      makeResponse([{ embedding: [0.1, 0.2, 0.3], index: 0 }]),
    );
    vi.stubGlobal('fetch', mockFetch);

    await embed(['hello world'], fakeProvider, 'sk-test');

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

  it('returns embedding vectors from response', async () => {
    const mockFetch = vi.fn().mockReturnValue(
      makeResponse([{ embedding: [0.1, 0.2, 0.3], index: 0 }]),
    );
    vi.stubGlobal('fetch', mockFetch);

    const result = await embed(['hello world'], fakeProvider, 'sk-test');

    expect(result).toEqual([[0.1, 0.2, 0.3]]);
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

    expect(result[0]).toEqual([0.1, 0.1, 0.1]);
    expect(result[1]).toEqual([0.9, 0.9, 0.9]);
  });

  it('throws on non-OK response with status code in message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(
        Promise.resolve({
          ok: false,
          status: 429,
          text: () => Promise.resolve('Rate limit exceeded'),
        } as Response),
      ),
    );

    await expect(embed(['hello'], fakeProvider, 'sk-test')).rejects.toThrow(/429/);
  });

  it('includes response body excerpt in error message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockReturnValue(
        Promise.resolve({
          ok: false,
          status: 500,
          text: () => Promise.resolve('Internal Server Error'),
        } as Response),
      ),
    );

    await expect(embed(['hello'], fakeProvider, 'sk-test')).rejects.toThrow(
      /Internal Server Error/,
    );
  });

  it('splits into multiple fetch calls when texts exceed MAX_BATCH (2048)', async () => {
    const texts = Array.from({ length: 2049 }, (_, i) => `text-${i}`);

    const mockFetch = vi.fn().mockImplementation((_url: string, opts: RequestInit) => {
      const body = JSON.parse(opts.body as string) as { input: string[] };
      const data = body.input.map((_: string, i: number) => ({
        embedding: [i, 0, 0],
        index: i,
      }));
      return makeResponse(data);
    });
    vi.stubGlobal('fetch', mockFetch);

    const result = await embed(texts, fakeProvider, 'sk-test');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(2049);
    const firstBatchBody = JSON.parse(
      (mockFetch.mock.calls[0][1] as RequestInit).body as string,
    ) as { input: string[] };
    expect(firstBatchBody.input).toHaveLength(2048);
    const secondBatchBody = JSON.parse(
      (mockFetch.mock.calls[1][1] as RequestInit).body as string,
    ) as { input: string[] };
    expect(secondBatchBody.input).toHaveLength(1);
  });

  it('returns empty array and makes no fetch calls for empty input', async () => {
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const result = await embed([], fakeProvider, 'sk-test');

    expect(result).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
