import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { backupExistingConfig } from './setup.js';

describe('backupExistingConfig (#1)', () => {
  it('copies config.yaml and .env into a timestamped backup directory', async () => {
    const projectRoot = join(tmpdir(), `dk-setup-backup-${Date.now()}`);
    await mkdir(join(projectRoot, '.dark-kitchen'), { recursive: true });
    await writeFile(join(projectRoot, '.dark-kitchen', 'config.yaml'), 'version: 1\n', 'utf8');
    await writeFile(
      join(projectRoot, '.dark-kitchen', '.env'),
      'GITHUB_TOKEN=secret-value\n',
      'utf8',
    );

    try {
      const backedUp = await backupExistingConfig(projectRoot);
      expect([...backedUp].sort()).toEqual(['.env', 'config.yaml']);

      const entries = await readFile(join(projectRoot, '.dark-kitchen', 'config.yaml'), 'utf8');
      expect(entries).toBe('version: 1\n');
      // Find the created backup dir and verify contents survived intact.
      const { readdir } = await import('node:fs/promises');
      const dirs = (await readdir(join(projectRoot, '.dark-kitchen'))).filter((name) =>
        name.startsWith('backup-'),
      );
      expect(dirs).toHaveLength(1);
      const backupDir = join(projectRoot, '.dark-kitchen', dirs[0]!);
      expect(await readFile(join(backupDir, 'config.yaml'), 'utf8')).toBe('version: 1\n');
      expect(await readFile(join(backupDir, '.env'), 'utf8')).toBe('GITHUB_TOKEN=secret-value\n');
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it('tolerates a missing .env without failing', async () => {
    const projectRoot = join(tmpdir(), `dk-setup-backup-partial-${Date.now()}`);
    await mkdir(join(projectRoot, '.dark-kitchen'), { recursive: true });
    await writeFile(join(projectRoot, '.dark-kitchen', 'config.yaml'), 'version: 1\n', 'utf8');

    try {
      const backedUp = await backupExistingConfig(projectRoot);
      expect(backedUp).toEqual(['config.yaml']);
    } finally {
      await rm(projectRoot, { recursive: true, force: true });
    }
  });
});
