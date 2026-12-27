#!/usr/bin/env node
// Tenon Auth M0 — health-only placeholder for the auth.tenon.page OIDC broker.
// Deployed so the Cloud Run service exists and the domain mapping can be created
// before the broker code lands (A1, Jan 12). Replace with the real server.

import http from 'node:http';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const SERVICE = 'tenon-auth';
const VERSION = '0.1.0-m0-health';

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end();
      return;
    }
    sendJson(res, 200, { ok: true, service: SERVICE, version: VERSION });
    return;
  }
  sendJson(res, 404, { error: 'Not found' });
});

// Keep idle keep-alive sockets open longer than a proxy idle timeout so a
// client reusing a pooled connection does not race a server-side close.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  console.log(`[${SERVICE}] listening on http://${HOST}:${PORT} (${VERSION})`);
});

function shutdown(signal) {
  console.log(`[${SERVICE}] ${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export { server };
