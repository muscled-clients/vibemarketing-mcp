/**
 * Authenticated HTTP helper for the Vibe Marketing API.
 *
 * Plan: vibe-marketing/logs/2026-06-10/1-0326PM-Vibemarketing-MCP-OAuth-Plan.md
 *
 * Every tool that talks to vibe-marketing uses `apiFetch(path, init?)`. It:
 *   1. Loads stored tokens. If absent → runs the OAuth flow (first-run).
 *   2. If the access token is near-expiry → refreshes it first.
 *   3. Calls fetch with `Authorization: Bearer <access_token>`.
 *   4. On 401 → tries to refresh once and replay the request.
 *   5. On 403 with `insufficient_scope` → throws a clear error.
 *   6. Returns the parsed JSON body, or throws with a useful message.
 *
 * This single function is where token freshness, error normalization, and
 * the "first-run prompts the user to consent" behavior all live.
 */

import { getBaseUrl } from './config.js';
import {
  loadTokens,
  saveTokens,
  clearTokens,
  accessTokenIsFresh,
  type StoredTokens,
} from './auth.js';
import { runAuthorizationFlow, refreshTokens } from './oauth.js';
import { log } from './index.js';

export interface ApiOptions extends Omit<RequestInit, 'headers'> {
  /**
   * Skip the auto-consent on first run (used by tools that explicitly want
   * to surface "you're not connected" rather than open a browser).
   */
  noAutoAuth?: boolean;
  /** Extra headers merged with the bearer token. */
  headers?: Record<string, string>;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class NotConnectedError extends Error {
  constructor() {
    super(
      'Not connected to Vibe Marketing. The MCP needs to be authorized first. ' +
        'Call the `connect` tool, or any write/read tool will trigger the consent flow automatically.',
    );
    this.name = 'NotConnectedError';
  }
}

async function ensureTokens(opts: { noAutoAuth?: boolean }): Promise<StoredTokens> {
  let tokens = await loadTokens();
  if (!tokens) {
    if (opts.noAutoAuth) throw new NotConnectedError();
    log('info', 'no tokens found; starting OAuth flow');
    tokens = await runAuthorizationFlow();
  }
  if (!accessTokenIsFresh(tokens)) {
    log('info', 'access token near expiry; refreshing');
    try {
      tokens = await refreshTokens(tokens.refreshToken);
    } catch (e) {
      // Refresh failed — most often because the user revoked the grant.
      // Wipe stored tokens. If auto-auth is allowed, re-consent.
      log('warn', 'refresh failed; clearing tokens', {
        error: e instanceof Error ? e.message : String(e),
      });
      await clearTokens();
      if (opts.noAutoAuth) throw new NotConnectedError();
      tokens = await runAuthorizationFlow();
    }
  }
  return tokens;
}

/**
 * Make an authenticated request to the vibe-marketing API.
 *
 * Path is a /-rooted string (e.g. `/api/drafts`). The base URL is prepended.
 *
 * Returns the parsed JSON body. Throws ApiError on non-2xx response.
 */
export async function apiFetch<T = unknown>(
  path: string,
  init: ApiOptions = {},
): Promise<T> {
  const { noAutoAuth, headers: extraHeaders, ...rest } = init;
  const tokens = await ensureTokens({ noAutoAuth: noAutoAuth ?? false });

  const doRequest = async (token: string): Promise<Response> => {
    const url = `${getBaseUrl()}${path}`;
    return fetch(url, {
      ...rest,
      headers: {
        ...extraHeaders,
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });
  };

  let res = await doRequest(tokens.accessToken);

  // 401 → try one refresh + replay. RFC 6750: the WWW-Authenticate header
  // tells us whether to retry.
  if (res.status === 401) {
    log('info', 'got 401; attempting refresh + replay');
    try {
      const refreshed = await refreshTokens(tokens.refreshToken);
      await saveTokens(refreshed);
      res = await doRequest(refreshed.accessToken);
    } catch (e) {
      // Refresh failed → grant likely revoked. Wipe tokens and surface a
      // clear, actionable error.
      await clearTokens();
      throw new NotConnectedError();
    }
  }

  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = await res.text().catch(() => null);
    }
    // Scope-error pattern from requireScope() in vibe-marketing.
    if (res.status === 403 && typeof body === 'object' && body !== null && 'reason' in body) {
      const r = (body as { reason?: string; required_scope?: string }).reason;
      const sc = (body as { required_scope?: string }).required_scope;
      if (r === 'insufficient_scope') {
        throw new ApiError(
          `This tool requires the "${sc}" scope, but the connected grant doesn't have it. ` +
            `Revoke the grant in vibemarketing.to/settings (Connected Apps) and reconnect to request the new scope.`,
          403,
          body,
        );
      }
    }
    const msg =
      typeof body === 'object' && body !== null && 'error' in body
        ? String((body as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new ApiError(`${msg} (${res.status})`, res.status, body);
  }

  // Some endpoints return no body (204) — handle that without parsing.
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
