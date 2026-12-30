#!/usr/bin/env node
// Tenon Auth M0 — health + status placeholder for the auth.tenon.page OIDC broker.
// Deployed so the Cloud Run service exists and the domain mapping can be created
// before the broker code lands (A1, Jan 12). Replace with the real server.
//
// Analytics (TENON_GTM_ID / TENON_GA_ID) follows the same Consent Mode v2 +
// CSP-hash contract as tenon-ui, tenon.page, Spaces and Workforce. JSON routes
// never render the snippet.

import http from 'node:http';
import {
  buildAnalytics,
  injectAnalytics,
  analyticsCspAdditions,
  CONSENT_JS,
  CONSENT_CSS,
} from '../lib/analytics.mjs';
import { newId } from '../lib/core.mjs';
import { startRequestLog, setRequestErrorCode } from '../lib/request-log.mjs';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const SERVICE = 'tenon-auth';
const VERSION = '0.1.0-m0-health';

const ANALYTICS = buildAnalytics(process.env, { privacyUrl: 'https://tenon.page/privacy' });
const CSP_ADD = analyticsCspAdditions(ANALYTICS);
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `script-src 'self'${CSP_ADD.script}`,
  "style-src 'unsafe-inline'",
  `img-src 'self' data:${CSP_ADD.img}`,
  ...(CSP_ADD.connect ? [`connect-src 'self'${CSP_ADD.connect}`] : []),
  ...(CSP_ADD.frame ? [`frame-src${CSP_ADD.frame}`] : []),
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function applySecurityHeaders(res) {
  res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
  res.setHeader('content-security-policy', CONTENT_SECURITY_POLICY);
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'same-origin');
}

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

function sendHtml(res, status, html, method = 'GET') {
  const body = injectAnalytics(html, ANALYTICS);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(method === 'HEAD' ? undefined : body);
}

function statusPageHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tenon Auth</title>
<style>
body { font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0F172A; margin: 0; padding: 24px; }
main { max-width: 520px; margin: 48px auto; }
h1 { font-size: 1.4rem; margin: 0 0 8px; }
p { color: #475569; }
a { color: #1d4ed8; }
${CONSENT_CSS}
</style>
</head>
<body>
<main>
  <h1>Tenon Auth</h1>
  <p>This service handles Tenon sign-in. Continue at <a href="https://tenon.page/login">tenon.page/login</a>.</p>
</main>
</body>
</html>`;
}

const server = http.createServer((req, res) => {
  applySecurityHeaders(res);
  const requestId = newId('req');
  res.setHeader('x-request-id', requestId);
  startRequestLog(req, res, { requestId });
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const method = req.method || 'GET';

  if (url.pathname === '/health') {
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      setRequestErrorCode(res, 'method_not_allowed');
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (method === 'HEAD') {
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

  if (url.pathname === '/assets/consent.js') {
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      setRequestErrorCode(res, 'method_not_allowed');
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'content-length': Buffer.byteLength(CONSENT_JS),
    });
    res.end(method === 'HEAD' ? undefined : CONSENT_JS);
    return;
  }

  if (url.pathname === '/') {
    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      setRequestErrorCode(res, 'method_not_allowed');
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    sendHtml(res, 200, statusPageHtml(), method);
    return;
  }

  setRequestErrorCode(res, 'not_found');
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
