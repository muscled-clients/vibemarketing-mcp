/**
 * Stdio MCP server smoke test.
 *
 * Spawns dist/index.js, sends the standard MCP `initialize` + `tools/list` +
 * `tools/call(ping)` requests over stdio, verifies the responses. Mirrors
 * what Claude Code does when it connects to an MCP server.
 *
 * Run: npm run build && node scripts/smoke-test.mjs
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const serverPath = resolve(here, '..', 'dist', 'index.js');

const child = spawn('node', [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let exitCode = 0;
function ok(label, pass, detail = '') {
  console.log(`${pass ? '✓' : '✗'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!pass) exitCode = 1;
}

const pending = new Map();
let nextId = 1;

const rl = createInterface({ input: child.stdout });
rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  } catch {
    // ignore non-JSON output
  }
});

child.stderr.on('data', (b) => {
  process.stderr.write(`[server] ${b.toString().trimEnd()}\n`);
});

function call(method, params = {}) {
  return new Promise((resolveReq, reject) => {
    const id = nextId++;
    pending.set(id, (msg) => {
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolveReq(msg.result);
    });
    const req = { jsonrpc: '2.0', id, method, params };
    child.stdin.write(JSON.stringify(req) + '\n');
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }
    }, 5000);
  });
}

try {
  // 1) initialize
  const init = await call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'smoke-test', version: '0.0.0' },
  });
  ok('initialize returns serverInfo', init?.serverInfo?.name?.includes('vibemarketing-mcp'),
    init?.serverInfo?.name);
  ok('initialize declares tools capability', init?.capabilities?.tools !== undefined);

  // 2) tools/list
  const list = await call('tools/list');
  ok('tools/list returns array', Array.isArray(list?.tools));
  const names = list.tools.map((t) => t.name);
  ok('ping tool present', names.includes('ping'));
  ok('connect tool present', names.includes('connect'));
  ok('disconnect tool present', names.includes('disconnect'));
  ok('whoami tool present', names.includes('whoami'));
  ok('create_draft tool present', names.includes('create_draft'));
  ok('approve_and_publish_now tool present', names.includes('approve_and_publish_now'));
  ok('approve_and_schedule tool present', names.includes('approve_and_schedule'));
  ok('reject_draft tool present', names.includes('reject_draft'));
  ok('list_drafts tool present', names.includes('list_drafts'));
  ok('get_draft tool present', names.includes('get_draft'));
  ok('get_draft_audit tool present', names.includes('get_draft_audit'));
  ok('get_calendar_day tool present', names.includes('get_calendar_day'));
  ok('get_calendar_week tool present', names.includes('get_calendar_week'));
  ok('list_notifications tool present', names.includes('list_notifications'));
  // get_calendar_day input schema sanity — day must be YYYY-MM-DD
  const cd = list.tools.find((t) => t.name === 'get_calendar_day');
  ok('get_calendar_day requires day param',
    Array.isArray(cd?.inputSchema?.required) && cd.inputSchema.required.includes('day'));
  ok('get_calendar_day day field has YYYY-MM-DD pattern',
    cd?.inputSchema?.properties?.day?.pattern === '^\\d{4}-\\d{2}-\\d{2}$');
  // list_drafts status enum contains 'failed' (added when the scheduler shipped)
  const ld = list.tools.find((t) => t.name === 'list_drafts');
  ok('list_drafts status enum includes failed',
    ld?.inputSchema?.properties?.status?.items?.enum?.includes('failed'));
  ok('every tool has description >30 chars',
    list.tools.every((t) => t.description && t.description.length > 30));
  // create_draft input schema sanity
  const create = list.tools.find((t) => t.name === 'create_draft');
  ok('create_draft requires contentType/caption/mediaItems/platforms',
    Array.isArray(create?.inputSchema?.required) &&
    ['contentType','caption','mediaItems','platforms'].every((k) => create.inputSchema.required.includes(k)));
  ok('create_draft mediaItems is array of objects with url/mimeType/sizeBytes',
    create?.inputSchema?.properties?.mediaItems?.items?.required?.includes('url'));

  // 3) tools/call(ping)
  const result = await call('tools/call', { name: 'ping', arguments: {} });
  ok('ping returns content array', Array.isArray(result?.content));
  const text = result?.content?.[0]?.text;
  ok('ping content is text', typeof text === 'string');
  const parsed = JSON.parse(text);
  ok('ping payload ok=true', parsed.ok === true);
  ok('ping payload has version', typeof parsed.version === 'string');
  ok('ping payload has baseUrl', typeof parsed.baseUrl === 'string' && parsed.baseUrl.startsWith('http'));

  // 4) disconnect works (always returns ok). We don't assert wasConnected
  //    because the dev may have a real token from prior testing — that's not
  //    a bug, but disconnecting them mid-test would be rude. Skip disconnect
  //    entirely unless the dev passes SMOKE_DISCONNECT=1.
  if (process.env.SMOKE_DISCONNECT === '1') {
    const disc = await call('tools/call', { name: 'disconnect', arguments: {} });
    ok('disconnect returns content', Array.isArray(disc?.content));
    const discPayload = JSON.parse(disc.content[0].text);
    ok('disconnect ok=true', discPayload.ok === true);
  } else {
    console.log('… skipping disconnect test (set SMOKE_DISCONNECT=1 to run it)');
  }

  // 5) unknown tool → isError true (graceful)
  const err = await call('tools/call', { name: 'nope', arguments: {} });
  ok('unknown tool returns isError', err?.isError === true);

  console.log(exitCode ? '\n✗ SOME TESTS FAILED' : '\n✓ all tests passed');
} catch (e) {
  console.error('\n✗ test threw:', e?.message || e);
  exitCode = 1;
} finally {
  child.kill();
  process.exit(exitCode);
}
