/**
 * Compile-time configuration for the Vibe Marketing MCP server.
 *
 * The OAuth client_id is a public, hardcoded value that must match the row
 * seeded by migration 0006 on the vibe-marketing app (oauth_client table).
 *
 * The default base URL points at production. Override at runtime by setting
 * VIBE_MARKETING_BASE_URL — useful for pointing at a local dev server during
 * development of the MCP itself.
 */

export const CLIENT_ID = 'vibemarketing-mcp';

export const DEFAULT_BASE_URL = 'https://vibemarketing.to';

/**
 * Resolve the vibe-marketing base URL. CLI/env override → default.
 */
export function getBaseUrl(): string {
  const fromEnv = process.env['VIBE_MARKETING_BASE_URL'];
  if (fromEnv && fromEnv.length > 0) return fromEnv.replace(/\/+$/, '');
  return DEFAULT_BASE_URL;
}

/**
 * Scopes the MCP requests on first install. These must be a subset of the
 * scopes registered on the oauth_client row (see migration 0006).
 *
 * Adding/removing scopes here = users must re-consent on next install.
 */
export const REQUESTED_SCOPES = [
  'drafts.read',
  'drafts.write',
  'media.write',
  'publish.execute',
  'workspace.read',
] as const;

export const PACKAGE_NAME = '@unpuzzle/vibemarketing-mcp';

/**
 * Bumped on every release. Sent in the MCP server's `serverInfo` so the host
 * (Claude Code, claude.ai) can log which version is connected.
 *
 * Keep in sync with package.json `version`.
 */
export const PACKAGE_VERSION = '0.1.0';
