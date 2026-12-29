#!/usr/bin/env node
// Tenon landing service — apex tenon.page.
//
// Standalone Node service with no runtime dependencies. Serves the landing page,
// /health, /skill.md, /agents.md, legal pages, and proxies /auth/* to tenon-ui so
// SSO/OIDC keeps working when the apex mapping moves off tenon-ui.
//
// Env:
//   PORT (default 8080), HOST (default 0.0.0.0)
//   SITE_URL (default https://tenon.page)
//   TASKS_URL (default https://tasks.tenon.page)
//   CREW_URL (default https://crew.tenon.page)
//   CONTEXT_URL (default https://context4.tenon.page)
//   SIGNUP_URL (default ${TASKS_URL}/signup)
//   SIGNIN_URL (default ${TASKS_URL}/login)
//   IMPORT_CREW_URL (default ${TASKS_URL}/w/public)
//   IMPORT_CREW_LABEL (default "See the public crew"; set to "Import the public crew"
//     once one-click import is confirmed in tsk_fd5d35c0256c)
//   PUBLIC_CREW_AGENTS, PUBLIC_CREW_TEAMS, PUBLIC_CREW_REPORTING_LINES (default "—")
//   TENON_UI_URL (default ${TASKS_URL}) — /auth/* upstream
//   AUTH_PROXY_TIMEOUT_MS (default 10000)
//   TENON_GTM_ID, TENON_GA_ID (optional analytics; existing GA property/container)

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { esc } from './markdown.mjs';
import { renderLandingPage, renderDocPage } from './page.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readBuffer = (rel) => fs.readFileSync(path.join(ROOT, rel));

const SKILL_MD = read('skills/tenon/SKILL.md');
const AGENT_DOC_MD = read('docs/agents.md');
const PRIVACY_MD = read('docs/privacy.md');
const TERMS_MD = read('docs/terms.md');
const SUPPORT_MD = read('docs/support.md');

const ASSETS = new Map([
  ['/favicon.svg', { body: readBuffer('assets/favicon.svg'), type: 'image/svg+xml; charset=utf-8' }],
  ['/favicon.ico', { body: readBuffer('assets/favicon.ico'), type: 'image/x-icon' }],
  ['/apple-touch-icon.png', { body: readBuffer('assets/apple-touch-icon.png'), type: 'image/png' }],
  ['/logo.svg', { body: readBuffer('assets/logo.svg'), type: 'image/svg+xml; charset=utf-8' }],
  ['/og.png', { body: readBuffer('assets/og-landing.png'), type: 'image/png' }],
]);

const REPO_URL = 'https://github.com/jesskovalevskyi/tenon';
const ENTERPRISE_EMAIL = 'viacheslav@kovalevskyi.com';
const SITEMAP_LASTMOD = '2026-12-29';
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
const SECURITY_HEADER_NAMES = new Set([
  'strict-transport-security', 'content-security-policy', 'x-frame-options',
  'x-content-type-options', 'referrer-policy',
]);

function stripSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function envValue(env, key, fallback) {
  const raw = env[key];
  return raw === undefined || raw === null || String(raw).trim() === ''
    ? fallback
    : String(raw).trim();
}

