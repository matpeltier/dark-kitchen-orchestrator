/**
 * Runtime environment reload (#3/#21).
 *
 * The systemd unit injects `.dark-kitchen/.env` once at process start, so
 * variables added later were invisible until a full service restart and agent
 * sessions kept reporting missing secrets. This module re-reads that file into
 * the running daemon process: existing variables always win (the unit-provided
 * values stay authoritative), and the report contains variable NAMES only —
 * never values.
 */

import { readFile } from 'node:fs/promises';
import type { RuntimeEnvReloadReport } from '@dark-kitchen/mcp';

/** Parses dotenv-style content (comments, blank lines, optional `export `, quotes). */
export function parseEnvFile(content: string): Readonly<Record<string, string>> {
  const variables: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const separator = withoutExport.indexOf('=');
    if (separator <= 0) continue;
    const key = withoutExport.slice(0, separator).trim();
    let value = withoutExport.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!key) continue;
    variables[key] = value;
  }
  return variables;
}

export async function reloadRuntimeEnv(envPath: string): Promise<RuntimeEnvReloadReport> {
  const loadedNames: string[] = [];
  const skippedExistingNames: string[] = [];
  let content: string;
  try {
    content = await readFile(envPath, 'utf8');
  } catch (error) {
    throw new Error(
      `Unable to read ${envPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const variables = parseEnvFile(content);
  for (const [name, value] of Object.entries(variables)) {
    if (process.env[name] !== undefined) {
      skippedExistingNames.push(name);
      continue;
    }
    process.env[name] = value;
    loadedNames.push(name);
  }
  loadedNames.sort();
  skippedExistingNames.sort();
  return { sourcePath: envPath, loadedNames, skippedExistingNames };
}
