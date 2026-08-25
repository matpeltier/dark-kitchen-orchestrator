import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseEnvFile, reloadRuntimeEnv } from './env-reload.js';

describe('parseEnvFile', () => {
  it('parses dotenv content with comments, export prefixes and quotes', () => {
    const parsed = parseEnvFile(
      [
        '# Dark Kitchen env',
        '',
        'GITHUB_TOKEN=ghp_abc',
        'export GEMINI_API_KEY="quoted value"',
        "TELEGRAM_BOT_TOKEN='single'",
        'EMPTY=',
        'NOT_A_PAIR',
      ].join('\n'),
    );
    expect(parsed['GITHUB_TOKEN']).toBe('ghp_abc');
    expect(parsed['GEMINI_API_KEY']).toBe('quoted value');
    expect(parsed['TELEGRAM_BOT_TOKEN']).toBe('single');
    expect(parsed['EMPTY']).toBe('');
    expect(Object.keys(parsed)).not.toContain('NOT_A_PAIR');
  });
});

describe('reloadRuntimeEnv (#3/#21)', () => {
  const created: string[] = [];

  afterEach(async () => {
    for (const name of [...created]) delete process.env[name];
    created.length = 0;
  });

  it('loads missing variables and reports names only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dk-env-reload-'));
    const envPath = join(dir, '.env');
    await writeFile(envPath, 'DK_TEST_NEW_VAR=value-a\nDK_TEST_EXISTING_VAR=from-file\n', 'utf8');
    process.env['DK_TEST_EXISTING_VAR'] = 'keep-me';

    try {
      const report = await reloadRuntimeEnv(envPath);
      expect(report.sourcePath).toBe(envPath);
      expect(report.loadedNames).toEqual(['DK_TEST_NEW_VAR']);
      expect(report.skippedExistingNames).toEqual(['DK_TEST_EXISTING_VAR']);
      expect(process.env['DK_TEST_NEW_VAR']).toBe('value-a');
      // Existing variables always win — the unit environment stays authoritative.
      expect(process.env['DK_TEST_EXISTING_VAR']).toBe('keep-me');
      // Names only: no values anywhere in the report.
      expect(JSON.stringify(report)).not.toContain('value-a');
      expect(JSON.stringify(report)).not.toContain('keep-me');
    } finally {
      delete process.env['DK_TEST_NEW_VAR'];
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws a readable error when the file is missing', async () => {
    await expect(reloadRuntimeEnv(join(tmpdir(), `missing-${Date.now()}`, '.env'))).rejects.toThrow(
      /Unable to read/,
    );
  });

  it('round-trips through a real file read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dk-env-roundtrip-'));
    const envPath = join(dir, '.env');
    await writeFile(envPath, 'A=1\nB=2\n', 'utf8');
    created.push('DK_RT_A', 'DK_RT_B');
    const content = await readFile(envPath, 'utf8');
    expect(Object.keys(parseEnvFile(content))).toEqual(['A', 'B']);
    await rm(dir, { recursive: true, force: true });
  });
});