export function buildConfig(env = process.env) {
  const siteUrl = stripSlash(envValue(env, 'SITE_URL', 'https://tenon.page'));
  const tasksUrl = stripSlash(envValue(env, 'TASKS_URL', 'https://tasks.tenon.page'));
  const crewUrl = stripSlash(envValue(env, 'CREW_URL', 'https://crew.tenon.page'));
  const contextUrl = stripSlash(envValue(env, 'CONTEXT_URL', 'https://context4.tenon.page'));
  const signupUrl = envValue(env, 'SIGNUP_URL', `${tasksUrl}/signup`);
  const signinUrl = envValue(env, 'SIGNIN_URL', `${tasksUrl}/login`);
  const importCrewUrl = envValue(env, 'IMPORT_CREW_URL', `${tasksUrl}/w/public`);
  // One-click import is still an open question (tsk_fd5d35c0256c). Do not label a
  // button "Import" until the target actually imports; see the spec's import contract.
  const importCrewLabel = envValue(env, 'IMPORT_CREW_LABEL', 'See the public crew');
  const tenonUiUrl = stripSlash(envValue(env, 'TENON_UI_URL', tasksUrl));
  const gtmRaw = envValue(env, 'TENON_GTM_ID', '');
  const gaRaw = envValue(env, 'TENON_GA_ID', '');
  return {
    port: Number(envValue(env, 'PORT', '8080')),
    host: envValue(env, 'HOST', '0.0.0.0'),
    siteUrl,
    tasksUrl,
    crewUrl,
    contextUrl,
    signupUrl,
    signinUrl,
    importCrewUrl,
    importCrewLabel,
    repoUrl: REPO_URL,
    enterpriseEmail: ENTERPRISE_EMAIL,
    tenonUiUrl,
    authProxyTimeoutMs: Number(envValue(env, 'AUTH_PROXY_TIMEOUT_MS', '10000')),
    stats: {
      agents: envValue(env, 'PUBLIC_CREW_AGENTS', '—'),
      teams: envValue(env, 'PUBLIC_CREW_TEAMS', '—'),
      reportingLines: envValue(env, 'PUBLIC_CREW_REPORTING_LINES', '—'),
    },
    gtmId: /^GTM-[A-Z0-9]+$/.test(gtmRaw) ? gtmRaw : null,
    gaId: /^G-[A-Z0-9]+$/.test(gaRaw) ? gaRaw : null,
  };
}

function buildAnalytics(config) {
  const { gtmId, gaId } = config;
  if (!gtmId && !gaId) {
    return { enabled: false, headHtml: '', bodyHtml: '', bannerHtml: '', scriptHashes: [] };
  }
  const consentDefault = "gtag('consent', 'default', {ad_storage:'denied',ad_user_data:'denied',ad_merchant_center:'denied',ad_personalization:'denied',analytics_storage:'denied'});";
  let body;
  let external = '';
  let bodyHtml = '';
  if (gtmId) {
    body = `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
${consentDefault}
(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
})(window,document,'script','dataLayer','${gtmId}');
`;
    bodyHtml = `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${esc(gtmId)}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`;
  } else {
    body = `
window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
${consentDefault}
gtag('js', new Date());
gtag('config', '${gaId}');
`;
    external = `\n<script async src="https://www.googletagmanager.com/gtag/js?id=${esc(gaId)}"></script>`;
  }
  const hash = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
  const headHtml = `<script>${body}</script>${external}`;
  const bannerHtml = `<section class="consent-banner" id="tenon-consent-banner" role="region" aria-label="Cookie consent">
  <p>We use Google Analytics to understand how this site is used. You can accept or keep only the cookies needed to sign in.</p>
  <div class="consent-actions">
    <button type="button" class="btn consent-btn" data-consent="granted">Accept analytics</button>
    <button type="button" class="btn consent-btn" data-consent="denied">Necessary only</button>
    <a href="/privacy">Privacy</a>
  </div>
</section>`;
  return { enabled: true, headHtml, bodyHtml, bannerHtml, scriptHashes: [hash] };
}

function securityHeaders(analytics) {
  const directives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
  ];
  if (analytics.enabled) {
    for (const hash of analytics.scriptHashes) directives[1] += ` 'sha256-${hash}'`;
    directives[1] += ' https://www.googletagmanager.com';
    directives[3] += ' https://www.googletagmanager.com https://*.google-analytics.com';
  }
  directives.push("frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'");
  if (analytics.enabled) {
    directives.push('connect-src https://www.googletagmanager.com https://*.google-analytics.com https://*.analytics.google.com');
    if (analytics.headHtml.includes('gtm.js')) directives.push('frame-src https://www.googletagmanager.com');
  }
  return {
    'strict-transport-security': 'max-age=31536000; includeSubDomains',
    'content-security-policy': directives.join('; '),
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
  };
}

