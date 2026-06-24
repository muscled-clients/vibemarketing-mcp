#!/usr/bin/env node
/**
 * @unpuzzle/vibemarketing-mcp — MCP server for Vibe Marketing.
 *
 * Plan: vibe-marketing/logs/2026-06-10/1-0326PM-Vibemarketing-MCP-OAuth-Plan.md
 *
 * Phase 2 · Chunk 1: package skeleton.
 *   - Boots the MCP server over stdio.
 *   - Registers a single `ping` tool so Claude Code / Claude Desktop can
 *     verify the server is reachable.
 *   - No auth, no tools that touch the API. Those land in chunks 2-4.
 *
 * Usage (via Claude Code, once published):
 *   claude mcp add vibemarketing-mcp
 *
 * Usage (local development, this repo):
 *   npm run build && node dist/index.js
 *
 * Stdio transport is the standard for local MCP servers — the MCP host
 * (Claude Code etc.) spawns this process and talks to it over stdin/stdout.
 * Any logging MUST go to stderr — anything written to stdout corrupts the
 * MCP framing.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { PACKAGE_NAME, PACKAGE_VERSION, getBaseUrl } from './config.js';
import { apiFetch } from './api.js';
import { clearTokens, loadTokens, authFilePath } from './auth.js';
import { runAuthorizationFlow } from './oauth.js';
import { WRITE_TOOLS } from './tools/write.js';
import { READ_TOOLS } from './tools/read.js';

/**
 * Stderr logger — stdout is reserved for MCP protocol frames.
 * Use this everywhere instead of console.log.
 */
export function log(level: 'info' | 'warn' | 'error', message: string, extra?: unknown): void {
  const ts = new Date().toISOString();
  const line = extra !== undefined
    ? `[${ts}] ${level} ${message} ${JSON.stringify(extra)}`
    : `[${ts}] ${level} ${message}`;
  process.stderr.write(line + '\n');
}

/**
 * Build the standard MCP success result with a single JSON-text content block.
 * Used by every tool that returns structured data.
 */
function textResult(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

/**
 * Build the standard MCP error result. Catches turn a thrown error into a
 * useful message Claude can show the user. Specific error subclasses carry
 * actionable instructions in their .message — we surface those.
 */
function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  // Include the class name so Claude knows whether to e.g. suggest reconnect.
  const errorName = err instanceof Error ? err.name : 'Error';
  log('error', 'tool call failed', { name: errorName, message });
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: `${errorName}: ${message}`,
      },
    ],
  };
}

async function main(): Promise<void> {
  const server = new Server(
    {
      name: PACKAGE_NAME,
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  // ---- ListTools: declare what tools we expose ----------------------------
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'ping',
          description:
            'Verify the Vibe Marketing MCP server is reachable. Returns the configured base URL and the MCP package version. No auth required. Use this if you suspect connectivity issues before assuming a deeper failure.',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: 'connect',
          description:
            "Explicitly start the Vibe Marketing sign-in flow. This opens the user's browser to the consent screen. Use this when the user says something like 'connect to vibe marketing' or after `disconnect`. Most other tools will trigger this automatically if not already connected, so you usually don't need to call it directly.",
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: 'disconnect',
          description:
            "Forget the locally stored Vibe Marketing tokens. The user will be prompted to consent again on the next API-using tool call. This does NOT revoke the grant server-side — to fully revoke, the user must use Settings → Connected Apps on vibemarketing.to. Use this when the user says 'log out', 'disconnect', or 'forget my credentials'.",
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
        {
          name: 'whoami',
          description:
            'Return info about the active Vibe Marketing connection: workspace, granted scopes, when the connection was made, when it was last used. Triggers the consent flow if not connected. Useful when the user asks "am I connected" or "which workspace am I using".',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
        // ---- Write tools (Chunk 3) — create/approve/schedule/reject drafts.
        ...WRITE_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
        // ---- Read tools (Chunk 4) — list/get/calendar/notifications.
        ...READ_TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      ],
    };
  });

  // ---- CallTool: actually invoke a tool by name ---------------------------
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name } = request.params;

    try {
      if (name === 'ping') {
        return textResult({
          ok: true,
          package: PACKAGE_NAME,
          version: PACKAGE_VERSION,
          baseUrl: getBaseUrl(),
          timestamp: new Date().toISOString(),
        });
      }

      if (name === 'connect') {
        const existing = await loadTokens();
        if (existing) {
          return textResult({
            ok: true,
            alreadyConnected: true,
            message: 'Already connected to Vibe Marketing. Use the `disconnect` tool to forget.',
            authFile: authFilePath(),
          });
        }
        const tokens = await runAuthorizationFlow();
        return textResult({
          ok: true,
          message: 'Successfully connected to Vibe Marketing.',
          baseUrl: getBaseUrl(),
          scope: tokens.scope,
          authFile: authFilePath(),
        });
      }

      if (name === 'disconnect') {
        const existing = await loadTokens();
        if (!existing) {
          return textResult({
            ok: true,
            wasConnected: false,
            message: 'No stored tokens — nothing to disconnect.',
          });
        }
        await clearTokens();
        return textResult({
          ok: true,
          wasConnected: true,
          message:
            'Local Vibe Marketing tokens cleared. To fully revoke the grant on the server, ' +
            'go to vibemarketing.to/settings?tab=connected-apps.',
        });
      }

      if (name === 'whoami') {
        // The /api/oauth/grants endpoint returns ALL active grants for this
        // user+workspace; ours will be the only one when called via this MCP.
        // The bearer token we send identifies which grant is "ours" — but the
        // simpler probe is to just take the first grant whose clientId matches.
        const data = await apiFetch<{
          grants: Array<{
            grantId: string;
            clientId: string;
            clientDisplayName: string;
            scopes: string[];
            grantedAt: string;
            lastUsedAt: string | null;
            expiresAt: string;
          }>;
        }>('/api/oauth/grants');
        // Find the grant for this MCP. There should be exactly one if all is well.
        const me = data.grants.find((g) => g.clientId === 'vibemarketing-mcp') ?? data.grants[0];
        if (!me) {
          return textResult({
            ok: false,
            message: 'No active grants found. Try `disconnect` then `connect` again.',
          });
        }
        return textResult({
          ok: true,
          connected: true,
          baseUrl: getBaseUrl(),
          clientDisplayName: me.clientDisplayName,
          grantedAt: me.grantedAt,
          lastUsedAt: me.lastUsedAt,
          scopes: me.scopes,
        });
      }

      // ---- Write tools (Chunk 3) dispatch ---------------------------------
      const writeTool = WRITE_TOOLS.find((t) => t.name === name);
      if (writeTool) {
        const result = await writeTool.handler(request.params.arguments ?? {});
        return textResult(result);
      }

      // ---- Read tools (Chunk 4) dispatch ----------------------------------
      const readTool = READ_TOOLS.find((t) => t.name === name);
      if (readTool) {
        const result = await readTool.handler(request.params.arguments ?? {});
        return textResult(result);
      }

      // Unknown tool — surface a clear error rather than throwing.
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Unknown tool: "${name}". This is a bug in the MCP server or the host called a tool that wasn't registered.`,
          },
        ],
      };
    } catch (e) {
      return errorResult(e);
    }
  });

  // ---- Connect stdio transport -------------------------------------------
  const transport = new StdioServerTransport();
  await server.connect(transport);

  log('info', `${PACKAGE_NAME}@${PACKAGE_VERSION} connected over stdio`, {
    baseUrl: getBaseUrl(),
  });
}

main().catch((err) => {
  log('error', 'fatal error in MCP server', {
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
  process.exit(1);
});
