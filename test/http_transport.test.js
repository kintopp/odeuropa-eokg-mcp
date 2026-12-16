// Streamable HTTP entry (src/http.js) over raw fetch, against a stub SPARQL backend.
// Raw fetch on purpose: the SDK client cannot speak the 2026-07-28 wire.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { ROOT } from './helpers.js';
import { startStubServer, bindings } from './stub-backend.js';

const HTTP_ENTRY = join(ROOT, 'src', 'http.js');
const MODERN = '2026-07-28';
const LEGACY = '2025-06-18';
const SMELL = 'http://data.odeuropa.eu/smell/7e932a9d-fcd7-5192-a678-ae760d6306ad';
const TOOL_COUNT = 10;

let stub;
let stubDelayMs = 2000;
const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  // Unref'd: a long delay must not hold the test process open after the test has ended.
  const slow = async () => {
    await new Promise((resolve) => { setTimeout(resolve, stubDelayMs).unref(); });
    return { body: bindings([]) };
  };
  stub = await startStubServer({ smell_core: slow, smell_excerpts: slow, smell_roles: slow });
});

after(async () => {
  for (const child of children) child.kill('SIGKILL');
  await stub?.close();
});

const NO_POLICY_ENV = { RAILWAY_PUBLIC_DOMAIN: '', MCP_ALLOWED_ORIGINS: '', MCP_ALLOWED_HOSTS: '', MCP_BIND_HOST: '' };

