import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const ENV_VARS = ['LAT_LLM_KEY', 'LAT_LLM_KEY_FILE', 'LAT_LLM_KEY_HELPER', 'XDG_CONFIG_HOME'];
const saved: Record<string, string | undefined> = {};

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

describe('getLlmKey', () => {
  it('returns LAT_LLM_KEY env var directly', async () => {
    process.env.LAT_LLM_KEY = 'sk-test-direct';
    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-test-direct');
  });

  it('reads key from LAT_LLM_KEY_FILE and trims whitespace', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-cfg-'));
    const keyFile = join(tmp, 'key.txt');
    writeFileSync(keyFile, '  sk-from-file  \n');
    process.env.LAT_LLM_KEY_FILE = keyFile;

    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-from-file');

    rmSync(tmp, { recursive: true, force: true });
  });

  it('throws when LAT_LLM_KEY_FILE points to an empty file', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-cfg-'));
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

  it('throws when LAT_LLM_KEY_HELPER returns empty output', async () => {
    process.env.LAT_LLM_KEY_HELPER = 'printf ""';
    const { getLlmKey } = await import('../src/config.js');
    expect(() => getLlmKey()).toThrow(/empty/);
  });

  it('returns key from config.json when no env vars are set', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-xdg-'));
    const latDir = join(tmp, 'lat');
    mkdirSync(latDir, { recursive: true });
    writeFileSync(join(latDir, 'config.json'), JSON.stringify({ llm_key: 'sk-from-config' }));
    process.env.XDG_CONFIG_HOME = tmp;

    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-from-config');

    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns undefined when nothing is configured', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-xdg-'));
    process.env.XDG_CONFIG_HOME = tmp;

    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBeUndefined();

    rmSync(tmp, { recursive: true, force: true });
  });

  it('env var takes priority over config file key', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'lat-xdg-'));
    const latDir = join(tmp, 'lat');
    mkdirSync(latDir, { recursive: true });
    writeFileSync(join(latDir, 'config.json'), JSON.stringify({ llm_key: 'sk-config-key' }));
    process.env.XDG_CONFIG_HOME = tmp;
    process.env.LAT_LLM_KEY = 'sk-env-wins';

    const { getLlmKey } = await import('../src/config.js');
    expect(getLlmKey()).toBe('sk-env-wins');

    rmSync(tmp, { recursive: true, force: true });
  });
});
