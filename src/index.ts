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
            'Verify the Vibe Marketing MCP server is reachable. Returns the configured base URL and the MCP package version. No auth required. Use this if Claude reports that vibemarketing tools may be unavailable, before assuming a deeper failure.',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        },
      ],
    };
  });

  // ---- CallTool: actually invoke a tool by name ---------------------------
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name } = request.params;

    if (name === 'ping') {
      const baseUrl = getBaseUrl();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                package: PACKAGE_NAME,
                version: PACKAGE_VERSION,
                baseUrl,
                timestamp: new Date().toISOString(),
              },
              null,
              2,
            ),
          },
        ],
      };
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