// Spawns src/http.js on a free port and resolves once it prints its listening line.
async function boot(env = {}) {
  const child = spawn(process.execPath, [HTTP_ENTRY], {
    cwd: ROOT,
    // The shell's policy settings are blanked, so `railway run npm test` tests a local run.
    env: { ...process.env, ...NO_POLICY_ENV, PORT: '0', EOKG_SPARQL_ENDPOINT: stub.url, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.add(child);
  let stderr = '';
  const exited = once(child, 'exit');
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start in 10 s; stderr: ${stderr}`)), 10_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      const m = /listening on (http:\/\/\S+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    child.on('exit', () => { clearTimeout(timer); reject(new Error(`server exited early; stderr: ${stderr}`)); });
  });
  return {
    url,
    mcp: `${url}/mcp`,
    child,
    stderr: () => stderr,
    exited: exited.then(([code]) => code),
    stop: async () => { child.kill('SIGKILL'); await exited; },
  };
}

async function withServer(env, fn) {
  const server = await boot(env);
  try { return await fn(server); } finally { await server.stop(); }
}

function parseBody(text) {
  try { return JSON.parse(text.replace(/^event:.*\ndata: /m, '')); } catch { return null; }
}

async function post(server, headers, body, extra = {}) {
  const res = await fetch(server.mcp, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
    ...extra,
  });
  const text = await res.text();
  return { status: res.status, contentType: res.headers.get('content-type'), headers: res.headers, body: parseBody(text) };
}

const envelope = () => ({
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'http-transport-test', version: '0.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
});

const modernHeaders = (method, name) => ({
  'mcp-protocol-version': MODERN, 'mcp-method': method, ...(name && { 'mcp-name': name }),
});
const modernList = (server) => post(server, modernHeaders('tools/list'),
  { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } });
const modernCall = (server, name, args, extra) => post(server, modernHeaders('tools/call', name),
  { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: envelope() } }, extra);
const legacyHeaders = { 'mcp-protocol-version': LEGACY };
const legacyCall = (server, name, args) => post(server, legacyHeaders,
  { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
const getSmell = { id: SMELL };

test('2025 wire: initialize, tools/list and a tool call work statelessly', async () => {
  await withServer({}, async (server) => {
    const init = await post(server, {}, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: 't', version: '0' } },
    });
    assert.equal(init.status, 200);
    assert.equal(init.body?.result?.serverInfo?.name, 'odeuropa-eokg-mcp');

    const list = await post(server, legacyHeaders, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(list.body?.result?.tools?.length, TOOL_COUNT);

    const call = await legacyCall(server, 'eokg_list_datasets', {});
    assert.equal(call.status, 200);
    assert.notEqual(call.body?.result?.isError, true, JSON.stringify(call.body));
    assert.ok(call.body?.result?.structuredContent, 'tool result carries structuredContent');
  });
});

test('2026-07-28 wire: server/discover and enveloped tools/list answer as JSON', async () => {
  await withServer({}, async (server) => {
    const discover = await post(server, { 'mcp-protocol-version': MODERN, 'mcp-method': 'server/discover' }, {
      jsonrpc: '2.0', id: 1, method: 'server/discover',
      params: { supportedVersions: [MODERN], _meta: envelope() },
    });
    assert.equal(discover.status, 200);
    assert.ok(discover.body?.result?.supportedVersions?.includes(MODERN));

    const list = await modernList(server);
    assert.equal(list.status, 200);
    assert.match(list.contentType, /^application\/json/);
    assert.equal(list.body?.result?.tools?.length, TOOL_COUNT);
  });
});

// Failure modes:
// - tools/list, server/discover, resources/list or the viewer page carries no hint, the SDK's
//   0 ms private default, or one longer than an hour (strict schemas turn a stale list into errors);
// - a tool result carries a cache hint;
// - a 2025 response carries ttlMs or cacheScope, which only the 2026 codec may add.
test('2026-07-28 wire: lists, discovery and the viewer page are cacheable for an hour, public', async () => {
  const HOUR = { ttlMs: 3_600_000, cacheScope: 'public' };
  const hint = (r) => ({ ttlMs: r.body?.result?.ttlMs, cacheScope: r.body?.result?.cacheScope });
  await withServer({}, async (server) => {
    const modern = (method, params = {}, name) => post(server, modernHeaders(method, name),
      { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: envelope() } });
    assert.deepEqual(hint(await modernList(server)), HOUR, 'tools/list');
    assert.deepEqual(hint(await modern('server/discover', { supportedVersions: [MODERN] })), HOUR, 'server/discover');
    const resources = await modern('resources/list');
    assert.deepEqual(hint(resources), HOUR, 'resources/list');
    const uri = 'ui://odeuropa/image-viewer.html';
    assert.ok(resources.body?.result?.resources?.some((r) => r.uri === uri), JSON.stringify(resources.body));
    const page = await modern('resources/read', { uri }, uri);
    assert.match(page.body?.result?.contents?.[0]?.text ?? '', /<html/i);
    assert.deepEqual(hint(page), HOUR, 'the viewer page');
    const call = await modernCall(server, 'eokg_list_datasets', {});
    assert.notEqual(call.body?.result?.isError, true, JSON.stringify(call.body));
    assert.ok(!('ttlMs' in call.body.result) && !('cacheScope' in call.body.result), 'tools/call carries no hint');
  });
});

test('2025 wire: no response carries a cache hint', async () => {
  const legacy = (server, method, params = {}) => post(server, { 'mcp-protocol-version': '2025-11-25' },
    { jsonrpc: '2.0', id: 1, method, params });
  await withServer({}, async (server) => {
    const responses = {
      'tools/list': await legacy(server, 'tools/list'),
      'resources/list': await legacy(server, 'resources/list'),
      'resources/read': await legacy(server, 'resources/read', { uri: 'ui://odeuropa/image-viewer.html' }),
      'tools/call': await legacy(server, 'tools/call', { name: 'eokg_list_datasets', arguments: {} }),
    };
    for (const [method, r] of Object.entries(responses)) {
      assert.ok(r.body?.result, `${method}: ${JSON.stringify(r.body)}`);
      assert.ok(!('ttlMs' in r.body.result) && !('cacheScope' in r.body.result), `${method} carries a hint`);
    }
  });
});

test('GET /mcp is 405 and carries X-Accel-Buffering', async () => {
  await withServer({}, async (server) => {
    const res = await fetch(server.mcp);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
  });
});

test('a browser GET /mcp gets the static landing page; other GETs stay 405, and both vary on Accept', async () => {
  await withServer({}, async (server) => {
    const page = await fetch(server.mcp, { headers: { accept: 'text/html,application/xhtml+xml' } });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    const html = await page.text();
    assert.ok(html.includes('not meant to be opened in a web browser'), 'the page says what the URL is for');
    assert.ok(html.includes('https://github.com/kintopp/odeuropa-eokg-mcp#installation'), 'it links the install guide');
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff', 'the only HTML response is not sniffed');
    assert.match(page.headers.get('vary') ?? '', /\bAccept\b/);

    const plain = await fetch(server.mcp, { headers: { accept: 'application/json, text/event-stream' } });
    assert.equal(plain.status, 405);
    assert.match(plain.headers.get('vary') ?? '', /\bAccept\b/, 'the 405 varies on Accept');

    const withOrigin = await fetch(server.mcp, { headers: { accept: 'text/html', origin: 'https://claude.ai' } });
    assert.equal(withOrigin.status, 200);
    const vary = withOrigin.headers.get('vary') ?? '';
    assert.ok(/\bOrigin\b/.test(vary) && /\bAccept\b/.test(vary), `Vary keeps both: ${vary}`);

    assert.notEqual((await fetch(server.mcp, { method: 'POST', headers: { accept: 'text/html' } })).status, 200,
      'only GET gets the page');
  });
});

test('every route sends nosniff and HSTS without includeSubDomains', async () => {
  await withServer({}, async (server) => {
    const targets = [server.mcp, `${server.url}/health`, `${server.url}/nope`];
    for (const target of targets) {
      const res = await fetch(target, { headers: { accept: 'application/json' } });
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', target);
      assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000', target);
    }
    assert.match(await rawRequest(server, '//%'), /\r\nx-content-type-options: nosniff\r\n/i, 'the 400 too');
  });
});

const logLines = (server) => server.stderr().split('\n').flatMap((l) => {
  try { return [JSON.parse(l)]; } catch { return []; }
});

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v || Date.now() > end) return v;
    await sleep(25);
  }
}

test('EOKG_LOG names a 2026-07-28 client on its tool line, capability names only', async () => {
  stubDelayMs = 0;
  await withServer({ EOKG_LOG: '1' }, async (server) => {
    await post(server, modernHeaders('tools/call', 'eokg_list_datasets'), {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name: 'eokg_list_datasets', arguments: {},
        _meta: {
          ...envelope(),
          'io.modelcontextprotocol/clientCapabilities': {
            sampling: { secretValue: 'CAPVALUE' },
            extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['EXTVALUE'] } },
          },
        },
      },
    });
    const line = await waitFor(() => logLines(server).find((l) => l.tool === 'eokg_list_datasets'));
    assert.equal(line?.client, 'http-transport-test', server.stderr());
    assert.equal(line?.client_version, '0.0.0');
    assert.equal(line?.protocol, MODERN);
    assert.deepEqual(line?.capabilities, ['sampling', 'extensions']);
    assert.deepEqual(line?.extensions, ['io.modelcontextprotocol/ui']);
    assert.ok(!/CAPVALUE|EXTVALUE/.test(server.stderr()), 'capability values never reach the log');
    assert.ok(!logLines(server).some((l) => l.message === 'initialize'), 'a modern request logs no initialize line');
  });
});

test('EOKG_LOG logs one initialize line naming a 2025 client, and none without EOKG_LOG', async () => {
  const init = {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: LEGACY, capabilities: { roots: {} }, clientInfo: { name: 'legacy-t', version: '9' } },
  };
  await withServer({ EOKG_LOG: '1' }, async (server) => {
    await post(server, {}, init);
    await legacyCall(server, 'eokg_list_datasets', {});
    const inits = () => logLines(server).filter((l) => l.message === 'initialize');
    await waitFor(() => inits().length);
    assert.equal(inits().length, 1, server.stderr());
    assert.equal(inits()[0].client, 'legacy-t');
    assert.equal(inits()[0].client_version, '9');
    assert.equal(inits()[0].protocol, LEGACY);
    assert.deepEqual(inits()[0].capabilities, ['roots']);
  });
  await withServer({}, async (server) => {
    await post(server, {}, init);
    await sleep(200);
    assert.ok(!server.stderr().includes('legacy-t'), server.stderr());
  });
});

test('POST /mcp responses carry X-Accel-Buffering: no', async () => {
  await withServer({}, async (server) => {
    const res = await modernList(server);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
  });
});

test('Origin: a foreign Origin is 403, Origin: null is not, a malformed Origin is 403', async () => {
  await withServer({}, async (server) => {
    const denied = await post(server, { ...modernHeaders('tools/list'), origin: 'https://evil.example' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('x-accel-buffering'), 'no', 'error responses are unbuffered too');
    assert.equal((await post(server, { ...modernHeaders('tools/list'), origin: 'null' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } })).status, 200);
    assert.equal((await post(server, { ...modernHeaders('tools/list'), origin: 'https://claude.ai' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } })).status, 200);
    assert.equal((await post(server, { ...modernHeaders('tools/list'), origin: 'not a url' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } })).status, 403);
  });
});

test('Origin preflight: allowed origin gets 204, a foreign one 403', async () => {
  await withServer({}, async (server) => {
    const ok = await fetch(server.mcp, { method: 'OPTIONS', headers: { origin: 'https://claude.ai' } });
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://claude.ai');
    const bad = await fetch(server.mcp, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
  });
});

// fetch() forbids overriding Host, so speak HTTP over a raw request.
async function statusWithHost(server, host, path = '/mcp') {
  const { request } = await import('node:http');
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } });
    const req = request(`${server.url}${path}`, path === '/mcp' ? {
      method: 'POST',
      headers: { ...modernHeaders('tools/list'), host, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'content-length': Buffer.byteLength(body) },
    } : { headers: { host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(path === '/mcp' ? body : undefined);
  });
}

test('Host: with MCP_ALLOWED_HOSTS set, a foreign Host is 403 and the allowed Host passes', async () => {
  await withServer({ MCP_ALLOWED_HOSTS: 'example.org' }, async (server) => {
    const status = (host) => statusWithHost(server, host);
    assert.equal(await status('evil.org'), 403);
    assert.equal(await status('example.org'), 200);
    assert.equal(await status('example.org:8443'), 200);
    assert.equal(await statusWithHost(server, 'evil.org', '/health'), 200, '/health is exempt from the Host check');
  });
});

// A local run is the DNS-rebinding case: a page can point its own name at 127.0.0.1, but the
// browser still sends that name as Host.
test('a local run listens on loopback and answers only loopback names on /mcp', async () => {
  await withServer({ RAILWAY_PUBLIC_DOMAIN: '' }, async (server) => {
    assert.match(server.stderr(), /listening on \S+ \(bound to 127\.0\.0\.1\)/);
    assert.equal(await statusWithHost(server, 'evil.example'), 403);
    assert.equal(await statusWithHost(server, 'localhost:3000'), 200);
    assert.equal(await statusWithHost(server, 'evil.example', '/health'), 200, '/health is exempt');
  });
});

test('a bind beyond loopback with no host configured turns the Host check off, with a warning', async () => {
  await withServer({ RAILWAY_PUBLIC_DOMAIN: '', MCP_BIND_HOST: '0.0.0.0' }, async (server) => {
    assert.match(server.stderr(), /\(bound to 0\.0\.0\.0\)/);
    assert.match(server.stderr(), /WARN: Host validation off/);
    assert.equal(await statusWithHost(server, 'anything.example'), 200);
  });
});

test('MCP_ALLOWED_ORIGINS=* serves a foreign Origin and its preflight, with a warning', async () => {
  await withServer({ MCP_ALLOWED_ORIGINS: '*' }, async (server) => {
    assert.match(server.stderr(), /WARN: origin validation disabled/);
    const res = await post(server, { ...modernHeaders('tools/list'), origin: 'https://evil.example' },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } });
    assert.equal(res.status, 200);
    const pre = await fetch(server.mcp, { method: 'OPTIONS', headers: {
      origin: 'https://evil.example', 'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, accept, mcp-protocol-version' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://evil.example');
  });
});

test('/health has status, server, version, commit and node', async () => {
  await withServer({}, async (server) => {
    const res = await fetch(`${server.url}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['commit', 'node', 'server', 'status', 'version']);
    assert.equal(body.status, 'ok');
    assert.equal(body.server, 'odeuropa-eokg-mcp');
  });
});

