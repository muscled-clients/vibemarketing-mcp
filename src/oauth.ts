/**
 * OAuth client flow — the browser-based PKCE dance.
 *
 * Plan: vibe-marketing/logs/2026-06-10/1-0326PM-Vibemarketing-MCP-OAuth-Plan.md
 * (Phase 2 · Chunk 2).
 *
 * On `runAuthorizationFlow()`:
 *   1. Generate PKCE verifier + challenge.
 *   2. Bind a temp HTTP server to localhost on a free port (port 0 → OS picks).
 *   3. Open the user's browser to /oauth/authorize with redirect_uri pointing
 *      at the temp server.
 *   4. Receive ?code=...&state=... on the temp endpoint, verify state, close.
 *   5. POST /oauth/token with code + code_verifier. Get access + refresh tokens.
 *   6. Persist via auth.saveTokens().
 *
 * On `refreshTokens()`:
 *   - POST /oauth/token with grant_type=refresh_token. Get the new pair.
 *   - Save them. Caller passes the OLD refresh_token and gets the new pair.
 *
 * Loopback security model (per RFC 8252):
 *   - The OAuth provider on vibe-marketing accepts http://127.0.0.1/* as
 *     a registered redirect_uri (we configured this in migration 0006).
 *   - We bind to 127.0.0.1 explicitly so only the local user can hit the
 *     callback. The PKCE verifier is the proof-of-possession.
 *   - The `state` value is a fresh random string per flow, verified on
 *     callback to defend against CSRF.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { platform } from 'node:os';
import { CLIENT_ID, REQUESTED_SCOPES, getBaseUrl } from './config.js';
import { saveTokens, type StoredTokens } from './auth.js';
import { log } from './index.js';

interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/**
 * Open the user's default browser to a URL.
 * Cross-platform via OS-specific commands (no extra dependency).
 */
function openBrowser(url: string): void {
  const target = process.env['VIBE_MARKETING_BROWSER_CMD'];
  if (target) {
    spawn(target, [url], { stdio: 'ignore', detached: true }).unref();
    return;
  }
  const p = platform();
  if (p === 'darwin') {
    spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
  } else if (p === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref();
  } else {
    // Linux / BSD — xdg-open is the standard.
    spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref();
  }
}

/** Render a tiny HTML page shown to the user after the redirect. */
function renderCallbackHtml(ok: boolean, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${
    ok ? 'Connected' : 'Sign-in error'
  }</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:440px;margin:80px auto;padding:0 20px;color:#111;line-height:1.5}
  h1{font-size:20px;margin:0 0 10px}
  p{color:#555}
  .ok{color:#0f6b35}
  .err{color:#b91c1c}
</style></head><body>
<h1 class="${ok ? 'ok' : 'err'}">${ok ? '✓ Connected to Vibe Marketing' : '✗ Sign-in error'}</h1>
<p>${message}</p>
${ok ? '<p>You can close this tab and return to your terminal.</p>' : ''}
</body></html>`;
}

/**
 * Run the full browser-based OAuth flow. Resolves to fresh tokens.
 *
 * `timeoutMs` is how long we'll wait for the user to complete the consent
 * screen. Defaults to 5 minutes. If they walk away, we close the temp
 * server cleanly and reject.
 */
export async function runAuthorizationFlow(
  opts: { timeoutMs?: number } = {},
): Promise<StoredTokens> {
  const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
  const baseUrl = getBaseUrl();
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(16).toString('base64url');

  // ---- Bind temp HTTP server ---------------------------------------------
  const { server, redirectUri, codePromise } = await startCallbackServer(state);

  try {
    // ---- Open browser to /oauth/authorize -------------------------------
    const authorizeUrl = new URL('/api/oauth/authorize', baseUrl);
    authorizeUrl.searchParams.set('client_id', CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('scope', REQUESTED_SCOPES.join(' '));
    authorizeUrl.searchParams.set('state', state);
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');

    log('info', 'opening browser for Vibe Marketing consent', { url: authorizeUrl.toString() });

    // Print to stderr so users running the MCP standalone see it.
    process.stderr.write(
      `\nIf your browser didn't open automatically, paste this URL:\n  ${authorizeUrl.toString()}\n\n`,
    );

    openBrowser(authorizeUrl.toString());

    // ---- Wait for the redirect with timeout -----------------------------
    const code = await Promise.race([
      codePromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('OAuth consent timed out (5 min)')), timeoutMs),
      ),
    ]);

    // ---- Exchange code for tokens ---------------------------------------
    const tokens = await exchangeCodeForTokens({ code, verifier, redirectUri });
    await saveTokens(tokens);
    log('info', 'OAuth flow complete; tokens saved');
    return tokens;
  } finally {
    server.close();
  }
}