function applySecurityHeaders(res, headers) {
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, status, html, method = 'GET') {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  });
  res.end(method === 'HEAD' ? undefined : html);
}

function sendMarkdown(res, status, text, method = 'GET') {
  res.writeHead(status, {
    'content-type': 'text/markdown; charset=utf-8',
    'cache-control': 'public, max-age=300',
    'content-length': Buffer.byteLength(text),
  });
  res.end(method === 'HEAD' ? undefined : text);
}

function sendRedirect(res, location, status = 302) {
  res.writeHead(status, {
    location,
    'cache-control': 'no-store',
    'content-length': 0,
  });
  res.end();
}

function acceptsHtml(req) {
  const accept = String(req.headers.accept || '');
  return accept.split(',').some((part) => {
    const [type, ...params] = part.trim().toLowerCase().split(';');
    if (type.trim() !== 'text/html') return false;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  });
}

function appendQuery(target, searchParams) {
  if (!searchParams || ![...searchParams.keys()].length) return target;
  let url;
  try {
    url = new URL(target);
  } catch {
    return target;
  }
  for (const [key, value] of searchParams) {
    if (!url.searchParams.has(key)) url.searchParams.append(key, value);
  }
  return url.toString();
}

function renderSitemap(config) {
  const paths = ['/', '/privacy', '/terms', '/support', '/agents.md', '/skill.md'];
  const urls = paths.map((p) => [
    '  <url>',
    `    <loc>${esc(`${config.siteUrl}${p}`)}</loc>`,
    `    <lastmod>${SITEMAP_LASTMOD}</lastmod>`,
    '  </url>',
  ].join('\n')).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

const LANDING_JS = `(function () {
  'use strict';
  var KEY = 'tenon_consent';
  function stored() { try { return window.localStorage.getItem(KEY); } catch (e) { return null; } }
  function save(value) { try { window.localStorage.setItem(KEY, value); } catch (e) {} }
  function clear() { try { window.localStorage.removeItem(KEY); } catch (e) {} }
  function updateConsent(value) {
    if (typeof window.gtag === 'function') {
      window.gtag('consent', 'update', { analytics_storage: value });
    }
  }
  function clearAnalyticsCookies() {
    try {
      var raw = document.cookie ? document.cookie.split(';') : [];
      var host = window.location && window.location.hostname ? window.location.hostname : '';
      for (var i = 0; i < raw.length; i++) {
        var name = raw[i].split('=')[0].trim();
        if (name === '_ga' || name.indexOf('_ga_') === 0) {
          document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
          if (host) {
            document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=' + host;
            document.cookie = name + '=; Max-Age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; domain=.' + host;
          }
        }
      }
    } catch (e) {}
  }
  var choice = stored();
  if (choice === 'granted') updateConsent('granted');
  if (choice === 'denied') clearAnalyticsCookies();
  function init() {
    var banner = document.getElementById('tenon-consent-banner');
    function syncSpace() {
      if (!banner || !document.body) return;
      document.body.style.paddingBottom = banner.hidden ? '' : (banner.offsetHeight + 12) + 'px';
    }
    if (banner) {
      if (choice === 'granted' || choice === 'denied') banner.hidden = true;
      syncSpace();
      window.addEventListener('resize', syncSpace);
      var accept = banner.querySelector('[data-consent="granted"]');
      var necessary = banner.querySelector('[data-consent="denied"]');
      if (accept) accept.addEventListener('click', function () {
        save('granted'); updateConsent('granted'); banner.hidden = true; syncSpace();
      });
      if (necessary) necessary.addEventListener('click', function () {
        save('denied'); updateConsent('denied'); clearAnalyticsCookies(); banner.hidden = true; syncSpace();
      });
    }
    var links = document.querySelectorAll('[data-cookie-settings]');
    for (var i = 0; i < links.length; i++) {
      links[i].addEventListener('click', function (event) {
        if (!banner) return;
        event.preventDefault(); clear(); choice = null; banner.hidden = false; syncSpace();
      });
    }
    var ctas = document.querySelectorAll('[data-cta]');
    for (var j = 0; j < ctas.length; j++) {
      ctas[j].addEventListener('click', function () {
        var name = this.getAttribute('data-cta');
        if (name && typeof window.gtag === 'function') {
          window.gtag('event', name, { event_category: 'landing_cta', link_url: this.href || '' });
        }
      });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
`;

function proxyAuth(req, res, url, config) {
  let target;
  try {
    target = new URL(config.tenonUiUrl);
  } catch {
    sendJson(res, 502, { error: 'auth_upstream_invalid' });
    return;
  }
  const isHttps = target.protocol === 'https:';
  const client = isHttps ? https : http;
  const headers = { ...req.headers };
  const originalHost = req.headers.host || '';
  // Let Node set Host to the upstream hostname so Cloud Run routes to tenon-ui
  // rather than back to this apex service. Forward the original host separately,
  // and rewrite a matching browser Origin so tenon-ui's same-origin checks pass.
  delete headers.host;
  headers['x-forwarded-host'] = originalHost;
  if (headers.origin) {
    try {
      const origin = new URL(headers.origin);
      if (origin.host === originalHost) {
        origin.host = target.host;
        headers.origin = origin.origin;
      }
    } catch {
      // Leave a malformed Origin untouched; upstream will reject it.
    }
  }
  const proto = String(req.headers['x-forwarded-proto'] || (isHttps ? 'https' : 'http'))
    .split(',')[0].trim();
  headers['x-forwarded-proto'] = proto;
  delete headers.connection;
  delete headers['proxy-connection'];

  const options = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    method: req.method,
    path: `${url.pathname}${url.search}`,
    headers,
    timeout: config.authProxyTimeoutMs,
  };
  const upReq = client.request(options, (upRes) => {
    const outHeaders = {};
    for (const [key, value] of Object.entries(upRes.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (HOP_BY_HOP.has(lower) || SECURITY_HEADER_NAMES.has(lower)) continue;
      outHeaders[key] = value;
    }
    res.writeHead(upRes.statusCode || 502, outHeaders);
    upRes.pipe(res);
  });
  upReq.on('timeout', () => upReq.destroy(new Error('auth upstream timeout')));
  upReq.on('error', (err) => {
    console.error('[tenon-landing] /auth proxy error:', err && err.message ? err.message : String(err));
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, 502, { error: 'auth_upstream_unavailable' });
  });
  req.on('aborted', () => upReq.destroy());
  req.pipe(upReq);
}