test('/.well-known/glama.json serves the Glama claim only when GLAMA_CLAIM is set', async () => {
  const path = '/.well-known/glama.json';
  await withServer({}, async (server) => {
    assert.equal((await fetch(`${server.url}${path}`)).status, 404);
  });
  await withServer({ GLAMA_CLAIM: ' glama_claim_abc-123 ', MCP_ALLOWED_HOSTS: 'mcp.example.org' }, async (server) => {
    const res = await fetch(`${server.url}${path}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(await res.json(), { $schema: 'https://glama.ai/mcp/schemas/connector.json', claim: 'glama_claim_abc-123' });
    assert.equal((await fetch(`${server.url}${path}`, { method: 'POST' })).status, 404);
  });
});

test('a malformed GLAMA_CLAIM stops the server at startup', async () => {
  await assert.rejects(boot({ GLAMA_CLAIM: 'glama_claim_x"}' }), /exited early[\s\S]*GLAMA_CLAIM is not a Glama claim token/);
});

test('unknown paths are 404', async () => {
  await withServer({}, async (server) => {
    assert.equal((await fetch(`${server.url}/nope`)).status, 404);
  });
});

// Raw socket: fetch normalises or rejects these targets before sending them.
async function rawRequest(server, target) {
  const { port } = new URL(server.url);
  const socket = connect(Number(port), '127.0.0.1');
  await once(socket, 'connect');
  socket.end(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  let data = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => { data += chunk; });
  await once(socket, 'close');
  return data;
}

test('a request target that URL cannot parse is 400 and the server keeps serving', async () => {
  await withServer({}, async (server) => {
    for (const target of ['//%', '//']) {
      assert.match(await rawRequest(server, target), /^HTTP\/1\.1 400 /, `target ${target}`);
    }
    assert.equal((await fetch(`${server.url}/health`)).status, 200);
    const list = await modernList(server);
    assert.equal(list.body?.result?.tools?.length, TOOL_COUNT);
    assert.equal(server.child.exitCode, null, server.stderr());
  });
});

test('a body over 1 MiB is 413', async () => {
  await withServer({}, async (server) => {
    const res = await post(server, modernHeaders('tools/list'),
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(1_500_000) } });
    assert.equal(res.status, 413);
  });
});

test('a compressed body is 415 and is never decoded', async () => {
  await withServer({}, async (server) => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: envelope() } };
    for (const encoding of ['gzip', 'br', 'deflate, gzip']) {
      const res = await post(server, { ...modernHeaders('tools/list'), 'content-encoding': encoding }, body);
      assert.equal(res.status, 415, encoding);
      assert.deepEqual(res.body, { error: 'Compressed request bodies are not accepted' });
    }
    const plain = await post(server, { ...modernHeaders('tools/list'), 'content-encoding': 'identity' }, body);
    assert.equal(plain.status, 200);
  });
});

test('response guard: a slow 2026-07-28 call is cut with 504 JSON', async () => {
  stubDelayMs = 2000;
  await withServer({ EOKG_HTTP_RESPONSE_TIMEOUT_MS: '300' }, async (server) => {
    const started = Date.now();
    const res = await modernCall(server, 'eokg_get_smell', getSmell);
    assert.equal(res.status, 504, `content-type: ${res.contentType}`);
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
    assert.deepEqual(res.body, { error: 'Request timeout' });
  });
});

test('response guard: a slow 2025 SSE answer is cut and the stream ends', async () => {
  stubDelayMs = 2000;
  await withServer({ EOKG_HTTP_RESPONSE_TIMEOUT_MS: '300' }, async (server) => {
    const started = Date.now();
    const res = await fetch(server.mcp, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...legacyHeaders },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'eokg_get_smell', arguments: getSmell } }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const reader = res.body.getReader();
    // A destroyed socket surfaces as a read error: still the end of the stream.
    await (async () => { for (;;) { const { done } = await reader.read(); if (done) return; } })().catch(() => {});
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  });
});

test('a 2025 SSE answer commits its headers while the tool is still running', async () => {
  stubDelayMs = 1500;
  await withServer({}, async (server) => {
    const started = Date.now();
    const res = await fetch(server.mcp, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...legacyHeaders },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'eokg_get_smell', arguments: getSmell } }),
    });
    assert.ok(Date.now() - started < 1000, `headers took ${Date.now() - started} ms`);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    assert.equal(parseBody(await res.text())?.id, 2);
  });
});

test('response guard: a tool finishing after the 504 leaves the server healthy', async () => {
  stubDelayMs = 500;
  await withServer({ EOKG_HTTP_RESPONSE_TIMEOUT_MS: '200' }, async (server) => {
    assert.equal((await modernCall(server, 'eokg_get_smell', getSmell)).status, 504);
    await sleep(700);
    assert.equal(server.child.exitCode, null, server.stderr());
    assert.equal((await fetch(`${server.url}/health`)).status, 200);
    assert.doesNotMatch(server.stderr(), /ERR_HTTP_HEADERS_SENT|unhandled/);
  });
});

test('a chunked body over 1 MiB is refused without being buffered', async () => {
  await withServer({}, async (server) => {
    const { request } = await import('node:http');
    const outcome = await new Promise((resolve) => {
      const req = request(server.mcp, {
        method: 'POST',
        headers: { ...modernHeaders('tools/list'), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', (err) => resolve(err.code));
      const chunk = Buffer.alloc(64 * 1024, 'x');
      let sent = 0;
      const pump = () => {
        while (sent < 1_100_000) {
          sent += chunk.length;
          if (!req.write(chunk)) { req.once('drain', pump); return; }
        }
        req.end();
      };
      pump();
    });
    assert.equal(outcome, 413);
    assert.equal((await fetch(`${server.url}/health`)).status, 200);
  });
});

// The server advertises listChanged: false, so a listen stream has nothing to wait for. If that
// changes, streams stay open until dropped: add a test that the SDK's cap of 1024 is not hit.
test('subscriptions/listen is acknowledged and the stream ends at once', async () => {
  await withServer({}, async (server) => {
    const res = await fetch(server.mcp, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...modernHeaders('subscriptions/listen') },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscriptions/listen',
        params: { notifications: { toolsListChanged: true }, _meta: envelope() } }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /notifications\/subscriptions\/acknowledged/);
  });
});

test('dropped 2025 SSE calls reach the SDK and free their SPARQL slots', { timeout: 30_000 }, async () => {
  stubDelayMs = 20_000;
  await withServer({}, async (server) => {
    const dropped = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee'].map(async (prefix) => {
      const ctl = new AbortController();
      const res = await fetch(server.mcp, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...legacyHeaders },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
          name: 'eokg_get_smell', arguments: { id: `http://data.odeuropa.eu/smell/${prefix}-fcd7-5192-a678-ae760d6306ad` } } }),
        signal: ctl.signal,
      });
      await sleep(250);
      ctl.abort();
      await res.body.cancel().catch(() => {});
    });
    await Promise.all(dropped);
    await sleep(100);
    stubDelayMs = 0;
    const started = Date.now();
    const probe = await modernCall(server, 'eokg_get_smell', getSmell);
    assert.equal(probe.status, 200);
    assert.ok(Date.now() - started < 5000, `probe queued behind dropped calls for ${Date.now() - started} ms`);
  });
});

