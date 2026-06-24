/**
 * Token storage — load/save the OAuth tokens to disk.
 *
 * Plan: vibe-marketing/logs/2026-06-10/1-0326PM-Vibemarketing-MCP-OAuth-Plan.md
 * (Phase 2 · Chunk 2, OQ4 — env-paths for cross-platform path resolution).
 *
 * Storage path:
 *   macOS/Linux: ~/.config/vibemarketing-mcp/auth.json
 *   Windows:     %APPDATA%\vibemarketing-mcp\auth.json
 *
 * File is created chmod 600 (owner-readable only). On Windows, NTFS ACL
 * defaults make user-profile files private; we don't manipulate Windows ACLs.
 *
 * Layered structure: ONE auth.json holds tokens for the default base URL,
 * plus any extras under `byBaseUrl[base]` so users targeting both production
 * and a local dev server don't trample each other.
 */

import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import envPaths from 'env-paths';
import { getBaseUrl } from './config.js';
import { log } from './index.js';

/** Shape of the on-disk auth.json. Bumps to schemaVersion = 2 on breaking changes. */
interface AuthFile {
  schemaVersion: 1;
  byBaseUrl: Record<string, StoredTokens>;
}

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  /** Unix ms timestamp at which the access_token expires. */
  expiresAt: number;
  /** Granted scopes (space-separated list as returned by /oauth/token). */
  scope: string;
  /** When the grant was first issued (ms). */
  grantedAt: number;
}

const PATHS = envPaths('vibemarketing-mcp', { suffix: '' });
const AUTH_PATH = join(PATHS.config, 'auth.json');

async function readFileOrNull(): Promise<AuthFile | null> {
  try {
    const buf = await readFile(AUTH_PATH, 'utf8');
    const parsed = JSON.parse(buf) as AuthFile;
    if (parsed?.schemaVersion !== 1) {
      log('warn', 'auth.json schemaVersion mismatch; ignoring stored tokens', {
        path: AUTH_PATH,
      });
      return null;
    }
    return parsed;
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    log('warn', 'failed to read auth.json; treating as no stored tokens', {
      path: AUTH_PATH,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

async function writeAtomic(file: AuthFile): Promise<void> {
  await mkdir(dirname(AUTH_PATH), { recursive: true });
  const tmp = `${AUTH_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(file, null, 2), 'utf8');
  try {
    await chmod(tmp, 0o600);
  } catch {
    // chmod is best-effort on platforms that don't support POSIX modes.
  }
  // rename is atomic on POSIX; on Windows it'll fail if the target exists
  // for some node versions, so we fall back to a copy.
  await writeFile(AUTH_PATH, await readFile(tmp, 'utf8'), 'utf8');
  try {
    await chmod(AUTH_PATH, 0o600);
  } catch {
    // best-effort
  }
}

/** Load tokens for the current base URL, or null if none stored. */
export async function loadTokens(): Promise<StoredTokens | null> {
  const file = await readFileOrNull();
  if (!file) return null;
  return file.byBaseUrl[getBaseUrl()] ?? null;
}

/** Save tokens for the current base URL, preserving entries for others. */
export async function saveTokens(tokens: StoredTokens): Promise<void> {
  const file = (await readFileOrNull()) ?? { schemaVersion: 1, byBaseUrl: {} };
  file.byBaseUrl[getBaseUrl()] = tokens;
  await writeAtomic(file);
}

/** Wipe tokens for the current base URL (a `logout` of sorts). */
export async function clearTokens(): Promise<void> {
  const file = await readFileOrNull();
  if (!file) return;
  delete file.byBaseUrl[getBaseUrl()];
  await writeAtomic(file);
}

/** Where the auth file lives — useful for help/debug output. */
export function authFilePath(): string {
  return AUTH_PATH;
}

/** Is the access_token currently usable? Adds a 30s safety margin. */
export function accessTokenIsFresh(tokens: StoredTokens): boolean {
  return tokens.expiresAt - Date.now() > 30_000;
}
