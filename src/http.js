#!/usr/bin/env node
// Entry point: serve the Odeuropa EOKG MCP server over stateless Streamable HTTP.
// Separate from src/index.js (stdio). stdout is unused; all logging goes to stderr.

process.env.EOKG_ENTRY_POINT ??= 'http';

import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createServer } from './server.js';
import {
  SERVER_NAME, SERVER_VERSION, HTTP_PORT, HTTP_MAX_BODY_BYTES, HTTP_RESPONSE_TIMEOUT_MS,
  HTTP_MAX_INFLIGHT, MCP_ALLOWED_ORIGINS, MCP_ALLOWED_HOSTS, MCP_BIND_HOST, GLAMA_CLAIM,
} from './config.js';
import { parseMcpAllowedOrigins, isAllowedOrigin, isAllowedHost, allowedHosts as resolveAllowedHosts, bindHost } from './lib/origin.js';
import { clientFields, ENVELOPE_REVISION } from './lib/client_fields.js';

const log = (...args) => console.error('[odeuropa-eokg-mcp]', ...args);

// The token is public by design, but anything else in it would be served verbatim.
if (GLAMA_CLAIM !== undefined && !/^[A-Za-z0-9_-]{1,200}$/.test(GLAMA_CLAIM)) {
  log('FATAL: GLAMA_CLAIM is not a Glama claim token (letters, digits, "_" and "-" only).');
  process.exit(1);
}

const allowedOrigins = parseMcpAllowedOrigins(MCP_ALLOWED_ORIGINS);
const BIND_HOST = bindHost(MCP_BIND_HOST, process.env.RAILWAY_PUBLIC_DOMAIN);
const allowedHosts = resolveAllowedHosts(MCP_ALLOWED_HOSTS, process.env.RAILWAY_PUBLIC_DOMAIN, BIND_HOST);
if (allowedOrigins === '*') log('WARN: origin validation disabled (MCP_ALLOWED_ORIGINS=*)');
if (allowedHosts.length === 0) log(`WARN: Host validation off: bound to ${BIND_HOST} with no MCP_ALLOWED_HOSTS`);

