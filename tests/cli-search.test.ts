import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cliProgress } from '../src/cli/search.js';
import { plainStyler } from '../src/context.js';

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
    const progress = cliProgress(false, plainStyler);
    progress.beforeIndex?.(true);
    expect(stderrWrites.join('')).toContain('Building index');
  });

  it('beforeIndex writes "Re-indexing" when reindex=true regardless of isEmpty', () => {
    const progress = cliProgress(true, plainStyler);
    progress.beforeIndex?.(false);
    expect(stderrWrites.join('')).toContain('Re-indexing');
  });

  it('beforeIndex is silent when isEmpty=false and reindex=false', () => {
    const progress = cliProgress(false, plainStyler);
    progress.beforeIndex?.(false);
    expect(stderrWrites).toHaveLength(0);
  });

  it('afterIndex writes stats including added/updated/removed when isEmpty=true', () => {
    const progress = cliProgress(false, plainStyler);
    progress.afterIndex?.({ added: 3, updated: 1, removed: 0, unchanged: 0 }, true);
    const out = stderrWrites.join('');
    expect(out).toContain('3 added');
    expect(out).toContain('1 updated');
    expect(out).toContain('0 removed');
  });

  it('afterIndex writes "Index updated" line when not isEmpty but changes exist', () => {
    const progress = cliProgress(false, plainStyler);
    progress.afterIndex?.({ added: 2, updated: 0, removed: 1, unchanged: 10 }, false);
    const out = stderrWrites.join('');
    expect(out).toContain('2 added');
    expect(out).toContain('1 removed');
  });

  it('afterIndex is silent when no changes and isEmpty=false and reindex=false', () => {
    const progress = cliProgress(false, plainStyler);
    progress.afterIndex?.({ added: 0, updated: 0, removed: 0, unchanged: 5 }, false);
    expect(stderrWrites).toHaveLength(0);
  });

  it('afterIndex writes stats when reindex=true regardless of changes', () => {
    const progress = cliProgress(true, plainStyler);
    progress.afterIndex?.({ added: 0, updated: 0, removed: 0, unchanged: 5 }, false);
    const out = stderrWrites.join('');
    expect(out).toContain('done');
  });
});

describe('searchCommand — key resolution errors', () => {
  const ENV_VARS = ['LAT_LLM_KEY', 'LAT_LLM_KEY_FILE', 'LAT_LLM_KEY_HELPER', 'XDG_CONFIG_HOME'];
  const saved: Record<string, string | undefined> = {};
  let tmp: string;

  beforeEach(() => {
    for (const v of ENV_VARS) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
    tmp = mkdtempSync(join(tmpdir(), 'lat-xdg-'));
    process.env.XDG_CONFIG_HOME = tmp;
    vi.resetModules();
  });

  afterEach(() => {
    for (const v of ENV_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns isError=true with "No API key" message when no key is configured', async () => {
    const { searchCommand } = await import('../src/cli/search.js');
    const ctx = {
      latDir: '/nonexistent',
      projectRoot: '/nonexistent',
      styler: plainStyler,
      mode: 'cli' as const,
    };
    const result = await searchCommand(ctx, 'some query', { limit: 5 });
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/No API key/i);
  });

  it('returns isError=true when LAT_LLM_KEY_HELPER command fails', async () => {
    process.env.LAT_LLM_KEY_HELPER = 'exit 1';
    const { searchCommand } = await import('../src/cli/search.js');
    const ctx = {
      latDir: '/nonexistent',
      projectRoot: '/nonexistent',
      styler: plainStyler,
      mode: 'cli' as const,
    };
    const result = await searchCommand(ctx, 'query', { limit: 5 });
    expect(result.isError).toBe(true);
  });

  it('returns isError=true when LAT_LLM_KEY_FILE is empty', async () => {
    const latDir = join(tmp, 'lat');
    mkdirSync(latDir, { recursive: true });
    const keyFile = join(latDir, 'key.txt');
    writeFileSync(keyFile, '');
    process.env.LAT_LLM_KEY_FILE = keyFile;
    const { searchCommand } = await import('../src/cli/search.js');
    const ctx = {
      latDir: '/nonexistent',
      projectRoot: '/nonexistent',
      styler: plainStyler,
      mode: 'cli' as const,
    };
    const result = await searchCommand(ctx, 'query', { limit: 5 });
    expect(result.isError).toBe(true);
  });
});