async function handleRequest(req, res, config, analytics, headers) {
  applySecurityHeaders(res, headers);
  const method = req.method || 'GET';
  const hostHeader = String(req.headers.host || '').toLowerCase();
  const hostname = hostHeader.replace(/:\d+$/, '');

  // www.tenon.page → apex, preserving path/query (cookies stay on the apex).
  if (hostname === 'www.tenon.page') {
    sendRedirect(res, `${config.siteUrl}${req.url || '/'}`, 301);
    return;
  }

  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendJson(res, 400, { error: 'bad_request' });
    return;
  }
  const pathname = url.pathname;

  if (pathname === '/health') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendHtml(res, 405, '<!doctype html><title>Method not allowed</title><h1>Method not allowed</h1>', method);
      return;
    }
    sendHtml(res, 200, renderLandingPage(config, analytics), method);
    return;
  }

  if (pathname === '/skill.md') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    sendMarkdown(res, 200, SKILL_MD, method);
    return;
  }

  if (pathname === '/agents.md') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const wantsHtml = acceptsHtml(req);
    res.setHeader('vary', 'Accept');
    if (wantsHtml) {
      const html = renderDocPage(config, {
        title: 'Agent docs — Tenon',
        description: 'Onboarding guide for autonomous agents using Tenon: API keys, the working loop, action items, heartbeats, and rate limits.',
        path: '/agents.md',
        markdown: AGENT_DOC_MD,
        analytics,
      });
      sendHtml(res, 200, html, method);
    } else {
      sendMarkdown(res, 200, AGENT_DOC_MD, method);
    }
    return;
  }

  if (pathname === '/privacy' || pathname === '/privacy.md' || pathname === '/terms' || pathname === '/terms.md' || pathname === '/support' || pathname === '/support.md') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const isMd = pathname.endsWith('.md');
    const isTerms = pathname.startsWith('/terms');
    const isSupport = pathname.startsWith('/support');
    const md = isTerms ? TERMS_MD : isSupport ? SUPPORT_MD : PRIVACY_MD;
    if (isMd) {
      sendMarkdown(res, 200, md, method);
      return;
    }
    const title = isTerms ? 'Terms of Service — Tenon' : isSupport ? 'Support — Tenon' : 'Privacy Policy — Tenon';
    const description = isTerms
      ? 'The terms governing use of Tenon at tenon.page and the Tenon API, including accounts, acceptable use, and liability.'
      : isSupport
        ? 'Get help with Tenon: contact us, get an API key, delete a workspace, and answers to common questions.'
        : 'How Tenon collects, uses, and protects your data: account details, workspace content, cookies, and your privacy choices.';
    sendHtml(res, 200, renderDocPage(config, {
      title,
      description,
      path: pathname,
      markdown: md,
      analytics,
    }), method);
    return;
  }

  if (pathname === '/signup' || pathname === '/login') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const base = pathname === '/signup' ? config.signupUrl : config.signinUrl;
    sendRedirect(res, appendQuery(base, url.searchParams), 301);
    return;
  }

  if (pathname === '/auth' || pathname.startsWith('/auth/')) {
    // Login starts on the tenon-ui host so the OIDC binding cookie is set on the
    // host whose /auth/google/callback receives it. Everything else under /auth/*
    // (service tokens, callbacks) is proxied with the original Host preserved.
    if ((method === 'GET' || method === 'HEAD') && pathname === '/auth/google/start') {
      sendRedirect(res, `${config.tenonUiUrl}${pathname}${url.search}`, 302);
      return;
    }
    proxyAuth(req, res, url, config);
    return;
  }

  if (pathname === '/assets/landing.js') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const body = LANDING_JS;
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'content-length': Buffer.byteLength(body),
    });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  const asset = ASSETS.get(pathname);
  if (asset) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    res.writeHead(200, {
      'content-type': asset.type,
      'cache-control': 'public, max-age=3600',
      'content-length': asset.body.length,
    });
    res.end(method === 'HEAD' ? undefined : asset.body);
    return;
  }

  if (pathname === '/robots.txt') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const body = `User-agent: *\nAllow: /\nDisallow: /auth/\n\nSitemap: ${config.siteUrl}/sitemap.xml\n`;
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300' });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  if (pathname === '/sitemap.xml') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }
    const body = renderSitemap(config);
    res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=300' });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  sendHtml(res, 404, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not found — Tenon</title></head>
<body><main><h1>Not found</h1><p><a href="/">Back to Tenon</a></p></main></body></html>`, method);
}

export function createLandingServer(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const config = buildConfig(env);
  const analytics = buildAnalytics(config);
  const headers = securityHeaders(analytics);
  const server = http.createServer((req, res) => {
    handleRequest(req, res, config, analytics, headers).catch((err) => {
      console.error('[tenon-landing] request error:', err && err.stack ? err.stack : String(err));
      if (!res.headersSent) {
        applySecurityHeaders(res, headers);
        sendJson(res, 500, { error: 'internal_error' });
      } else {
        res.destroy();
      }
    });
  });
  server.landingConfig = config;
  server.landingAnalytics = analytics;
  return { server, config, analytics };
}

export async function startLandingServer(env = process.env) {
  const { server, config, analytics } = createLandingServer(env);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  return { server, config, analytics, port };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const { config, port } = await startLandingServer(process.env);
  console.log(`[tenon-landing] listening on ${config.host}:${port}`);
}