test('a body finishing after the 504 does not leave its tool running', { timeout: 30_000 }, async () => {
  stubDelayMs = 20_000;
  await withServer({ EOKG_HTTP_RESPONSE_TIMEOUT_MS: '300', EOKG_HTTP_MAX_INFLIGHT: '50' }, async (server) => {
    const { request } = await import('node:http');
    const late = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee'].map((prefix) => new Promise((resolve, reject) => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
        name: 'eokg_get_smell', arguments: { id: `http://data.odeuropa.eu/smell/${prefix}-fcd7-5192-a678-ae760d6306ad` } } });
      const req = request(server.mcp, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...legacyHeaders, 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        res.resume();
        req.end(body.slice(1));
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.write(body[0]);
    }));
    assert.deepEqual(await Promise.all(late), [504, 504, 504, 504, 504]);
    await sleep(300);
    stubDelayMs = 0;
    assert.equal((await modernCall(server, 'eokg_get_smell', getSmell)).status, 200, server.stderr());
    assert.equal(server.child.exitCode, null, server.stderr());
    assert.doesNotMatch(server.stderr(), /unhandled/);
  });
});

test('a client dropping mid-body is not logged as a failure, a real request failure is', async () => {
  // With the Host check off, so the unparseable Host below reaches the Request instead of a 403.
  await withServer({ RAILWAY_PUBLIC_DOMAIN: '', MCP_BIND_HOST: '0.0.0.0' }, async (server) => {
    const { port } = new URL(server.url);
    const dropped = connect(Number(port), '127.0.0.1');
    await once(dropped, 'connect');
    dropped.write('POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"json');
    await sleep(100);
    dropped.destroy();
    await sleep(200);
    assert.doesNotMatch(server.stderr(), /request failed/);

    // A Host that URL rejects fails while the Request is built.
    const bad = connect(Number(port), '127.0.0.1');
    await once(bad, 'connect');
    bad.end('POST /mcp HTTP/1.1\r\nHost: a b\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    let answer = '';
    bad.setEncoding('utf8');
    bad.on('data', (chunk) => { answer += chunk; });
    await once(bad, 'close');
    assert.match(answer, /^HTTP\/1\.1 500 /);
    assert.match(server.stderr(), /request failed/);
  });
});

test('in-flight cap: the second slow call is 503 with Retry-After, and the slot is released afterwards', async () => {
  stubDelayMs = 1000;
  await withServer({ EOKG_HTTP_MAX_INFLIGHT: '1' }, async (server) => {
    const first = modernCall(server, 'eokg_get_smell', getSmell);
    await sleep(250);
    const second = await modernCall(server, 'eokg_get_smell', getSmell);
    assert.equal(second.status, 503);
    assert.equal(second.headers.get('retry-after'), '5');
    assert.equal((await first).status, 200);
    assert.equal((await modernCall(server, 'eokg_list_datasets', {})).status, 200);
  });
});

test('in-flight cap: a client disconnect releases the slot', async () => {
  stubDelayMs = 3000;
  await withServer({ EOKG_HTTP_MAX_INFLIGHT: '1' }, async (server) => {
    const ctl = new AbortController();
    const dropped = modernCall(server, 'eokg_get_smell', getSmell, { signal: ctl.signal }).catch(() => {});
    await sleep(250);
    ctl.abort();
    await dropped;
    await sleep(100);
    assert.equal((await modernCall(server, 'eokg_list_datasets', {})).status, 200);
  });
});

test('SIGTERM during a slow call lets it finish with 200, then exits 0', async () => {
  stubDelayMs = 1000;
  const server = await boot();
  try {
    const call = modernCall(server, 'eokg_get_smell', getSmell);
    await sleep(250);
    server.child.kill('SIGTERM');
    assert.equal((await call).status, 200);
    assert.equal(await server.exited, 0);
  } finally {
    await server.stop();
  }
});

test('EOKG_LOG omits tool input on HTTP unless EOKG_LOG_INPUT=1', async () => {
  stubDelayMs = 0;
  await withServer({ EOKG_LOG: '1' }, async (server) => {
    await modernCall(server, 'eokg_get_smell', getSmell);
    assert.ok(server.stderr().includes('"tool":"eokg_get_smell"'), server.stderr());
    assert.ok(!server.stderr().includes('"input"'), 'search text is user content');
  });
  await withServer({ EOKG_LOG: '1', EOKG_LOG_INPUT: '1' }, async (server) => {
    await modernCall(server, 'eokg_get_smell', getSmell);
    assert.ok(server.stderr().includes('"input"'));
  });
});