interface CallbackServerHandle {
  server: Server;
  redirectUri: string;
  codePromise: Promise<string>;
}

function startCallbackServer(expectedState: string): Promise<CallbackServerHandle> {
  return new Promise((resolveOuter, rejectOuter) => {
    let onCode: (code: string) => void;
    let onError: (e: Error) => void;
    const codePromise = new Promise<string>((res, rej) => {
      onCode = res;
      onError = rej;
    });

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (!req.url) {
        res.writeHead(400).end();
        return;
      }
      // Only the /callback path counts; ignore favicon, etc.
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderCallbackHtml(false, 'Unknown path on the local callback server.'));
        return;
      }
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');
      const errorDescription = url.searchParams.get('error_description');

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderCallbackHtml(false, `${error}: ${errorDescription ?? 'sign-in failed'}`));
        onError(new Error(`OAuth error: ${error} — ${errorDescription ?? ''}`));
        return;
      }
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderCallbackHtml(false, 'Authorization response did not include a code.'));
        onError(new Error('OAuth callback missing ?code='));
        return;
      }
      if (state !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderCallbackHtml(false, 'CSRF check failed: state mismatch.'));
        onError(new Error('OAuth callback state mismatch — possible CSRF'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderCallbackHtml(true, 'Authorization complete.'));
      onCode(code);
    });

    server.on('error', (e) => rejectOuter(e));

    // Bind to 127.0.0.1 on a free port (0). After listen, read the assigned port.
    // We use `localhost` (not `127.0.0.1`) in the redirect_uri because some
    // browsers/environments visibly convert 127.0.0.1 → localhost when handling
    // OAuth redirects, which then mismatches the literal value the server
    // stored against the auth_code. The server's loopback matcher accepts
    // both — using `localhost` from the start sidesteps any rewriting.
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        rejectOuter(new Error('failed to read callback server port'));
        return;
      }
      const redirectUri = `http://localhost:${addr.port}/callback`;
      resolveOuter({ server, redirectUri, codePromise });
    });
  });
}

async function exchangeCodeForTokens(args: {
  code: string;
  verifier: string;
  redirectUri: string;
}): Promise<StoredTokens> {
  const baseUrl = getBaseUrl();
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    code: args.code,
    code_verifier: args.verifier,
    redirect_uri: args.redirectUri,
  });
  const res = await fetch(`${baseUrl}/api/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(
      `token exchange failed: ${json['error'] ?? res.status} — ${json['error_description'] ?? ''}`,
    );
  }
  const t = json as unknown as TokenResponse;
  const now = Date.now();
  return {
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: now + t.expires_in * 1000,
    scope: t.scope,
    grantedAt: now,
  };
}

/**
 * Exchange a refresh_token for a new access + refresh pair.
 * Saves the new tokens automatically and returns them.
 *
 * On failure (the most common cause: the refresh was revoked from
 * /settings → Connected Apps), throws — caller should clear stored tokens
 * and trigger runAuthorizationFlow() again.
 */
export async function refreshTokens(currentRefreshToken: string): Promise<StoredTokens> {
  const baseUrl = getBaseUrl();
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: CLIENT_ID,
    refresh_token: currentRefreshToken,
  });
  const res = await fetch(`${baseUrl}/api/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(
      `refresh failed: ${json['error'] ?? res.status} — ${json['error_description'] ?? ''}`,
    );
  }
  const t = json as unknown as TokenResponse;
  const now = Date.now();
  const tokens: StoredTokens = {
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: now + t.expires_in * 1000,
    scope: t.scope,
    grantedAt: now,
  };
  await saveTokens(tokens);
  return tokens;
}