// Static on purpose: nothing from the request may reach the page.
const LANDING_PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Odeuropa EOKG MCP server</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.25rem; line-height: 1.55; color: #222; }
  a { color: #1a5fb4; }
</style>
</head>
<body>
<h2>Odeuropa EOKG MCP server</h2>
<p>The <a href="https://github.com/kintopp/odeuropa-eokg-mcp">Odeuropa EOKG MCP server</a> lets you search and explore the <a href="https://doi.org/10.5281/zenodo.10709702">European Olfactory Knowledge Graph</a>, about 2.4 million smell references from European texts and images, with the help of an AI assistant. The knowledge graph and the <a href="https://explorer.odeuropa.eu">Smell Explorer</a> are the work of the <a href="https://odeuropa.eu">Odeuropa</a> project.</p>
<p>Important: This web address is not meant to be opened in a web browser. Please follow <a href="https://github.com/kintopp/odeuropa-eokg-mcp#installation">our instructions</a> to set up the Odeuropa EOKG MCP server correctly.</p>
<p>If you still have difficulties using the Odeuropa EOKG MCP server, please don't hesitate to <a href="mailto:rise@unibas.ch">contact</a> the <a href="https://rise.unibas.ch/en/">Research and Infrastructure Support</a> (RISE) group at the University of Basel for assistance.</p>
</body>
</html>
`;
const LANDING_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

// Stateless 2025 clients name themselves only in `initialize`, a request of its own whose
// server closes holding that identity; 2026-07-28 clients are named on each tool line instead.
function logInitialize(mcp) {
  const { server } = mcp;
  server.onclose = () => {
    if (process.env.EOKG_LOG !== '1') return;
    const protocol = server.getNegotiatedProtocolVersion();
    const info = server.getClientVersion();
    if (!info || !protocol || protocol >= ENVELOPE_REVISION) return;
    console.error(JSON.stringify({
      message: 'initialize', ...clientFields(info, protocol, server.getClientCapabilities()),
    }));
  };
  return mcp;
}

const handler = createMcpHandler(() => logInitialize(createServer()), {
  maxRequestBodySize: HTTP_MAX_BODY_BYTES,
  onerror: (err) => log('transport error:', err),
});

const handleRequest = toNodeHandler({
  fetch: async (request, options) => {
    const response = await handler.fetch(request, options);
    // Nobody reads a response that arrives after the guard answered, and an unread SSE body
    // queues keep-alive chunks forever. An already-aborted signal does not tear it down either.
    if (request.signal.aborted) response.body?.cancel().catch(() => {});
    return response;
  },
}, {
  maxRequestBodySize: HTTP_MAX_BODY_BYTES,
  // ECONNRESET is the client dropping the socket while sending its body, not a server failure.
  onerror: (err) => { if (err.code !== 'ECONNRESET') log('request failed:', err); },
});

let inflight = 0;

function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function handlePreflight(req, res) {
  const requested = req.headers['access-control-request-headers'];
  res.writeHead(204, {
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': requested ?? 'Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
    'Access-Control-Max-Age': '600',
  });
  res.end();
}

// toNodeHandler never flushes, and a 2025 SSE answer writes nothing until the tool result or
// the keep-alive; the headers must commit before that for the client and the proxy.
function flushOnWriteHead(res) {
  const { writeHead } = res;
  res.writeHead = (...args) => {
    writeHead.apply(res, args);
    res.flushHeaders();
    return res;
  };
}

async function handleTransport(req, res) {
  // Nothing here decodes bodies; refusing them keeps any later decoder off the request path.
  const encoding = req.headers['content-encoding']?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') {
    sendJson(res, 415, { error: 'Compressed request bodies are not accepted' }, { 'Accept-Encoding': 'identity', Connection: 'close' });
    return;
  }
  if (inflight >= HTTP_MAX_INFLIGHT) {
    sendJson(res, 503, { error: 'Server busy' }, { 'Retry-After': '5' });
    return;
  }
  inflight++;
  let timedOut = false;
  // Wall-clock, not res.setTimeout: SSE keep-alive frames would reset an idle timer.
  const guard = setTimeout(() => {
    timedOut = true;
    if (!res.headersSent) sendJson(res, 504, { error: 'Request timeout' });
    else res.destroy();
  }, HTTP_RESPONSE_TIMEOUT_MS);
  res.once('close', () => {
    clearTimeout(guard);
    inflight--;
  });

  flushOnWriteHead(res);
  try {
    await handleRequest(req, res);
  } catch (err) {
    // After a 504, toNodeHandler's unconditional writeHead throws ERR_HTTP_HEADERS_SENT.
    if (!timedOut || err.code !== 'ERR_HTTP_HEADERS_SENT') throw err;
  }
}

async function handleMcp(req, res) {
  res.setHeader('X-Accel-Buffering', 'no');
  if (!isAllowedHost(req.headers.host, allowedHosts)) {
    sendJson(res, 403, { error: 'Forbidden host' });
    return;
  }
  const origin = req.headers.origin;
  if (!isAllowedOrigin(origin, allowedOrigins)) {
    sendJson(res, 403, { error: 'Forbidden origin' });
    return;
  }
  if (origin !== undefined && origin !== 'null') {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.appendHeader('Vary', 'Origin');
  }
  // One URL answers HTML or 405 by Accept, so no cache may hand one to the other.
  res.appendHeader('Vary', 'Accept');
  // MCP clients never accept text/html; a browser navigation gets a static page.
  if (req.method === 'GET' && /\btext\/html\b/i.test(req.headers.accept ?? '')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(LANDING_PAGE_HTML),
      'Content-Security-Policy': LANDING_PAGE_CSP,
    });
    res.end(LANDING_PAGE_HTML);
    return;
  }
  if (req.method === 'OPTIONS') return handlePreflight(req, res);
  if (['POST', 'GET', 'DELETE'].includes(req.method)) return handleTransport(req, res);
  sendJson(res, 405, { error: 'Method not allowed' }, { Allow: 'POST' });
}

let draining = false;

const server = createHttpServer((req, res) => {
  // A kept-alive socket would otherwise hold server.close() open until its idle timeout.
  res.once('close', () => { if (draining) server.closeIdleConnections(); });
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // No includeSubDomains: other people's apps share Railway's up.railway.app.
  res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  // Node's parser accepts targets such as `//%` that URL rejects; a throw here would kill the process.
  const pathname = URL.parse(req.url ?? '/', 'http://localhost')?.pathname;
  if (pathname === undefined) {
    sendJson(res, 400, { error: 'Bad request target' });
  } else if (pathname === '/mcp') {
    handleMcp(req, res).catch((err) => {
      log('unhandled:', err);
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: 'Internal server error' });
    });
  } else if (pathname === '/health' && req.method === 'GET') {
    // No Host check: platform health probes use their own Host.
    sendJson(res, 200, {
      status: 'ok',
      server: SERVER_NAME,
      version: SERVER_VERSION,
      commit: process.env.RAILWAY_GIT_COMMIT_SHA ?? 'unknown',
      node: process.version,
    });
  } else if (GLAMA_CLAIM && pathname === '/.well-known/glama.json' && req.method === 'GET') {
    // No Host check, like /health: Glama fetches it by the public host.
    sendJson(res, 200, { $schema: 'https://glama.ai/mcp/schemas/connector.json', claim: GLAMA_CLAIM });
  } else {
    sendJson(res, 404, { error: 'Not found' });
  }
});

server.listen(HTTP_PORT, BIND_HOST);
await once(server, 'listening');
const { address, port } = server.address();
log(`listening on http://127.0.0.1:${port} (bound to ${address})`);

process.once('SIGTERM', () => {
  log('SIGTERM: draining');
  draining = true;
  setTimeout(() => process.exit(0), 10_000).unref();
  server.closeIdleConnections();
  server.close(async () => {
    await handler.close();
    process.exit(0);
  });
});
