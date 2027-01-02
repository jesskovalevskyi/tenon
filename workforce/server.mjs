#!/usr/bin/env node
// Tenon Workforce M0 — org chart and manual agent records.
// Separate sub-service for crew.tenon.page. Metadata only: no agent keys, no runtime.
//
// Env: PORT (default 18800), WORKFORCE_DB (default /data/workforce.sqlite),
//      WORKFORCE_STORE=sqlite|firestore (default sqlite),
//      WORKFORCE_FIRESTORE_PROJECT, WORKFORCE_FIRESTORE_DATABASE (default (default)),
//      WORKFORCE_DEFAULT_WORKSPACE (default wf_default),
//      WORKFORCE_AUTH=off|google (default off; off requires WORKFORCE_DEV_INSECURE=1),
//      WORKFORCE_LOCAL_CONTAINER=1 (local Docker opt-in; allows auth-off with
//      NODE_ENV=production only when K_SERVICE and WORKFORCE_SURFACE are absent),
//      WORKFORCE_GOOGLE_CLIENT_ID, WORKFORCE_GOOGLE_CLIENT_SECRET,
//      WORKFORCE_SESSION_SECRET, WORKFORCE_PUBLIC_URL, WORKFORCE_ALLOWED_EMAILS,
//      WORKFORCE_OIDC_ISSUER (default https://accounts.google.com),
//      WORKFORCE_SERVICE_TOKEN_KEY (SSO token from tenon.page),
//      WORKFORCE_SPACES_SERVICE_KEY (svc1 key for Spaces POST /api/org/transfer),
//      WORKFORCE_SURFACE=all|api|ui (default all).

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  randomToken,
  hashSessionId,
  buildSessionCookieValue,
  verifySessionCookieValue,
  parseCookieHeader,
  generateCsrfToken,
  csrfMatches,
  safeEqual,
  clientIp,
  emailFingerprint,
  generateApiKey,
  hashApiKey,
  parseBearerToken,
  API_KEY_TOUCH_MS,
} from '../lib/auth.mjs';
import { createOidcProvider, newPkce, newOidcState, newOidcNonce } from '../lib/oidc.mjs';
import { HttpError, nowIso, newId, esc, fmtTime, sha256Hex } from '../lib/core.mjs';
import { createActivityEmitter } from '../lib/activity-ingest.mjs';
import {
  startRequestLog,
  setRequestErrorCode,
  setRequestWorkspace,
  defaultErrorCode,
} from '../lib/request-log.mjs';
import {
  WORKFORCE_VERSION,
  WORKFORCE_SERVICE,
  DEFAULT_WORKFORCE_WORKSPACE_ID,
  WORKSPACE_SLUG_RE,
  workspaceSlugFromEmail,
  validateMemberRole,
  MEMBER_WRITE_ROLE_SET,
  orgOut,
} from '../lib/workforce-core.mjs';
import { PROTECTED_WORKSPACE_SLUGS } from '../lib/spaces-core.mjs';
import {
  verifyWorkforceServiceToken,
  verifySpacesToWorkforceToken,
  verifySpacesToWorkforceOpToken,
} from '../lib/workforce-sso.mjs';
import { hasOrgData, planCrewCopy } from '../lib/workforce-transfer.mjs';
import {
  buildPublicOrg,
  redactRecord,
  assertPublicPayloadClean,
  assertPublicCrewPayloadClean,
  validatePublicSlug,
  publicOrgUrl,
  processPublicMcp,
} from '../lib/workforce-public.mjs';
import { createSqliteWorkforceStore } from '../lib/workforce-store-sqlite.mjs';
import { createFirestoreWorkforceStore } from '../lib/workforce-store-firestore.mjs';
import {
  buildAnalytics,
  injectAnalytics,
  analyticsCspAdditions,
  CONSENT_JS,
} from '../lib/analytics.mjs';
import {
  WORKFORCE_KEY_RE,
  WORKFORCE_MCP_TOOLS,
  WORKFORCE_SYNC_TOOLS,
  normalizeKeyLabel,
  normalizeKeyScopes,
  normalizeStoredScopes,
  apiKeyMetaOut,
  apiKeyCreateOut,
  keyHasScope,
  allowedToolsForKey,
  encodeCursor,
  decodeCursor,
  argsDigest,
  negotiateProtocolVersion,
} from '../lib/workforce-keyed-mcp.mjs';
import {
  STALE_AFTER_MINUTES,
  PULL_INTERVAL_SECONDS,
} from '../lib/workforce-lifecycle.mjs';
import {
  normalizeWebhookUrl,
  assertWebhookTargetAllowed,
  pinnedLookup,
  normalizeWebhookEvents,
  normalizeWebhookDescription,
  deriveWebhookSecret,
  webhookEventAllowed,
  signWebhookPayload,
  webhookBackoffMs,
  buildWebhookEvent,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_MAX_ATTEMPTS,
} from '../lib/workforce-webhooks.mjs';
import { buildWorkResponse } from '../lib/workforce-tasklink.mjs';
import {
  OAUTH_SCOPES,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_WRITE_SCOPE,
  CLIENT_TTL_SECONDS,
  CODE_TTL_SECONDS,
  CONSENT_TTL_SECONDS,
  CONSENT_COOKIE,
  normalizeOAuthScopes,
  scopeString,
  tokenHasScope,
  validateRedirectUri,
  redirectHost,
  verifyPkce,
  oauthClientOut,
  consentSecret,
  makeConsentToken,
  verifyConsentToken,
  randomOpaque,
  sha256,
  ttlForScopes,
  nowSeconds,
} from '../lib/workforce-oauth.mjs';

const PORT = Number(process.env.PORT || 18800);
const DB_PATH = process.env.WORKFORCE_DB || '/data/workforce.sqlite';
const STORE_KIND = String(process.env.WORKFORCE_STORE || 'sqlite').toLowerCase();
if (!['sqlite', 'firestore'].includes(STORE_KIND)) {
  throw new Error(`WORKFORCE_STORE must be sqlite or firestore (got ${STORE_KIND})`);
}
const AUTH_MODE = String(process.env.WORKFORCE_AUTH || 'off').toLowerCase();
if (!['off', 'google'].includes(AUTH_MODE)) {
  throw new Error(`WORKFORCE_AUTH must be off or google (got ${AUTH_MODE})`);
}
const AUTH_ON = AUTH_MODE === 'google';
const SURFACE = String(process.env.WORKFORCE_SURFACE || 'all').toLowerCase();
if (!['all', 'api', 'ui'].includes(SURFACE)) {
  throw new Error(`WORKFORCE_SURFACE must be all, api, or ui (got ${SURFACE})`);
}

const LOCAL_CONTAINER = process.env.WORKFORCE_LOCAL_CONTAINER === '1';
const HOSTED_INDICATORS = [];
if (process.env.K_SERVICE !== undefined) HOSTED_INDICATORS.push('K_SERVICE');
if (process.env.WORKFORCE_SURFACE !== undefined) HOSTED_INDICATORS.push('WORKFORCE_SURFACE');
// The local container image sets NODE_ENV=production, so an explicit opt-in may
// exclude it — but only when no other hosted indicator is present. Cloud Run
// (K_SERVICE) and an explicit WORKFORCE_SURFACE still refuse auth-off.
if (String(process.env.NODE_ENV || '').toLowerCase() === 'production'
  && !(LOCAL_CONTAINER && HOSTED_INDICATORS.length === 0)) {
  HOSTED_INDICATORS.push('NODE_ENV=production');
}
const DEV_INSECURE = process.env.WORKFORCE_DEV_INSECURE === '1';
function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}
if (!AUTH_ON) {
  if (HOSTED_INDICATORS.length) {
    throw new Error(
      `WORKFORCE_AUTH=${AUTH_MODE} is refused when hosted indicators are present (${HOSTED_INDICATORS.join(', ')}); set WORKFORCE_AUTH=google`
    );
  }
  if (!DEV_INSECURE) {
    throw new Error('WORKFORCE_AUTH=off requires WORKFORCE_DEV_INSECURE=1 (local development only)');
  }
}
const HOST = process.env.HOST || (AUTH_ON ? '0.0.0.0' : '127.0.0.1');
if (!AUTH_ON && STORE_KIND === 'firestore' && !isLoopbackHost(HOST)) {
  throw new Error(
    `WORKFORCE_STORE=firestore with WORKFORCE_AUTH=${AUTH_MODE} requires a loopback HOST; got ${HOST}`
  );
}

const PUBLIC_URL = process.env.WORKFORCE_PUBLIC_URL ? String(process.env.WORKFORCE_PUBLIC_URL).replace(/\/+$/, '') : null;
const GOOGLE_CLIENT_ID = process.env.WORKFORCE_GOOGLE_CLIENT_ID || null;
const GOOGLE_CLIENT_SECRET = process.env.WORKFORCE_GOOGLE_CLIENT_SECRET || null;
const SESSION_SECRET = process.env.WORKFORCE_SESSION_SECRET || null;
const OIDC_ISSUER = process.env.WORKFORCE_OIDC_ISSUER || 'https://accounts.google.com';
const SERVICE_TOKEN_KEY = process.env.WORKFORCE_SERVICE_TOKEN_KEY || null;
// Spaces -> Workforce service token key for POST /api/org/transfer. Separate from the
// tenon.page SSO key and from SPACES_SSO_KEY.
const SPACES_SERVICE_KEY = process.env.WORKFORCE_SPACES_SERVICE_KEY || null;
const SPACES_URL = String(process.env.WORKFORCE_SPACES_URL || 'https://spaces.tenon.page').replace(/\/+$/, '');
// Active-user activity events (slice 2): best-effort opaque writes posted to
// Tenon's ingest endpoint. Reuses the shared metrics service token when a
// Workforce-specific token is not set.
const ACTIVITY_INGEST_URL = process.env.WORKFORCE_ACTIVITY_INGEST_URL
  || 'https://tenon.page/api/service/activity-events';
const ACTIVITY_SERVICE_TOKEN = process.env.WORKFORCE_ACTIVITY_SERVICE_TOKEN
  || process.env.TENON_METRICS_SERVICE_TOKEN
  || '';
const emitWorkforceActivity = createActivityEmitter({
  url: ACTIVITY_INGEST_URL,
  token: ACTIVITY_SERVICE_TOKEN,
  product: 'workforce',
  action: 'workforce_write',
});
// Keys M0 cutover: when Spaces is the single key minter, legacy JSON mint and
// rotate routes are closed (410). Mirrors tenon's TENON_SPACES_MEMBERS flag.
const SPACES_CUTOVER_MODE = String(
  process.env.WORKFORCE_SPACES_MEMBERS
  || process.env.WORKFORCE_SPACES_CUTOVER
  || process.env.WORKFORCE_KEYS_CUTOVER
  || process.env.TENON_SPACES_MEMBERS
  || 'off'
).toLowerCase();
if (!['on', 'off'].includes(SPACES_CUTOVER_MODE)) {
  throw new Error(`WORKFORCE_SPACES_MEMBERS must be on or off (got ${SPACES_CUTOVER_MODE})`);
}
const SPACES_CUTOVER_ON = SPACES_CUTOVER_MODE === 'on';
const ALLOWED_EMAILS = process.env.WORKFORCE_ALLOWED_EMAILS
  ? new Set(String(process.env.WORKFORCE_ALLOWED_EMAILS).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean))
  : null;
const DEFAULT_WORKSPACE = process.env.WORKFORCE_DEFAULT_WORKSPACE || DEFAULT_WORKFORCE_WORKSPACE_ID;
const TRUST_PROXY = STORE_KIND === 'firestore';
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TOUCH_MS = 60 * 60 * 1000;
const SKILL_MD = fs.readFileSync(new URL('../skills/crew/SKILL.md', import.meta.url), 'utf8');
const WEBHOOK_MASTER_SECRET = process.env.WORKFORCE_WEBHOOK_SECRET
  || process.env.WORKFORCE_SESSION_SECRET
  || (process.env.WORKFORCE_DEV_INSECURE === '1' ? 'dev-webhook-secret' : null);
const WEBHOOK_INTERVAL_MS = Math.max(50, Number(process.env.WORKFORCE_WEBHOOK_INTERVAL_MS || 5000));
const WEBHOOK_BACKOFF_MS = Math.max(10, Number(process.env.WORKFORCE_WEBHOOK_BACKOFF_MS || 1000));

if (AUTH_ON && SURFACE !== 'api') {
  const missing = [];
  if (!GOOGLE_CLIENT_ID) missing.push('WORKFORCE_GOOGLE_CLIENT_ID');
  if (!GOOGLE_CLIENT_SECRET) missing.push('WORKFORCE_GOOGLE_CLIENT_SECRET');
  if (!SESSION_SECRET) missing.push('WORKFORCE_SESSION_SECRET');
  if (!PUBLIC_URL) missing.push('WORKFORCE_PUBLIC_URL');
  if (missing.length) throw new Error(`WORKFORCE_AUTH=google requires ${missing.join(', ')}`);
}

const SESSION_COOKIE = '__Host-wf_session';
const OIDC_COOKIE = '__Host-wf_oidc';

const store = STORE_KIND === 'firestore'
  ? createFirestoreWorkforceStore({
      projectId: process.env.WORKFORCE_FIRESTORE_PROJECT || null,
      databaseId: process.env.WORKFORCE_FIRESTORE_DATABASE || '(default)',
    })
  : createSqliteWorkforceStore({ dbPath: DB_PATH });
await store.init();
await store.ensureDefaultWorkspace();

// Shared fixed-window counters in the store (SQLite table / Firestore
// collection) so limits hold across Cloud Run instances and across token
// rotation. Keys are stable identities (user, session, key prefix, IP, client).
function sharedLimiter({ windowMs, max }) {
  return {
    windowMs,
    max,
    hit: (key) => store.hitRateLimit({ key, windowMs, max, now: nowIso() }),
    peek: (key) => store.peekRateLimit({ key, windowMs, max, now: nowIso() }),
  };
}

const loginLimiter = sharedLimiter({ windowMs: 60_000, max: 20 });
const apiRequestLimiter = sharedLimiter({ windowMs: 60_000, max: 600 });
const apiWriteLimiter = sharedLimiter({ windowMs: 60_000, max: 60 });
const keyReadLimiter = sharedLimiter({ windowMs: 60_000, max: 120 });
const keyWriteLimiter = sharedLimiter({ windowMs: 60_000, max: 60 });
const keyFailedAuthLimiter = sharedLimiter({ windowMs: 60_000, max: 20 });
const oauthReadLimiter = sharedLimiter({ windowMs: 60_000, max: 120 });
const oauthWriteLimiter = sharedLimiter({ windowMs: 60_000, max: 60 });
const mcpUserLimiter = sharedLimiter({ windowMs: 60_000, max: 300 });
const oauthRegisterLimiter = sharedLimiter({ windowMs: 60_000, max: 20 });
const oauthTokenClientLimiter = sharedLimiter({ windowMs: 60_000, max: 60 });
const oauthTokenIpLimiter = sharedLimiter({ windowMs: 60_000, max: 120 });
const oauthRevokeLimiter = sharedLimiter({ windowMs: 60_000, max: 60 });
const WEBHOOK_MAX_PER_WORKSPACE = 10;
const WEBHOOK_FETCH_LIMIT = 200;
// Kept below the global fetch window so a single tenant cannot fill it.
const WEBHOOK_MAX_PENDING_PER_WORKSPACE = 100;
const WEBHOOK_TIMEOUT_MS = Math.max(250, Number(process.env.WORKFORCE_WEBHOOK_TIMEOUT_MS || 3000));
const WEBHOOK_WORKER_CONCURRENCY = 4;
const WEBHOOK_MAX_PER_WORKSPACE_PER_TICK = 10;
// Upper bound for one worker tick so a single slow/stalled endpoint cannot
// hold webhookWorkerBusy and starve every tenant's deliveries.
const WEBHOOK_TICK_TIMEOUT_MS = (() => {
  const configured = Number(process.env.WORKFORCE_WEBHOOK_TICK_TIMEOUT_MS);
  const fallback = WEBHOOK_TIMEOUT_MS + 1000;
  return Math.max(fallback, Number.isFinite(configured) && configured > 0 ? configured : fallback);
})();
const DRIFT_INTERVAL_MS = Math.max(1000, Number(process.env.WORKFORCE_DRIFT_INTERVAL_MS || 60_000));
const RATE_LIMIT_PRUNE_INTERVAL_MS = Math.max(1000, Number(process.env.WORKFORCE_RATE_LIMIT_PRUNE_INTERVAL_MS || 300_000));
const OAUTH_AUDIT_WORKSPACE = 'oauth';
let lastOidcPruneMs = 0;
const ANALYTICS = buildAnalytics(process.env, { privacyUrl: 'https://tenon.page/privacy' });

// --- Small HTTP helpers -----------------------------------------------------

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
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendPublicJson(res, status, payload, { cacheControl = 'no-store' } = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': cacheControl,
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  const body = injectAnalytics(html, ANALYTICS);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendRedirect(res, location, status = 303) {
  res.writeHead(status, { location, 'cache-control': 'no-store', 'content-length': 0 });
  res.end();
}

function sendMarkdown(res, status, text) {
  res.writeHead(status, {
    'content-type': 'text/markdown; charset=utf-8',
    'cache-control': 'public, max-age=300',
    'x-content-type-options': 'nosniff',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'JSON body must be an object'));
        }
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) {
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(raw);
      const out = {};
      for (const [key, value] of params) {
        if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
        else if (Array.isArray(out[key])) out[key].push(value);
        else out[key] = [out[key], value];
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}

function checkSameOrigin(req) {
  const origin = req.headers.origin;
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== '' && fetchSite !== 'same-origin') {
    throw new HttpError(403, 'Cross-origin request rejected');
  }
  if (origin !== undefined && origin !== '') {
    if (origin === 'null') {
      if (fetchSite !== 'same-origin') throw new HttpError(403, 'Cross-origin request rejected');
      return;
    }
    let originHost = null;
    try { originHost = new URL(origin).host; } catch { originHost = null; }
    const host = req.headers.host;
    if (!originHost || !host || originHost !== host) throw new HttpError(403, 'Cross-origin request rejected');
  }
}

function requireJsonContentType(req) {
  const raw = req.headers['content-type'];
  const type = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
  if (type !== 'application/json') throw new HttpError(415, 'content-type must be application/json');
}

function safeLocalPath(value, fallback = '/') {
  if (typeof value !== 'string') return fallback;
  if (value === '/') return '/';
  if (!/^\/w\/[a-z0-9-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(value)) return fallback;
  if (value.includes('\\') || value.includes('..')) return fallback;
  return value;
}

function acceptsHtml(req) {
  const accept = String(req.headers.accept || '');
  return accept.includes('text/html');
}

// --- Cookies / sessions -----------------------------------------------------

function sessionCookieHeader(id, secret, { secure = true } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${buildSessionCookieValue(id, secret)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookieHeader({ secure = true } = {}) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function oidcCookieHeader(binding, { secure = true } = {}) {
  const parts = [
    `${OIDC_COOKIE}=${binding}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=600',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearOidcCookieHeader({ secure = true } = {}) {
  const parts = [`${OIDC_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function appendSetCookie(res, value) {
  const existing = res.getHeader('set-cookie');
  if (!existing) res.setHeader('set-cookie', [value]);
  else if (Array.isArray(existing)) res.setHeader('set-cookie', [...existing, value]);
  else res.setHeader('set-cookie', [existing, value]);
}

async function loadSessionAuth(req) {
  const cookies = parseCookieHeader(req.headers.cookie);
  const raw = cookies[SESSION_COOKIE];
  if (!raw) return null;
  const sessionId = verifySessionCookieValue(raw, SESSION_SECRET);
  if (!sessionId) return null;
  const idHash = hashSessionId(sessionId);
  const session = await store.getSession(idHash);
  if (!session || session.revoked_at) return null;
  const now = nowIso();
  if (String(session.expires_at) <= now) return null;
  const user = await store.getUser(session.user_id);
  if (!user) return null;
  const lastSeen = session.last_seen_at ? Date.parse(session.last_seen_at) : 0;
  if (!lastSeen || Date.now() - lastSeen >= SESSION_TOUCH_MS) {
    await store.touchSession(idHash, { now });
  }
  return { session, user, idHash };
}

async function createSessionForUser(userId) {
  const sessionId = randomToken(32);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  await store.createSession({
    idHash: hashSessionId(sessionId),
    userId,
    csrfToken: generateCsrfToken(),
    createdAt: now,
    expiresAt,
  });
  return sessionId;
}

async function getOidcProvider() {
  return createOidcProvider({
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    publicUrl: PUBLIC_URL,
    issuer: OIDC_ISSUER,
  });
}

async function rateLimitLogin(req) {
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const r = await loginLimiter.hit(ip);
  if (!r.allowed) {
    const err = new HttpError(429, 'Too many sign-in attempts', { retry_after: r.retryAfter }, 'rate_limited');
    err.headers = { 'retry-after': String(r.retryAfter) };
    throw err;
  }
}

// --- Keyed auth, audit and MCP ---------------------------------------------

function requestMeta(req, res) {
  return {
    ip: clientIp(req, { trustProxy: TRUST_PROXY }),
    requestId: String(res.getHeader('x-request-id') || '') || null,
  };
}

async function writeAudit(workspaceId, {
  actor = null, action, target = null, tool = null, outcome = null,
  ip = null, requestId = null, argsDigest = null, clientId = null, clientName = null,
}) {
  return store.createAuditEvent({
    id: newId('aud'),
    workspaceId,
    actor,
    action,
    target,
    tool,
    outcome,
    ip,
    requestId,
    argsDigest,
    clientId,
    clientName,
    now: nowIso(),
  });
}

// --- Webhooks (HMAC-signed, at-least-once with retries) ---------------------

async function emitWebhookEvent(workspaceId, eventType, data = {}) {
  if (!WEBHOOK_MASTER_SECRET) return;
  const webhooks = (await store.listWebhooks(workspaceId))
    .filter((w) => w.active && webhookEventAllowed(w, eventType))
    .slice(0, WEBHOOK_MAX_PER_WORKSPACE);
  if (webhooks.length === 0) return;
  // Bound the per-workspace backlog so one tenant cannot fill the queue and
  // starve other tenants' deliveries.
  if (typeof store.countPendingWebhookDeliveries === 'function') {
    const pending = await store.countPendingWebhookDeliveries(workspaceId);
    if (pending + webhooks.length > WEBHOOK_MAX_PENDING_PER_WORKSPACE) return;
  }
  const now = nowIso();
  const eventId = newId('evtwh');
  const payload = buildWebhookEvent({ eventId, eventType, workspaceId, data, now });
  for (const hook of webhooks) {
    await store.createWebhookDelivery({
      id: newId('whd'),
      workspaceId,
      webhookId: hook.id,
      eventId,
      eventType,
      payload,
      status: 'pending',
      nextAttemptAt: now,
      now,
    });
  }
  setImmediate(() => { deliverDueWebhooks().catch(() => {}); });
}

let webhookWorkerBusy = false;
// POST with the validated IP pinned as the connection target. Node's HTTP
// client uses the supplied `lookup` instead of resolving the hostname again,
// so a DNS answer that changes between validation and connect cannot redirect
// the request to a private address.
function postWebhookPinned(url, { headers, body, address, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const mod = target.protocol === 'https:' ? https : http;
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const req = mod.request({
      protocol: target.protocol,
      hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        ...headers,
        host: target.host,
        'content-length': Buffer.byteLength(body),
      },
      lookup: pinnedLookup(address),
      servername: target.protocol === 'https:' ? hostname : undefined,
    }, (res) => {
      res.resume();
      res.on('end', () => finish(resolve, { status: res.statusCode }));
      res.on('error', (err) => finish(reject, err));
      res.on('aborted', () => finish(reject, new Error('webhook_response_aborted')));
      res.on('close', () => {
        if (!res.complete) finish(reject, new Error('webhook_response_incomplete'));
      });
    });
    timer = setTimeout(() => {
      const err = new Error('webhook_timeout');
      err.code = 'ETIMEDOUT';
      finish(reject, err);
      req.destroy(err);
    }, timeoutMs);
    timer.unref?.();
    req.on('error', (err) => finish(reject, err));
    req.end(body);
  });
}

async function deliverOneWebhook(delivery, { timeoutMs = WEBHOOK_TIMEOUT_MS } = {}) {
  const hook = await store.getWebhook(delivery.workspace_id, delivery.webhook_id);
  if (!hook || !hook.active) {
    await store.updateWebhookDelivery(delivery.id, { status: 'dropped', last_error: 'webhook_inactive' });
    return;
  }
  if (!WEBHOOK_MASTER_SECRET) {
    await store.updateWebhookDelivery(delivery.id, { status: 'failed', last_error: 'no_signing_secret' });
    return;
  }
  const secret = deriveWebhookSecret(hook.id, WEBHOOK_MASTER_SECRET);
  const body = JSON.stringify(delivery.payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signWebhookPayload({ secret, timestamp, body });
  const attempts = Number(delivery.attempts || 0) + 1;
  let ok = false;
  let status = null;
  let error = null;
  // Re-check the target at delivery time (DNS may have changed) and never
  // follow redirects, so an attacker cannot bounce to a private address.
  let pinnedTarget;
  try {
    pinnedTarget = await assertWebhookTargetAllowed(hook.url, { allowLoopback: DEV_INSECURE });
  } catch (err) {
    await store.updateWebhookDelivery(delivery.id, {
      status: 'failed',
      attempts,
      last_status: null,
      last_error: String(err?.message || 'blocked_target').slice(0, 200),
      next_attempt_at: null,
    });
    return;
  }
  try {
    const res = await postWebhookPinned(hook.url, {
      headers: {
        'content-type': 'application/json',
        [WEBHOOK_SIGNATURE_HEADER]: signature,
        [WEBHOOK_EVENT_HEADER]: delivery.event_type,
        [WEBHOOK_DELIVERY_HEADER]: delivery.id,
        [WEBHOOK_TIMESTAMP_HEADER]: String(timestamp),
      },
      body,
      address: pinnedTarget.address,
      timeoutMs,
    });
    status = res.status;
    if (status >= 300 && status < 400) {
      ok = false;
      error = `redirect_${status}`;
    } else {
      ok = status >= 200 && status < 300;
      if (!ok) error = `http_${status}`;
    }
  } catch (err) {
    error = String(err?.message || 'fetch_failed').slice(0, 200);
  }
  if (ok) {
    await store.updateWebhookDelivery(delivery.id, {
      status: 'delivered',
      attempts,
      last_status: status,
      last_error: null,
      delivered_at: nowIso(),
      next_attempt_at: null,
    });
  } else if (attempts >= WEBHOOK_MAX_ATTEMPTS || String(error || '').startsWith('redirect_')) {
    await store.updateWebhookDelivery(delivery.id, {
      status: 'failed',
      attempts,
      last_status: status,
      last_error: error,
      next_attempt_at: null,
    });
  } else {
    const nextAt = new Date(Date.now() + webhookBackoffMs(attempts, WEBHOOK_BACKOFF_MS)).toISOString();
    await store.updateWebhookDelivery(delivery.id, {
      status: 'retry',
      attempts,
      last_status: status,
      last_error: error,
      next_attempt_at: nextAt,
    });
  }
}

// Fair scheduler: interleave due deliveries across workspaces and cap how many
// one workspace can take per tick, with bounded concurrency. A tenant with slow
// endpoints cannot monopolize the worker.
async function deliverDueWebhooks() {
  if (webhookWorkerBusy) return;
  webhookWorkerBusy = true;
  try {
    const deadline = Date.now() + WEBHOOK_TICK_TIMEOUT_MS;
    const due = await store.listDueWebhookDeliveries({
      now: nowIso(),
      limit: WEBHOOK_FETCH_LIMIT,
      perWorkspaceLimit: WEBHOOK_MAX_PER_WORKSPACE_PER_TICK,
    });
    if (due.length === 0) return;
    const byWorkspace = new Map();
    for (const delivery of due) {
      const list = byWorkspace.get(delivery.workspace_id) || [];
      if (list.length < WEBHOOK_MAX_PER_WORKSPACE_PER_TICK) list.push(delivery);
      byWorkspace.set(delivery.workspace_id, list);
    }
    const queues = [...byWorkspace.values()];
    const selected = [];
    for (let idx = 0; selected.length < 100; idx += 1) {
      let added = false;
      for (const queue of queues) {
        if (queue[idx]) {
          selected.push(queue[idx]);
          added = true;
        }
      }
      if (!added) break;
    }
    let next = 0;
    const workers = Array.from({ length: Math.min(WEBHOOK_WORKER_CONCURRENCY, selected.length) }, async () => {
      for (;;) {
        if (Date.now() >= deadline) return;
        const i = next;
        next += 1;
        if (i >= selected.length) return;
        try {
          const remaining = Math.max(1, deadline - Date.now());
          await deliverOneWebhook(selected[i], {
            timeoutMs: Math.min(WEBHOOK_TIMEOUT_MS, remaining),
          });
        } catch {
          // Keep the worker alive; a later tick retries the row.
        }
      }
    });
    let tickTimer = null;
    const tickTimeout = new Promise((resolve) => {
      tickTimer = setTimeout(() => {
        console.error('[workforce] webhook tick exceeded its time budget');
        resolve();
      }, WEBHOOK_TICK_TIMEOUT_MS + 1000);
      tickTimer.unref?.();
    });
    try {
      await Promise.race([Promise.all(workers), tickTimeout]);
    } finally {
      clearTimeout(tickTimer);
    }
  } finally {
    webhookWorkerBusy = false;
  }
}

const webhookTimer = setInterval(() => { deliverDueWebhooks().catch(() => {}); }, WEBHOOK_INTERVAL_MS);
webhookTimer.unref?.();

// Drift/stale scanning is a write operation, so it runs on a schedule rather
// than inside read-only status requests. Webhook events raised by the scan are
// emitted here.
let driftScanBusy = false;
async function runScheduledDrift() {
  if (driftScanBusy) return;
  if (typeof store.listWorkspaceIds !== 'function') return;
  driftScanBusy = true;
  try {
    const ids = await store.listWorkspaceIds();
    for (const workspaceId of ids) {
      try {
        const wf = store.forWorkspace(workspaceId);
        const events = await wf.runDriftScan();
        for (const evt of Array.isArray(events) ? events : []) {
          await emitWebhookEvent(workspaceId, evt.type, {
            employee_id: evt.employee_id,
            ...(evt.data || {}),
          });
        }
      } catch {
        // One workspace failing must not stop the scan for the rest.
      }
    }
  } finally {
    driftScanBusy = false;
  }
}
const driftTimer = setInterval(() => { runScheduledDrift().catch(() => {}); }, DRIFT_INTERVAL_MS);
driftTimer.unref?.();

// Expired fixed-window rate-limit rows are pruned on a schedule (Firestore
// also has a TTL policy on expiresAt).
const rateLimitPruneTimer = setInterval(() => {
  if (typeof store.pruneRateLimits !== 'function') return;
  Promise.resolve()
    .then(() => store.pruneRateLimits({ now: nowIso() }))
    .catch((err) => {
      console.error('[workforce] rate-limit prune failed:', err && err.message ? err.message : String(err));
    });
}, RATE_LIMIT_PRUNE_INTERVAL_MS);
rateLimitPruneTimer.unref?.();

async function authenticateKeyRequest(req) {
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const failKey = `keyfail:${ip}`;
  // Failed-auth limit is checked before any prefix lookup so a bad key cannot
  // be used to hammer the store.
  const failState = await keyFailedAuthLimiter.peek(failKey);
  if (!failState.allowed) {
    return { error: 'rate_limited', retryAfter: failState.retryAfter };
  }
  const token = parseBearerToken(req);
  if (!token) {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized' };
  }
  const match = WORKFORCE_KEY_RE.exec(token);
  if (!match) {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized' };
  }
  const prefix = match[1];
  const digest = hashApiKey(token);

  // Keys M0.2 dual-accept: unified workspace_keys store first. Read errors
  // fail closed (503) and never fall through to legacy keys. If the prefix
  // matches a unified row, a hash mismatch rejects without legacy fallback.
  let unified = [];
  try {
    unified = await store.findWorkspaceKeysByPrefix(prefix);
  } catch (err) {
    console.error('[workforce] workspace_keys lookup failed:', err && err.message ? err.message : String(err));
    return {
      error: 'key_store_unavailable',
      status: 503,
      code: 'key_store_unavailable',
      message: 'Key store unavailable',
    };
  }
  if (Array.isArray(unified) && unified.length > 0) {
    let unifiedMatch = null;
    for (const candidate of unified) {
      if (candidate && typeof candidate.key_hash === 'string' && safeEqual(candidate.key_hash, digest)) {
        unifiedMatch = candidate;
        break;
      }
    }
    if (!unifiedMatch || unifiedMatch.revoked_at) {
      await keyFailedAuthLimiter.hit(failKey);
      return { error: 'unauthorized' };
    }
    unifiedMatch.key_source = 'unified';
    return finishKeyAuth(unifiedMatch, { ip, failKey });
  }

  // No unified row: fall through to the legacy workforce_api_keys store.
  let candidates = [];
  try {
    candidates = await store.findApiKeysByPrefix(prefix);
  } catch {
    candidates = [];
  }
  let matched = null;
  for (const candidate of candidates) {
    if (candidate && typeof candidate.key_hash === 'string' && safeEqual(candidate.key_hash, digest)) {
      matched = candidate;
    }
  }
  if (!matched || matched.revoked_at) {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized' };
  }
  matched.key_source = 'legacy';
  return finishKeyAuth(matched, { ip, failKey });
}

async function finishKeyAuth(matched, { ip, failKey }) {
  const workspace = await store.resolveWorkspace(matched.workspace_id);
  if (!workspace) {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized' };
  }
  // SEC-02: reject key auth while the workspace is being purged.
  if (workspace.purging_at) {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized' };
  }
  // Keys M0: archived workspaces reject all API keys with 403 workspace_archived.
  if (workspace.archived_at) {
    return {
      error: 'workspace_archived',
      status: 403,
      code: 'workspace_archived',
      message: 'Workspace is archived',
    };
  }
  const lastUsedMs = matched.last_used_at ? Date.parse(matched.last_used_at) : 0;
  if (!lastUsedMs || Date.now() - lastUsedMs >= API_KEY_TOUCH_MS) {
    if (matched.key_source === 'unified') {
      await store.touchWorkspaceKey(matched.id, { now: nowIso() });
    } else {
      await store.touchApiKey(matched.id, { now: nowIso() });
    }
  }
  const limited = await keyReadLimiter.hit(`key:${matched.prefix}`);
  if (!limited.allowed) return { error: 'rate_limited', retryAfter: limited.retryAfter };
  return { key: matched, workspace, ip };
}

function sendBearerAuthFailure(res, { status = 401, retryAfter = null, message = 'Unauthorized', code = null } = {}) {
  if (status === 429) {
    if (retryAfter !== null) res.setHeader('retry-after', String(retryAfter));
    sendJson(res, 429, { error: 'Too many requests', retry_after: retryAfter });
    return;
  }
  if (status === 403 || status === 503) {
    sendJson(res, status, { error: message, ...(code ? { code } : {}) });
    return;
  }
  res.setHeader(
    'www-authenticate',
    `Bearer realm="workforce", resource_metadata="${oauthResourceMetadataUrl()}"`
  );
  sendJson(res, status, { error: message });
}

function clampChangeLimit(raw, fallback = 100, max = 200) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new HttpError(400, 'limit must be a number');
  return Math.max(1, Math.min(max, Math.trunc(n)));
}

function keyedEmployeeOut(e) {
  return {
    id: e.id,
    display_name: e.display_name ?? null,
    title: e.title ?? null,
    role_key: e.role_key ?? null,
    agent_handle: e.agent_handle ?? null,
    team_id: e.team_id ?? null,
    position_id: e.position_id ?? null,
    reports_to_employee_id: e.reports_to_employee_id ?? null,
    manager_employee_id: e.manager_employee_id ?? null,
    program: e.program ?? null,
    model: e.model ?? null,
    tools: Array.isArray(e.tools) ? e.tools : [],
    instructions: e.instructions ?? null,
    state: e.state ?? 'draft',
  };
}

async function buildKeyedOrgSnapshot(wf) {
  const [chart, summary, changes, teams, positions, edges, contracts] = await Promise.all([
    wf.getChart(),
    wf.getSummary(),
    wf.listSyncChanges({ limit: 100000 }),
    wf.listTeams(),
    wf.listPositions(),
    wf.listReportingEdges(),
    wf.listContracts(),
  ]);
  const chartEmployees = [
    ...chart.teams.flatMap((t) => t.employees || []),
    ...(chart.unassigned_employees || []),
  ];
  const maxChangeVersion = changes.reduce((max, c) => Math.max(max, Number(c.version) || 0), 0);
  const now = nowIso();
  const activeEdges = edges.filter((e) => !e.effective_to || String(e.effective_to) > now);
  return {
    org: chart.org,
    teams: teams.map((t) => ({
      id: t.id,
      name: t.name,
      slug: t.slug ?? null,
      parent_team_id: t.parent_team_id ?? null,
      lead_employee_id: t.lead_employee_id ?? null,
      charter: t.charter ?? null,
    })),
    positions: positions.map((p) => ({
      id: p.id,
      team_id: p.team_id ?? null,
      title: p.title,
      role_key: p.role_key ?? null,
      reports_to_position_id: p.reports_to_position_id ?? null,
      status: p.status ?? 'open',
    })),
    employees: chartEmployees.map(keyedEmployeeOut),
    reporting_edges: activeEdges.map((e) => ({
      employee_id: e.employee_id,
      manager_employee_id: e.manager_employee_id,
      kind: e.kind ?? 'line',
      effective_from: e.effective_from ?? null,
      effective_to: e.effective_to ?? null,
    })),
    contracts: contracts.map((c) => ({
      id: c.id,
      employee_id: c.employee_id,
      type: c.type,
      terms_ref: c.terms_ref ?? null,
      start_date: c.start_date ?? null,
      end_date: c.end_date ?? null,
      status: c.status ?? 'active',
    })),
    cursor: encodeCursor(maxChangeVersion),
    version: summary.version ?? null,
    generated_at: now,
  };
}

async function buildKeyedChangeFeed(wf, { cursor = null, limit = 100 } = {}) {
  const startVersion = decodeCursor(cursor);
  const all = await wf.listSyncChanges({ limit: 100000 });
  const filtered = all
    .filter((c) => Number(c.version || 0) > startVersion)
    .sort((a, b) => Number(a.version || 0) - Number(b.version || 0)
      || String(a.id || '').localeCompare(String(b.id || '')));
  const page = filtered.slice(0, limit);
  const lastVersion = page.length ? Number(page[page.length - 1].version || 0) : startVersion;
  return {
    changes: page.map((c) => ({
      change_id: c.id,
      entity: c.entity,
      entity_id: c.entity_id ?? null,
      op: c.op,
      payload: c.payload ?? {},
      version: c.version ?? null,
      created_at: c.created_at ?? null,
    })),
    next_cursor: encodeCursor(lastVersion),
    has_more: filtered.length > page.length,
  };
}

async function buildKeyedSyncStatus(wf, workspaceId) {
  // Read path is pure: no drift scan, no writes, no webhook emission. Drift
  // runs from the scheduled worker (runScheduledDrift) and write paths.
  const status = await wf.getSyncStatus({ scan: false });
  delete status._events;
  return status;
}

async function runKeyedTool(name, args, { key, workspace, wf }) {
  if (name === 'whoami') {
    return {
      prefix: key.prefix,
      label: key.label ?? null,
      scopes: normalizeStoredScopes(key.scopes),
      workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name },
      auth: 'workspace_key',
      generated_at: nowIso(),
    };
  }
  if (name === 'get_org_snapshot') return buildKeyedOrgSnapshot(wf);
  if (name === 'get_change_feed') {
    const limit = clampChangeLimit(args.limit, 100, 200);
    return buildKeyedChangeFeed(wf, { cursor: args.cursor ?? null, limit });
  }
  if (name === 'get_sync_status') return buildKeyedSyncStatus(wf, workspace.id);
  if (name === 'submit_sync_report') {
    const reportArgs = { ...args };
    delete reportArgs.workspace_id;
    const result = await wf.applySyncReport(reportArgs, { actor: `key:${key.prefix}` });
    const events = Array.isArray(result.events) ? result.events : [];
    delete result.events;
    for (const evt of events) {
      await emitWebhookEvent(workspace.id, evt.type, {
        employee_id: evt.employee_id,
        ...(evt.data || {}),
      });
    }
    return result;
  }
  if (name === 'report_usage') {
    return wf.recordUsage(args, { actor: `key:${key.prefix}` });
  }
  throw new HttpError(400, `Unknown tool: ${name}`);
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data = undefined) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error };
}

function toolTextResult(value, { isError = false } = {}) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function authenticateMcp(req) {
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const token = parseBearerToken(req);
  if (!token) return { error: 'unauthorized', ip };
  if (WORKFORCE_KEY_RE.test(token)) {
    const auth = await authenticateKeyRequest(req);
    if (auth.error) return { ...auth, ip };
    // Key the MCP budget to the workspace so creating more keys does not
    // multiply the per-user budget.
    const keyUserLimit = await mcpUserLimiter.hit(`user:key:${auth.workspace.id}`);
    if (!keyUserLimit.allowed) return { error: 'rate_limited', retryAfter: keyUserLimit.retryAfter, ip };
    return {
      type: 'key',
      key: auth.key,
      workspace: auth.workspace,
      scopes: normalizeStoredScopes(auth.key.scopes),
      actor: `key:${auth.key.prefix}`,
      clientId: null,
      clientName: 'workspace_key',
      ip,
      rateKey: auth.key.prefix,
    };
  }
  const failKey = `mcpfail:${ip}`;
  const failState = await keyFailedAuthLimiter.peek(failKey);
  if (!failState.allowed) return { error: 'rate_limited', retryAfter: failState.retryAfter, ip };
  const tokenHash = sha256(token);
  let data = null;
  try {
    data = await store.getOauthToken(tokenHash);
  } catch {
    data = null;
  }
  if (!data || data.kind !== 'access') {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized', ip };
  }
  const client = data.client_id ? await store.getOauthClient(data.client_id) : null;
  if (!client) {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized', ip };
  }
  let user = data.email ? await store.getUserByEmail(data.email) : null;
  if (!user && data.subject) user = await store.getUserByGoogleSub(data.subject);
  if (!user) {
    await keyFailedAuthLimiter.hit(failKey);
    return { error: 'unauthorized', ip };
  }
  // Budgets are keyed to the stable session identity, not the rotating access
  // token hash, so a refresh cannot reset the bucket.
  const sessionKey = data.session_id ? `session:${data.session_id}` : `token:${tokenHash.slice(0, 16)}`;
  const readLimit = await oauthReadLimiter.hit(`oauthread:${sessionKey}`);
  if (!readLimit.allowed) return { error: 'rate_limited', retryAfter: readLimit.retryAfter, ip };
  const userLimit = await mcpUserLimiter.hit(`user:${user.id}`);
  if (!userLimit.allowed) return { error: 'rate_limited', retryAfter: userLimit.retryAfter, ip };
  return {
    type: 'oauth',
    token: data,
    tokenHash,
    client,
    user,
    scopes: Array.isArray(data.scopes) ? data.scopes : [],
    actor: data.email || user.email || user.id,
    clientId: client.client_id,
    clientName: client.client_name || client.client_id,
    ip,
    rateKey: sessionKey,
  };
}

async function runOAuthTool(name, args, { principal, workspace, membership, wf }) {
  if (name === 'whoami') {
    const memberships = await store.listUserWorkspaces(principal.user.id);
    return {
      email: principal.user.email,
      name: principal.user.name ?? null,
      client_id: principal.clientId,
      client_name: principal.clientName,
      scopes: principal.scopes,
      workspaces: memberships.map((m) => ({
        id: m.workspace.id,
        name: m.workspace.name,
        slug: m.workspace.slug,
        role: m.role,
      })),
      token_expires_at: principal.token.expires_at ?? null,
      auth: 'oauth',
      generated_at: nowIso(),
    };
  }
  if (name === 'get_org_snapshot') return buildKeyedOrgSnapshot(wf);
  if (name === 'get_change_feed') {
    const limit = clampChangeLimit(args.limit, 100, 200);
    return buildKeyedChangeFeed(wf, { cursor: args.cursor ?? null, limit });
  }
  if (name === 'get_sync_status') return buildKeyedSyncStatus(wf, workspace.id);
  if (name === 'submit_sync_report') {
    const reportArgs = { ...args };
    delete reportArgs.workspace_id;
    const result = await wf.applySyncReport(reportArgs, { actor: principal.actor });
    const events = Array.isArray(result.events) ? result.events : [];
    delete result.events;
    for (const evt of events) {
      await emitWebhookEvent(workspace.id, evt.type, {
        employee_id: evt.employee_id,
        ...(evt.data || {}),
      });
    }
    return result;
  }
  if (name === 'report_usage') {
    return wf.recordUsage(args, { actor: principal.actor });
  }
  throw new HttpError(400, `Unknown tool: ${name}`);
}

async function handleMcp(req, res, method) {
  if (method !== 'POST') {
    res.setHeader('allow', 'POST');
    sendJson(res, 405, { error: 'Method not allowed; POST JSON-RPC to /mcp' });
    return;
  }
  const auth = await authenticateMcp(req);
  if (auth.error === 'rate_limited') {
    sendBearerAuthFailure(res, { status: 429, retryAfter: auth.retryAfter });
    return;
  }
  if (auth.error) {
    sendBearerAuthFailure(res, {
      status: auth.status || 401,
      code: auth.code || null,
      message: auth.message || 'Unauthorized',
    });
    return;
  }
  const principal = auth;
  const requestId = String(res.getHeader('x-request-id') || '') || null;
  const raw = await readRawBody(req);
  let message;
  try {
    message = raw.trim() ? JSON.parse(raw) : null;
  } catch {
    sendJson(res, 200, rpcError(null, -32700, 'Parse error'));
    return;
  }
  const respond = (status, body, headers = {}) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    if (body === null) {
      res.writeHead(202, { 'cache-control': 'no-store', 'content-length': 0 });
      res.end();
      return;
    }
    sendJson(res, status, body);
  };
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    respond(200, rpcError(null, -32600, 'Invalid Request'));
    return;
  }
  const { id, method: rpcMethod, params } = message;
  const isNotification = !Object.prototype.hasOwnProperty.call(message, 'id');
  if (typeof rpcMethod !== 'string' || !rpcMethod) {
    respond(isNotification ? 202 : 200, isNotification ? null : rpcError(id, -32600, 'Invalid Request'));
    return;
  }
  if (rpcMethod.startsWith('notifications/')) {
    respond(202, null);
    return;
  }
  if (rpcMethod === 'initialize') {
    const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
    respond(200, rpcResult(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'tenon-workforce', version: WORKFORCE_VERSION },
      instructions: 'Tenon Workforce MCP. OAuth 2.1 (Google delegation) or workspace key. Six tools: whoami, get_org_snapshot, get_change_feed, get_sync_status, submit_sync_report, report_usage. No destructive tools.',
    }));
    return;
  }
  if (rpcMethod === 'ping') {
    respond(200, rpcResult(id, {}));
    return;
  }
  if (rpcMethod === 'tools/list') {
    const tools = WORKFORCE_MCP_TOOLS
      .filter((tool) => principal.scopes.includes(tool.scope))
      .map(({ scope, ...tool }) => tool);
    respond(200, rpcResult(id, { tools }));
    return;
  }
  if (rpcMethod === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {};
    const digest = argsDigest(args);
    const memberships = principal.type === 'oauth'
      ? await store.listUserWorkspaces(principal.user.id)
      : [];
    const fallbackWorkspaceId = principal.type === 'key'
      ? principal.workspace.id
      : (memberships[0]?.workspace?.id || null);
    const audit = (outcome, workspaceId = fallbackWorkspaceId) => {
      if (!workspaceId) return Promise.resolve(null);
      return writeAudit(workspaceId, {
        actor: principal.actor,
        action: 'mcp.tools/call',
        target: typeof name === 'string' ? name : null,
        tool: typeof name === 'string' ? name : null,
        outcome,
        ip: principal.ip,
        requestId,
        argsDigest: digest,
        clientId: principal.clientId,
        clientName: principal.clientName,
      });
    };
    if (typeof name !== 'string' || !name) {
      await audit('error');
      respond(200, rpcError(id, -32602, 'Invalid params: tool name is required'));
      return;
    }
    const tool = WORKFORCE_MCP_TOOLS.find((t) => t.name === name);
    if (!tool) {
      await audit('error');
      respond(200, rpcError(id, -32602, `Unknown tool: ${name}`));
      return;
    }
    let workspace = null;
    let membership = null;
    let wf = null;
    if (principal.type === 'key') {
      workspace = principal.workspace;
      if (Object.prototype.hasOwnProperty.call(args, 'workspace_id')
        && ![principal.key.workspace_id, workspace.id, workspace.slug].includes(args.workspace_id)) {
        await audit('not_found', workspace.id);
        respond(404, rpcError(id, -32004, 'Not found'));
        return;
      }
      wf = store.forWorkspace(workspace.id);
    } else if (name !== 'whoami') {
      const ref = typeof args.workspace_id === 'string' ? args.workspace_id.trim() : '';
      if (!ref) {
        await audit('error');
        respond(200, rpcError(id, -32602, 'Invalid params: workspace_id is required'));
        return;
      }
      const found = await store.resolveWorkspace(ref);
      if (!found) {
        await audit('not_found');
        respond(404, rpcError(id, -32004, 'Not found'));
        return;
      }
      const member = await store.getMembership(found.id, principal.user.id);
      if (!member) {
        await audit('not_found');
        respond(404, rpcError(id, -32004, 'Not found'));
        return;
      }
      workspace = found;
      membership = member;
      wf = store.forWorkspace(found.id);
    }
    if (!principal.scopes.includes(tool.scope)) {
      await audit('insufficient_scope', workspace?.id);
      respond(403, rpcError(id, -32003, 'insufficient_scope'), {
        'www-authenticate': `Bearer error="insufficient_scope", scope="${tool.scope}"`,
      });
      return;
    }
    if (principal.type === 'oauth' && tool.scope === OAUTH_WRITE_SCOPE
      && (!membership || !['owner', 'admin'].includes(membership.role))) {
      await audit('insufficient_scope', workspace?.id);
      respond(403, rpcError(id, -32003, 'insufficient_scope'), {
        'www-authenticate': `Bearer error="insufficient_scope", scope="${tool.scope}"`,
      });
      return;
    }
    if (tool.scope === OAUTH_WRITE_SCOPE) {
      const writeLimit = principal.type === 'key'
        ? await keyWriteLimiter.hit(`keywrite:${principal.key.prefix}`)
        : await oauthWriteLimiter.hit(`oauthwrite:${principal.rateKey}`);
      if (!writeLimit.allowed) {
        await audit('rate_limited', workspace?.id);
        respond(429, rpcError(id, -32000, 'Rate limit exceeded'), {
          'retry-after': String(writeLimit.retryAfter),
        });
        return;
      }
    }
    try {
      const result = principal.type === 'key'
        ? await runKeyedTool(name, args, { key: principal.key, workspace, wf })
        : await runOAuthTool(name, args, { principal, workspace, membership, wf });
      await audit('ok', workspace?.id);
      respond(200, rpcResult(id, toolTextResult(result)));
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        await audit('not_found', workspace?.id);
        respond(404, rpcError(id, -32004, 'Not found'));
        return;
      }
      if (err instanceof HttpError && err.status === 403) {
        await audit('insufficient_scope', workspace?.id);
        respond(403, rpcError(id, -32003, 'insufficient_scope'), {
          'www-authenticate': `Bearer error="insufficient_scope", scope="${tool.scope}"`,
        });
        return;
      }
      await audit('error', workspace?.id);
      if (err instanceof HttpError && (err.code === 'invalid_cursor' || err.status === 400 || err.status === 409)) {
        respond(200, rpcError(id, -32602, err.message));
        return;
      }
      respond(200, rpcError(id, -32603, 'Internal error'));
    }
    return;
  }
  if (isNotification) {
    respond(202, null);
    return;
  }
  respond(200, rpcError(id, -32601, `Method not found: ${rpcMethod}`));
}

async function handleBearerSync(req, res, url, seg, method) {
  const endpoint = seg[2];
  const auth = await authenticateKeyRequest(req);
  if (auth.error === 'rate_limited') {
    sendBearerAuthFailure(res, { status: 429, retryAfter: auth.retryAfter });
    return;
  }
  if (auth.error) {
    sendBearerAuthFailure(res, {
      status: auth.status || 401,
      code: auth.code || null,
      message: auth.message || 'Unauthorized',
    });
    return;
  }
  const key = auth.key;
  const wf = store.forWorkspace(auth.workspace.id);
  if (endpoint === 'org') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (!keyHasScope(key, 'workforce:read')) {
      res.setHeader('www-authenticate', 'Bearer error="insufficient_scope", scope="workforce:read"');
      sendJson(res, 403, { error: 'insufficient_scope' });
      return;
    }
    const snapshot = await buildKeyedOrgSnapshot(wf);
    const since = url.searchParams.get('since');
    if (since === null || since === '') {
      sendJson(res, 200, {
        ...snapshot,
        changes: [],
        next_cursor: snapshot.cursor,
        has_more: false,
      });
      return;
    }
    const limit = clampChangeLimit(url.searchParams.get('limit'), 200, 200);
    const feed = await buildKeyedChangeFeed(wf, { cursor: since, limit });
    sendJson(res, 200, {
      ...snapshot,
      changes: feed.changes,
      next_cursor: feed.next_cursor,
      has_more: feed.has_more,
    });
    return;
  }
  if (endpoint === 'status') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (!keyHasScope(key, 'workforce:read')) {
      res.setHeader('www-authenticate', 'Bearer error="insufficient_scope", scope="workforce:read"');
      sendJson(res, 403, { error: 'insufficient_scope' });
      return;
    }
    sendJson(res, 200, await buildKeyedSyncStatus(wf, auth.workspace.id));
    return;
  }
  if (endpoint === 'report') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (!keyHasScope(key, 'workforce:sync')) {
      res.setHeader('www-authenticate', 'Bearer error="insufficient_scope", scope="workforce:sync"');
      sendJson(res, 403, { error: 'insufficient_scope' });
      return;
    }
    const writeLimit = await keyWriteLimiter.hit(`keywrite:${key.prefix}`);
    if (!writeLimit.allowed) {
      res.setHeader('retry-after', String(writeLimit.retryAfter));
      sendJson(res, 429, { error: 'Rate limit exceeded', retry_after: writeLimit.retryAfter });
      return;
    }
    const body = await readBody(req);
    const actor = `key:${key.prefix}`;
    const result = await wf.applySyncReport(body, { actor });
    const events = Array.isArray(result.events) ? result.events : [];
    delete result.events;
    for (const evt of events) {
      await emitWebhookEvent(auth.workspace.id, evt.type, {
        employee_id: evt.employee_id,
        ...(evt.data || {}),
      });
    }
    await writeAudit(auth.workspace.id, {
      actor,
      action: 'sync.report',
      target: result.report_id || null,
      outcome: result.idempotent ? 'idempotent' : 'ok',
      ...requestMeta(req, res),
      argsDigest: argsDigest({ report_id: body.report_id }),
    });
    sendJson(res, 200, result);
    return;
  }
  throw new HttpError(404, 'Not found');
}

async function handleBearerSyncOrg(req, res, url, method) {
  await handleBearerSync(req, res, url, ['api', 'sync', 'org'], method);
}

// --- OAuth 2.1 authorization server (Google delegation) ---------------------

function oauthIssuer() {
  return String(PUBLIC_URL || 'https://crew.tenon.page').replace(/\/+$/, '');
}

function oauthResourceMetadataUrl() {
  return `${oauthIssuer()}/.well-known/oauth-protected-resource`;
}

function sendOAuthJson(res, status, payload, headers = {}) {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  sendJson(res, status, payload);
}

function sendOAuthError(res, status, error, description = undefined, headers = {}) {
  const payload = { error };
  if (description) payload.error_description = description;
  sendOAuthJson(res, status, payload, headers);
}

function consentCookieHeader(nonce) {
  return `${CONSENT_COOKIE}=${nonce}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${CONSENT_TTL_SECONDS}; Secure`;
}

function oauthAuthorizeUrl(base, params) {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

async function readOAuthBody(req) {
  const rawType = req.headers['content-type'];
  const type = typeof rawType === 'string' ? rawType.split(';')[0].trim().toLowerCase() : '';
  if (type === 'application/x-www-form-urlencoded') return readFormBody(req);
  if (type === 'application/json') return readBody(req);
  // Tolerate clients that omit the content-type on the token endpoint.
  return readBody(req);
}

function handleOAuthProtectedResourceMetadata(req, res) {
  sendOAuthJson(res, 200, {
    resource: `${oauthIssuer()}/mcp`,
    authorization_servers: [oauthIssuer()],
    scopes_supported: OAUTH_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'Tenon Workforce MCP',
  });
}

function handleOAuthServerMetadata(req, res) {
  const issuer = oauthIssuer();
  sendOAuthJson(res, 200, {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: OAUTH_SCOPES,
    service_documentation: `${issuer}/`,
  });
}

async function handleOAuthRegister(req, res) {
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const limit = await oauthRegisterLimiter.hit(`register:${ip}`);
  if (!limit.allowed) {
    res.setHeader('retry-after', String(limit.retryAfter));
    sendOAuthError(res, 429, 'too_many_requests', 'Registration rate limit exceeded');
    return;
  }
  const body = await readBody(req);
  const rawUris = body.redirect_uris;
  if (!Array.isArray(rawUris) || rawUris.length === 0) {
    sendOAuthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be a non-empty array');
    return;
  }
  if (rawUris.length > 10) {
    sendOAuthError(res, 400, 'invalid_redirect_uri', 'Too many redirect_uris (max 10)');
    return;
  }
  let redirectUris;
  try {
    redirectUris = rawUris.map((uri) => validateRedirectUri(uri));
  } catch (err) {
    sendOAuthError(res, 400, 'invalid_redirect_uri', err.message);
    return;
  }
  const authMethod = body.token_endpoint_auth_method === undefined ? 'none' : String(body.token_endpoint_auth_method);
  if (authMethod !== 'none') {
    sendOAuthError(res, 400, 'invalid_client_metadata', 'Only public clients (token_endpoint_auth_method=none) are supported');
    return;
  }
  const grantTypes = Array.isArray(body.grant_types) && body.grant_types.length
    ? body.grant_types
    : ['authorization_code', 'refresh_token'];
  if (grantTypes.some((g) => !['authorization_code', 'refresh_token'].includes(g))) {
    sendOAuthError(res, 400, 'invalid_client_metadata', 'Unsupported grant_types');
    return;
  }
  let scopes;
  try {
    scopes = body.scope === undefined || body.scope === null || body.scope === ''
      ? [OAUTH_DEFAULT_SCOPE]
      : normalizeOAuthScopes(body.scope);
  } catch (err) {
    sendOAuthError(res, 400, 'invalid_scope', err.message);
    return;
  }
  const clientName = typeof body.client_name === 'string' && body.client_name.trim()
    ? body.client_name.trim().slice(0, 120)
    : 'MCP client';
  const clientId = `wfclient_${randomOpaque(18)}`;
  const issuedAt = nowSeconds();
  const client = {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: grantTypes,
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: scopeString(scopes),
    client_id_issued_at: issuedAt,
  };
  await store.saveOauthClient({
    clientId,
    data: client,
    expiresAt: new Date((issuedAt + CLIENT_TTL_SECONDS) * 1000).toISOString(),
    now: nowIso(),
  });
  await writeAudit(OAUTH_AUDIT_WORKSPACE, {
    actor: 'oauth-client',
    action: 'oauth.client.register',
    target: clientId,
    outcome: 'ok',
    ip,
    clientId,
    clientName,
  });
  sendOAuthJson(res, 201, oauthClientOut(client), { 'cache-control': 'no-store' });
}

function consentPageHtml({ client, redirectUri, scopes, params, consentToken, error = null }) {
  const scopeRows = scopes.map((scope) => {
    if (scope === OAUTH_WRITE_SCOPE) {
      return `<li class="scope sync"><strong>${esc(scope)}</strong>: report runtime facts, acknowledge changes and record usage for your workspace. Requires a workspace owner or admin.</li>`;
    }
    return `<li class="scope"><strong>${esc(scope)}</strong>: read your workspace org, change feed and sync status.</li>`;
  }).join('');
  const hidden = Object.entries({ ...params, consent_token: consentToken })
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(String(v ?? ''))}">`).join('\n');
  const warning = scopes.includes(OAUTH_WRITE_SCOPE)
    ? `<p class="warn"><strong>This client can report runtime facts and acknowledge changes for your workspace.</strong></p>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${esc(client.client_name)}</title>
<style>body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f4f5f7;color:#1f2937;margin:0;padding:24px}
main{max-width:560px;margin:32px auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:20px 22px;box-shadow:0 2px 10px rgba(15,23,42,.06)}
h1{font-size:1.25rem;margin:0 0 6px}.meta{color:#6b7280;font-size:.86rem}
ul{padding-left:20px}.scope{margin:.4rem 0}.scope.sync{color:#991b1b}
.warn{background:#fee2e2;color:#991b1b;border:1px solid #fecaca;border-radius:8px;padding:10px 12px;font-weight:600}
.actions{display:flex;gap:10px;margin-top:18px}button{font:inherit;font-weight:700;padding:10px 16px;border-radius:8px;border:1px solid #d1d5db;background:#fff;cursor:pointer}
button.primary{background:#0F172A;color:#fff;border-color:#0F172A}.err{background:#fee2e2;color:#991b1b;padding:8px 10px;border-radius:8px}</style></head>
<body><main>
<h1>Authorize ${esc(client.client_name)}</h1>
<p class="meta">Client ID ${esc(client.client_id)} · redirects to <strong>${esc(redirectHost(redirectUri))}</strong></p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<p>This client is asking to access Tenon Workforce as your Google account.</p>
<ul>${scopeRows}</ul>
${warning}
<form method="post" action="/authorize">
${hidden}
<div class="actions"><button type="submit" name="decision" value="deny">Cancel</button><button class="primary" type="submit" name="decision" value="approve">Approve</button></div>
</form>
</main></body></html>`;
}

async function handleOAuthAuthorizeGet(req, res, url) {
  const clientId = url.searchParams.get('client_id') || '';
  const redirectUriRaw = url.searchParams.get('redirect_uri') || '';
  const responseType = url.searchParams.get('response_type') || '';
  const state = url.searchParams.get('state');
  const codeChallenge = url.searchParams.get('code_challenge') || '';
  const codeChallengeMethod = url.searchParams.get('code_challenge_method') || '';
  const client = clientId ? await store.getOauthClient(clientId) : null;
  if (!client) {
    sendOAuthError(res, 400, 'invalid_client', 'Unknown client_id');
    return;
  }
  if (!client.redirect_uris.includes(redirectUriRaw)) {
    sendOAuthError(res, 400, 'invalid_redirect_uri', 'redirect_uri is not registered for this client');
    return;
  }
  const redirectError = (error, description) => {
    const target = new URL(redirectUriRaw);
    target.searchParams.set('error', error);
    if (description) target.searchParams.set('error_description', description);
    if (state) target.searchParams.set('state', state);
    sendRedirect(res, target.toString(), 302);
  };
  if (responseType !== 'code') {
    redirectError('unsupported_response_type', 'response_type must be code');
    return;
  }
  if (codeChallengeMethod !== 'S256' || !codeChallenge) {
    redirectError('invalid_request', 'PKCE with S256 code_challenge is required');
    return;
  }
  let scopes;
  try {
    scopes = normalizeOAuthScopes(url.searchParams.get('scope'), { defaultScopes: [OAUTH_DEFAULT_SCOPE] });
  } catch (err) {
    redirectError('invalid_scope', err.message);
    return;
  }
  // The consent screen is the opt-in gate for workforce:sync; a client
  // registered with the default read scope may still request sync at consent.
  const secret = consentSecret();
  if (!secret) {
    sendOAuthError(res, 503, 'consent_unavailable', 'Consent signing secret is not configured');
    return;
  }
  const params = {
    client_id: client.client_id,
    redirect_uri: redirectUriRaw,
    response_type: 'code',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state: state || '',
    scope: scopeString(scopes),
    resource: url.searchParams.get('resource') || `${oauthIssuer()}/mcp`,
  };
  const nonce = randomOpaque(16);
  const consentToken = makeConsentToken({ params, nonce, secret });
  res.setHeader('Set-Cookie', consentCookieHeader(nonce));
  res.setHeader('cache-control', 'no-store');
  sendHtml(res, 200, consentPageHtml({ client, redirectUri: redirectUriRaw, scopes, params, consentToken }));
}

async function handleOAuthAuthorizePost(req, res) {
  const form = await readFormBody(req);
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const secret = consentSecret();
  if (!secret) {
    sendOAuthError(res, 503, 'consent_unavailable', 'Consent signing secret is not configured');
    return;
  }
  // Both approve and deny must be bound to a verified consent token and the
  // browser cookie, and may only redirect to a redirect_uri registered for the
  // client. Never redirect to an unvalidated form value.
  const payload = verifyConsentToken({ token: form.consent_token, secret });
  if (!payload) {
    sendOAuthError(res, 400, 'invalid_request', 'Consent token is invalid or expired');
    return;
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  if (!cookies[CONSENT_COOKIE] || !safeEqual(cookies[CONSENT_COOKIE], payload.n)) {
    sendOAuthError(res, 400, 'invalid_request', 'Consent is not bound to this browser');
    return;
  }
  const p = payload.p || {};
  for (const key of ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource']) {
    if ((form[key] || '') !== (p[key] || '')) {
      sendOAuthError(res, 400, 'invalid_request', 'Consent parameters do not match the authorization request');
      return;
    }
  }
  const client = await store.getOauthClient(p.client_id);
  if (!client || !client.redirect_uris.includes(p.redirect_uri)) {
    sendOAuthError(res, 400, 'invalid_client', 'Unknown client or redirect_uri');
    return;
  }
  if (form.decision === 'deny') {
    await writeAudit(OAUTH_AUDIT_WORKSPACE, {
      actor: 'oauth-consent',
      action: 'oauth.consent.deny',
      target: client.client_id,
      outcome: 'denied',
      ip,
      clientId: client.client_id,
      clientName: client.client_name || null,
    });
    const target = new URL(p.redirect_uri);
    target.searchParams.set('error', 'access_denied');
    if (p.state) target.searchParams.set('state', p.state);
    sendRedirect(res, target.toString(), 302);
    return;
  }
  if (form.decision !== 'approve') {
    sendOAuthError(res, 400, 'invalid_request', 'decision must be approve or deny');
    return;
  }
  let scopes;
  try {
    scopes = normalizeOAuthScopes(p.scope, { defaultScopes: [OAUTH_DEFAULT_SCOPE] });
  } catch (err) {
    sendOAuthError(res, 400, 'invalid_scope', err.message);
    return;
  }
  const internalState = randomOpaque(24);
  const googleNonce = await newOidcNonce();
  const { codeVerifier, codeChallenge } = await newPkce();
  const now = nowIso();
  await writeAudit(OAUTH_AUDIT_WORKSPACE, {
    actor: 'oauth-consent',
    action: 'oauth.consent.approve',
    target: client.client_id,
    outcome: 'approved',
    ip,
    clientId: client.client_id,
    clientName: client.client_name || null,
  });
  const pending = {
    kind: 'pending',
    client_id: client.client_id,
    client_name: client.client_name || client.client_id,
    redirect_uri: p.redirect_uri,
    redirect_host: redirectHost(p.redirect_uri),
    scopes,
    code_challenge: p.code_challenge,
    code_challenge_method: p.code_challenge_method,
    client_state: p.state || null,
    resource: p.resource || `${oauthIssuer()}/mcp`,
    google_code_verifier: codeVerifier,
    google_nonce: googleNonce,
    created_at: now,
  };
  await store.saveOauthCode({
    codeHash: sha256(internalState),
    data: pending,
    expiresAt: new Date(Date.now() + CODE_TTL_SECONDS * 1000).toISOString(),
    now,
  });
  const provider = await getOidcProvider();
  const authUrl = await provider.buildAuthorizationUrl({
    redirectUri: `${oauthIssuer()}/callback`,
    state: internalState,
    nonce: googleNonce,
    codeChallenge,
  });
  sendRedirect(res, authUrl, 302);
}

async function handleOAuthCallback(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  const error = url.searchParams.get('error');
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (error || !state || !code) {
    sendOAuthError(res, 400, 'oauth_callback_failed', 'Missing code or state');
    return;
  }
  const stateHash = sha256(state);
  const pending = await store.getOauthCode(stateHash);
  if (!pending || pending.kind !== 'pending') {
    sendOAuthError(res, 400, 'oauth_callback_failed', 'Invalid or expired state');
    return;
  }
  await store.deleteOauthCode(stateHash);
  const provider = await getOidcProvider();
  let claims;
  try {
    claims = await provider.exchangeCallback({
      callbackUrl: `${oauthIssuer()}/callback?${url.searchParams.toString()}`,
      state,
      nonce: pending.google_nonce,
      codeVerifier: pending.google_code_verifier,
      redirectUri: `${oauthIssuer()}/callback`,
    });
  } catch {
    sendOAuthError(res, 400, 'oauth_callback_failed', 'Google sign-in could not be verified');
    return;
  }
  const email = claims && claims.email ? String(claims.email).trim().toLowerCase() : '';
  if (!claims || !claims.sub || !email || claims.email_verified !== true) {
    sendOAuthError(res, 403, 'access_denied', 'A verified Google email is required');
    return;
  }
  if (ALLOWED_EMAILS && !ALLOWED_EMAILS.has(email)) {
    sendOAuthError(res, 403, 'access_denied', 'This account is not allowed on this deployment');
    return;
  }
  const now = nowIso();
  await store.upsertUser({
    googleSub: String(claims.sub),
    email,
    name: claims.name ?? null,
    now,
  });
  const internalCode = randomOpaque(32);
  const codeData = {
    kind: 'code',
    client_id: pending.client_id,
    client_name: pending.client_name,
    redirect_uri: pending.redirect_uri,
    redirect_host: pending.redirect_host,
    scopes: pending.scopes,
    code_challenge: pending.code_challenge,
    code_challenge_method: pending.code_challenge_method,
    client_state: pending.client_state,
    resource: pending.resource,
    subject: String(claims.sub),
    email,
    name: claims.name ?? null,
    created_at: now,
  };
  await store.saveOauthCode({
    codeHash: sha256(internalCode),
    data: codeData,
    expiresAt: new Date(Date.now() + CODE_TTL_SECONDS * 1000).toISOString(),
    now,
  });
  const target = new URL(pending.redirect_uri);
  target.searchParams.set('code', internalCode);
  if (pending.client_state) target.searchParams.set('state', pending.client_state);
  sendRedirect(res, target.toString(), 302);
}

async function issueOAuthTokens({ clientId, scopes, subject, email, sessionId = null }) {
  const now = nowIso();
  const ttl = ttlForScopes(scopes);
  const session = sessionId || randomOpaque(16);
  const accessToken = randomOpaque(48);
  const refreshToken = randomOpaque(48);
  const accessHash = sha256(accessToken);
  const refreshHash = sha256(refreshToken);
  await store.saveOauthToken({
    tokenHash: accessHash,
    data: {
      kind: 'access',
      client_id: clientId,
      scopes,
      subject,
      email,
      session_id: session,
      paired_refresh_hash: refreshHash,
      expires_at: new Date(Date.now() + ttl.access * 1000).toISOString(),
    },
    expiresAt: new Date(Date.now() + ttl.access * 1000).toISOString(),
    now,
  });
  await store.saveOauthToken({
    tokenHash: refreshHash,
    data: {
      kind: 'refresh',
      client_id: clientId,
      scopes,
      subject,
      email,
      session_id: session,
      paired_access_hash: accessHash,
      expires_at: new Date(Date.now() + ttl.refresh * 1000).toISOString(),
    },
    expiresAt: new Date(Date.now() + ttl.refresh * 1000).toISOString(),
    now,
  });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ttl.access,
    refresh_token: refreshToken,
    scope: scopeString(scopes),
  };
}

async function handleOAuthToken(req, res) {
  if ((req.method || 'POST') !== 'POST') throw new HttpError(405, 'Method not allowed');
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const ipLimit = await oauthTokenIpLimiter.hit(`token:ip:${ip}`);
  if (!ipLimit.allowed) {
    res.setHeader('retry-after', String(ipLimit.retryAfter));
    sendOAuthError(res, 429, 'too_many_requests', 'Token endpoint rate limit exceeded');
    return;
  }
  const body = await readOAuthBody(req);
  const grantType = body.grant_type;
  const clientId = body.client_id;
  if (!clientId) {
    sendOAuthError(res, 400, 'invalid_request', 'client_id is required');
    return;
  }
  const client = await store.getOauthClient(clientId);
  if (!client) {
    sendOAuthError(res, 400, 'invalid_client', 'Unknown client');
    return;
  }
  const clientLimit = await oauthTokenClientLimiter.hit(`token:client:${client.client_id}`);
  if (!clientLimit.allowed) {
    res.setHeader('retry-after', String(clientLimit.retryAfter));
    sendOAuthError(res, 429, 'too_many_requests', 'Token endpoint rate limit exceeded');
    return;
  }
  if (grantType === 'authorization_code') {
    const code = body.code;
    const redirectUri = body.redirect_uri;
    const codeVerifier = body.code_verifier;
    if (!code || !redirectUri || !codeVerifier) {
      sendOAuthError(res, 400, 'invalid_request', 'code, redirect_uri and code_verifier are required');
      return;
    }
    // Atomic single-use consumption: only one concurrent request can win.
    const codeData = await store.consumeOauthCode(sha256(code));
    if (!codeData || codeData.kind !== 'code') {
      sendOAuthError(res, 400, 'invalid_grant', 'Authorization code is invalid or expired');
      return;
    }
    if (codeData.client_id !== client.client_id || codeData.redirect_uri !== redirectUri) {
      sendOAuthError(res, 400, 'invalid_grant', 'Authorization code does not match this client or redirect_uri');
      return;
    }
    if (!verifyPkce(codeVerifier, codeData.code_challenge, codeData.code_challenge_method || 'S256')) {
      sendOAuthError(res, 400, 'invalid_grant', 'PKCE verification failed');
      return;
    }
    const tokens = await issueOAuthTokens({
      clientId: client.client_id,
      scopes: codeData.scopes,
      subject: codeData.subject,
      email: codeData.email,
    });
    await writeAudit(OAUTH_AUDIT_WORKSPACE, {
      actor: codeData.email || codeData.subject || null,
      action: 'oauth.token.issue',
      target: client.client_id,
      outcome: 'ok',
      ip,
      clientId: client.client_id,
      clientName: client.client_name || null,
    });
    sendOAuthJson(res, 200, tokens, { 'cache-control': 'no-store', pragma: 'no-cache' });
    return;
  }
  if (grantType === 'refresh_token') {
    const refreshToken = body.refresh_token;
    if (!refreshToken) {
      sendOAuthError(res, 400, 'invalid_request', 'refresh_token is required');
      return;
    }
    const refreshHash = sha256(refreshToken);
    const handleRefreshReuse = async (tombstone) => {
      // Replay of an already-rotated refresh token. If it is outside the brief
      // concurrent-refresh grace window, assume theft and revoke the whole
      // session family (access + refresh).
      const consumedAt = Date.parse(tombstone?.consumed_at || '');
      const withinGrace = Number.isFinite(consumedAt) && Date.now() - consumedAt <= 5000;
      if (!withinGrace && tombstone?.session_id) {
        await store.deleteOauthTokensBySession(tombstone.session_id);
      }
      sendOAuthError(res, 400, 'invalid_grant', 'Refresh token has already been used');
    };
    // Do not burn the row for a request from the wrong client.
    const pre = await store.getOauthToken(refreshHash);
    if (pre && pre.kind === 'consumed_refresh') {
      await handleRefreshReuse(pre);
      return;
    }
    if (!pre || pre.kind !== 'refresh' || pre.client_id !== client.client_id) {
      sendOAuthError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
      return;
    }
    const consumed = await store.consumeOauthRefreshToken(refreshHash);
    if (consumed.status === 'reused') {
      await handleRefreshReuse(consumed.data);
      return;
    }
    const tokenData = consumed.data;
    if (consumed.status !== 'ok' || !tokenData || tokenData.kind !== 'refresh' || tokenData.client_id !== client.client_id) {
      sendOAuthError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
      return;
    }
    let scopes = Array.isArray(tokenData.scopes) ? tokenData.scopes : [];
    if (body.scope !== undefined && body.scope !== null && body.scope !== '') {
      try {
        const requested = normalizeOAuthScopes(body.scope);
        if (requested.some((s) => !scopes.includes(s))) {
          sendOAuthError(res, 400, 'invalid_scope', 'Requested scope exceeds the refresh token grant');
          return;
        }
        scopes = requested;
      } catch (err) {
        sendOAuthError(res, 400, 'invalid_scope', err.message);
        return;
      }
    }
    // Rotation: revoke the paired access token. The refresh token row was
    // already replaced with a reuse-detection tombstone atomically above.
    if (tokenData.paired_access_hash) await store.deleteOauthToken(tokenData.paired_access_hash);
    const tokens = await issueOAuthTokens({
      clientId: client.client_id,
      scopes,
      subject: tokenData.subject,
      email: tokenData.email,
      sessionId: tokenData.session_id || null,
    });
    await writeAudit(OAUTH_AUDIT_WORKSPACE, {
      actor: tokenData.email || tokenData.subject || null,
      action: 'oauth.token.refresh',
      target: client.client_id,
      outcome: 'ok',
      ip,
      clientId: client.client_id,
      clientName: client.client_name || null,
    });
    sendOAuthJson(res, 200, tokens, { 'cache-control': 'no-store', pragma: 'no-cache' });
    return;
  }
  sendOAuthError(res, 400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
}

async function handleOAuthRevoke(req, res) {
  if ((req.method || 'POST') !== 'POST') throw new HttpError(405, 'Method not allowed');
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const ipLimit = await oauthRevokeLimiter.hit(`revoke:ip:${ip}`);
  if (!ipLimit.allowed) {
    res.setHeader('retry-after', String(ipLimit.retryAfter));
    sendOAuthError(res, 429, 'too_many_requests', 'Revocation endpoint rate limit exceeded');
    return;
  }
  const body = await readOAuthBody(req);
  const token = typeof body.token === 'string' ? body.token : '';
  if (!token) {
    sendOAuthError(res, 400, 'invalid_request', 'token is required');
    return;
  }
  const hash = sha256(token);
  const data = await store.getOauthToken(hash);
  if (data) {
    if (data.kind === 'refresh' && data.paired_access_hash) {
      await store.deleteOauthToken(data.paired_access_hash);
    }
    if (data.kind === 'access' && data.paired_refresh_hash) {
      await store.deleteOauthToken(data.paired_refresh_hash);
    }
    // Revoking either token kills the whole session (access + refresh).
    if (data.session_id) await store.deleteOauthTokensBySession(data.session_id);
    await store.deleteOauthToken(hash);
  }
  await writeAudit(OAUTH_AUDIT_WORKSPACE, {
    actor: data?.email || data?.subject || null,
    action: 'oauth.token.revoke',
    target: data?.client_id || null,
    outcome: data ? 'revoked' : 'unknown',
    ip,
    clientId: data?.client_id || null,
    clientName: null,
  });
  sendOAuthJson(res, 200, { revoked: Boolean(data) }, { 'cache-control': 'no-store' });
}

// --- HTML shell / UI --------------------------------------------------------

const PAGE_CSS = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; padding: 16px; font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f4f5f7; color: #1f2937; }
main { max-width: 1040px; margin: 0 auto; }
h1 { font-size: 1.4rem; margin: 0 0 4px; }
h2 { font-size: 1.08rem; margin: 24px 0 8px; display: flex; align-items: center; gap: 8px; }
h3 { font-size: 1rem; margin: 0; }
a { color: #1d4ed8; }
.sub { color: #6b7280; font-size: .86rem; margin-bottom: 12px; }
.site-header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin: 0 0 18px; padding: 0 0 10px; border-bottom: 1px solid #e5e7eb; }
.site-brand { font-weight: 800; font-size: 1.05rem; color: #0F172A; text-decoration: none; letter-spacing: -.01em; }
.site-brand span { color: #b45309; }
.site-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; }
.site-tabs a { display: inline-block; padding: 7px 10px; border-radius: 8px; border-bottom: 3px solid transparent; color: #475569; font-size: .9rem; font-weight: 600; text-decoration: none; }
.site-tabs a:hover { color: #0F172A; background: #eef2f7; }
.site-tabs a[aria-current="page"] { color: #0F172A; background: #fff; border-bottom-color: #F5A524; }
.onboarding-callout { background: #f8fafc; border: 1px solid #dbe3ee; border-radius: 12px; padding: 12px 14px; margin: 0 0 14px; overflow-wrap: anywhere; }
.onboarding-callout h2 { margin: 0 0 6px; }
.onboarding-callout ol { margin: 0; padding-left: 20px; }
.onboarding-callout li { margin: 4px 0; }
.onboarding-callout code { overflow-wrap: anywhere; }
.auth-head { display: flex; align-items: center; justify-content: space-between; gap: 8px 12px; flex-wrap: wrap; }
.products-menu { position: relative; }
.products-toggle { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; padding: 7px 10px; border-radius: 8px; font: inherit; font-size: .9rem; font-weight: 600; color: #475569; cursor: pointer; list-style: none; white-space: nowrap; }
.products-toggle::-webkit-details-marker { display: none; }
.products-toggle:hover { color: #0F172A; background: #eef2f7; }
.products-toggle:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
.products-caret { font-size: .75em; line-height: 1; }
.products-menu[open] .products-caret { display: inline-block; transform: rotate(180deg); }
.products-list { position: absolute; right: 0; top: calc(100% + 6px); z-index: 30; min-width: 12rem; max-width: calc(100vw - 32px); margin: 0; padding: 4px; list-style: none; background: #fff; border: 1px solid #d1d5db; border-radius: 10px; box-shadow: 0 12px 30px rgba(15,23,42,.14); }
.products-list li { list-style: none; }
.products-menu a { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 44px; padding: 8px 10px; border-radius: 8px; font-size: .9rem; font-weight: 600; color: #1f2937; text-decoration: none; }
.products-menu a:hover { background: #f4f5f7; color: #0F172A; }
.products-menu a:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
.products-menu a[aria-current="page"] { background: #FEF3C7; color: #0F172A; }
.products-current { font-size: .64rem; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #6b7280; }
.site-user { margin-left: auto; display: flex; align-items: center; gap: 8px; color: #6b7280; font-size: .8rem; }
.site-user form { margin: 0; }
.link-button { border: 0; background: none; color: #1d4ed8; font: inherit; cursor: pointer; padding: 0; text-decoration: underline; }
.card { background: #fff; border-radius: 12px; padding: 12px 14px; margin-bottom: 10px; box-shadow: 0 1px 2px rgba(0,0,0,.06); border: 1px solid #e5e7eb; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; margin: 12px 0 18px; }
.stat { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 12px; }
.stat .n { font-size: 1.35rem; font-weight: 800; color: #0F172A; }
.stat .l { color: #6b7280; font-size: .74rem; text-transform: uppercase; letter-spacing: .04em; }
.team-band { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 12px 14px; margin-bottom: 12px; border-left: 4px solid #2563eb; }
.team-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; margin-bottom: 8px; }
.team-head .charter { color: #6b7280; font-size: .84rem; }
.positions-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px; }
.position-card { border: 1px solid #e5e7eb; border-radius: 10px; padding: 9px 11px; background: #fafbfc; }
.position-card .role { color: #6b7280; font-size: .76rem; }
.row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
.title { font-weight: 700; }
.meta { color: #6b7280; font-size: .8rem; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: .7rem; font-weight: 700; white-space: nowrap; background: #e5e7eb; color: #374151; }
.state-active, .status-filled, .sync-in_sync { background: #dcfce7; color: #166534; }
.state-draft, .status-open { background: #dbeafe; color: #1e40af; }
.state-onboarding, .sync-pending { background: #fef3c7; color: #92400e; }
.state-paused { background: #fef3c7; color: #92400e; }
.state-terminating, .sync-drift, .sync-error { background: #fee2e2; color: #991b1b; }
.state-terminated, .state-archived, .status-closed { background: #f3f4f6; color: #6b7280; }
.graph-card { padding: 0; overflow: hidden; }
.graph-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 12px 14px; border-bottom: 1px solid #e5e7eb; }
.graph-count { color: #475569; font-size: .86rem; font-weight: 600; }
.graph-count span { color: #6b7280; font-weight: 500; }
.team-legend { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
.team-legend li { list-style: none; }
.team-legend a { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 3px 9px; border: 1px solid #e5e7eb; border-radius: 999px; background: #fff; color: #475569; font-size: .78rem; font-weight: 600; text-decoration: none; white-space: nowrap; }
.team-legend a:hover { background: #f8fafc; color: #0F172A; border-color: #cbd5e1; }
.team-legend a:focus-visible { outline: 2px solid #0F172A; outline-offset: 2px; }
.team-legend .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.team-legend .n { color: #6b7280; font-weight: 500; }
.graph-body { padding: 8px 14px 4px; }
.graph-scroll { overflow-x: auto; }
.graph-scroll:focus-visible { outline: 2px solid #0F172A; outline-offset: -2px; border-radius: 8px; }
.graph-mobile { display: none; }
.graph-note { margin: 0; padding: 6px 14px 12px; color: #6b7280; font-size: .8rem; }
.graph-empty { text-align: center; padding: 28px 20px; }
.graph-empty h3 { color: #0F172A; font-size: 1rem; margin: 0 0 4px; }
.graph-empty p { margin: 0 0 12px; }
.org-svg { display: block; width: 100%; height: auto; overflow: visible; }
.org-svg--wide { width: auto; max-width: none; }
.org-svg text { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.org-svg .card { fill: #fff; stroke: #e5e7eb; stroke-width: 1; transition: fill .12s ease, stroke .12s ease; }
.org-svg .ring { fill: none; stroke: #F5A524; stroke-width: 2.5; opacity: 0; }
.org-svg .node-link { cursor: pointer; }
.org-svg .node-link:hover .card { fill: #f8fafc; stroke: #94a3b8; }
.org-svg .node-link:focus { outline: none; }
.org-svg .node-link:focus-visible .card { stroke: #0F172A; stroke-width: 2; }
.org-svg .node-link:focus-visible .ring { opacity: 1; }
.org-svg .edge { fill: none; stroke: #cbd5e1; stroke-width: 1.5; stroke-linecap: round; transition: stroke .12s ease, stroke-width .12s ease; }
.org-svg .n-name { fill: #0F172A; font-weight: 600; }
.org-svg .n-title { fill: #6b7280; font-size: 10.5px; }
.org-svg .n-team { fill: #6b7280; font-size: 9px; }
.org-svg .n-initials { fill: #0F172A; font-size: 8.5px; font-weight: 700; }
.org-svg .n-count text { fill: #fff; font-size: 9px; font-weight: 700; }
.org-svg .n-count-text { fill: #475569; font-size: 10.5px; font-weight: 600; }
.org-svg .n-state text { font-size: 8px; font-weight: 700; }
.org-svg .branch:has(> .node > .node-link:hover) > .edge,
.org-svg .branch:has(> .node > .node-link:focus-visible) > .edge,
.org-svg .node:has(> .node-link:hover) > .kids > .branch > .edge,
.org-svg .node:has(> .node-link:focus-visible) > .kids > .branch > .edge { stroke: #0F172A; stroke-width: 1.75; }
.org-svg--mobile .n-title { font-size: 11.5px; }
.org-svg--mobile .n-team { font-size: 10.5px; }
.org-svg--mobile .n-initials { font-size: 9.5px; }
.org-svg--mobile .n-state text { font-size: 8.5px; }
@media (max-width: 960px) {
  .graph-desktop { display: none; }
  .graph-mobile { display: block; }
  .graph-scroll-note { display: none; }
}
@media (max-width: 640px) {
  .graph-head { padding: 10px 12px; }
  .graph-body { padding: 8px 12px 4px; }
  .graph-note { padding: 6px 12px 12px; }
  .team-legend a { min-height: 32px; }
}
.table-wrap { overflow-x: auto; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; }
table { width: 100%; border-collapse: collapse; font-size: .86rem; }
th { text-align: left; font-size: .72rem; text-transform: uppercase; letter-spacing: .03em; color: #6b7280; padding: 8px 10px; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
td { padding: 8px 10px; border-bottom: 1px solid #f1f2f4; vertical-align: top; }
tr:last-child td { border-bottom: none; }
dl.facts { display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; margin: 10px 0; font-size: .9rem; }
dl.facts dt { color: #6b7280; }
dl.facts dd { margin: 0; word-break: break-word; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; }
.chip { background: #eef2ff; color: #3730a3; border-radius: 999px; padding: 1px 8px; font-size: .74rem; font-weight: 600; }
pre.instructions { white-space: pre-wrap; background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 12px; font-size: .84rem; }
.banner { padding: 9px 12px; border-radius: 10px; margin: 10px 0; font-size: .88rem; }
.banner.err { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; font-weight: 600; }
.banner.ok { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; font-weight: 600; }
.banner.info { background: #e0f2fe; color: #075985; border: 1px solid #bae6fd; }
.alert-list { list-style: none; padding: 0; margin: 8px 0; }
.alert-list li { padding: 6px 10px; border-radius: 8px; background: #fff7ed; border: 1px solid #fed7aa; color: #9a3412; font-size: .84rem; margin-bottom: 4px; }
form.form { background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 14px; max-width: 760px; }
.field { margin-bottom: 12px; }
.field label { display: block; font-weight: 600; font-size: .84rem; margin-bottom: 4px; }
.field .hint { color: #6b7280; font-size: .76rem; margin-top: 3px; }
input[type=text], input[type=number], select, textarea { width: 100%; padding: 8px 10px; border: 1px solid #d1d5db; border-radius: 8px; font: inherit; background: #fff; color: #1f2937; }
textarea { min-height: 110px; resize: vertical; }
.grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0 12px; }
button.primary, a.primary { display: inline-block; background: #0F172A; color: #fff; border: 0; border-radius: 8px; padding: 9px 14px; font: inherit; font-weight: 700; cursor: pointer; text-decoration: none; }
button.primary:hover, a.primary:hover { background: #1e293b; }
.back { display: inline-block; margin-bottom: 10px; font-size: .86rem; text-decoration: none; }
.empty { background: #fff; border: 1px dashed #d1d5db; border-radius: 12px; padding: 14px; color: #6b7280; }
footer { margin-top: 26px; padding-top: 10px; border-top: 1px solid #e5e7eb; color: #6b7280; font-size: .8rem; display: flex; flex-wrap: wrap; gap: 12px; }
.auth-page { max-width: 460px; margin: 40px auto; }
.auth-page .card { padding: 20px; }
.auth-page .primary { width: 100%; text-align: center; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
@media (max-width: 640px) { body { padding: 10px; } .site-user { margin-left: 0; width: 100%; } }
@media (max-width: 767px) {
  .products-list { position: fixed; left: 16px; right: auto; top: auto; margin-top: 6px; min-width: 0; width: min(12rem, calc(100vw - 32px)); max-width: calc(100vw - 32px); }
  .site-tabs a { display: inline-flex; align-items: center; min-height: 44px; padding: 8px 10px; }
  .onboarding-callout { padding: 10px 12px; }
}
.consent-banner { position: fixed; left: 0; right: 0; bottom: 0; z-index: 1000; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 14px; background: #fff; border-top: 1px solid #d1d5db; box-shadow: 0 -2px 8px rgba(0,0,0,.08); font-size: .85rem; }
.consent-banner[hidden] { display: none; }
.consent-banner p { margin: 0; flex: 1 1 260px; }
.consent-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.consent-banner .btn { background: #fff; border: 1px solid #D1D5DB; color: #0F172A; font-weight: 600; min-height: 44px; }
.consent-banner .btn:hover { background: #F9FAFB; }
.consent-banner a { display: inline-flex; align-items: center; min-height: 44px; }
`;

const PRODUCTS_MENU_JS = `(function () {
  var menus = document.querySelectorAll('details.products-menu');
  if (!menus.length) return;
  function closeOutside(target) {
    for (var i = 0; i < menus.length; i++) {
      var menu = menus[i];
      if (menu.open && !(target && menu.contains(target))) menu.open = false;
    }
  }
  document.addEventListener('pointerdown', function (event) { closeOutside(event.target); });
  document.addEventListener('click', function (event) { closeOutside(event.target); });
})();`;

function sendProductsMenuScript(res) {
  res.writeHead(200, {
    'content-type': 'application/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(PRODUCTS_MENU_JS),
  });
  res.end(PRODUCTS_MENU_JS);
}

function sendConsentScript(res, method) {
  res.writeHead(200, {
    'content-type': 'application/javascript; charset=utf-8',
    'cache-control': 'public, max-age=300',
    'content-length': Buffer.byteLength(CONSENT_JS),
  });
  res.end(method === 'HEAD' ? undefined : CONSENT_JS);
}

const FLASH_MESSAGES = {
  team_created: 'Team created.',
  position_created: 'Position created.',
  employee_created: 'Draft agent created.',
  employee_updated: 'Agent updated.',
  org_updated: 'Org updated.',
  imported: 'Import complete.',
  signed_out: 'Signed out.',
};

function flashHtml(url) {
  const code = url.searchParams.get('flash');
  if (!code || !FLASH_MESSAGES[code]) return '';
  return `<div class="banner ok" role="status">${esc(FLASH_MESSAGES[code])}</div>`;
}

function brandHtml(base) {
  return `<a class="site-brand" href="${esc(base || '/')}">Tenon <span>Workforce</span></a>`;
}

function productsMenuHtml() {
  return `<details class="products-menu">
    <summary class="products-toggle">Products <span class="products-caret" aria-hidden="true">▾</span></summary>
    <ul class="products-list" role="list">
      <li><a href="https://tasks.tenon.page">Tasks</a></li>
      <li><a href="https://context4.tenon.page">Context4</a></li>
      <li><a href="https://crew.tenon.page" aria-current="page">Crew <span class="products-current">Current</span></a></li>
    </ul>
  </details>
  <script src="/assets/workforce-menu.js" defer></script>`;
}

function navHtml({ base = '', active = '', ctx = {} }) {
  const link = (href, label, id) => `<a href="${esc(href)}"${active === id ? ' aria-current="page"' : ''}>${esc(label)}</a>`;
  const user = ctx.hosted && ctx.user
    ? `<div class="site-user"><span>${esc(ctx.workspace ? ctx.workspace.name : '')} · ${esc(ctx.user.email || ctx.user.id)}</span>
       <form method="post" action="/logout"><input type="hidden" name="_csrf" value="${esc(ctx.csrf || '')}"><button class="link-button" type="submit">Sign out</button></form></div>`
    : '';
  const canWrite = ctx.canWrite !== false;
  const canManageKeys = ctx.canManageKeys === true;
  return `<header class="site-header">
    ${brandHtml(base)}
    <nav class="site-tabs" aria-label="Primary">
      ${link(`${base}/`, 'Org chart', 'org')}
      ${canWrite ? link(`${base}/teams/new`, 'New team', 'team-new') : ''}
      ${canWrite ? link(`${base}/employees/new`, 'New agent', 'employee-new') : ''}
      ${canWrite ? link(`${base}/positions/new`, 'New position', 'position-new') : ''}
      ${canManageKeys ? link(`${base}/keys`, 'Keys', 'keys') : ''}
      ${link('/skill.md', 'Connect an agent', 'skill')}
    </nav>
    ${productsMenuHtml()}
    ${user}
  </header>`;
}

function renderShell({ title, ctx = {}, active = '', body, url = null, flash = '' }) {
  const base = ctx.base || '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Tenon Workforce</title>
<style>${PAGE_CSS}</style>
${ctx.csrf ? `<meta name="csrf-token" content="${esc(ctx.csrf)}">` : ''}
</head>
<body>
<main>
${navHtml({ base, active, ctx })}
${flash || (url ? flashHtml(url) : '')}
${body}
<footer>
  <a href="/api/org/chart">org chart JSON</a>
  <a href="/api/summary">summary JSON</a>
  <a href="/api/export">export JSON</a>
  <a href="/health">health</a>
  <a href="/skill.md">Agent skill</a>
</footer>
</main>
</body>
</html>`;
}

function stateBadge(state) {
  return `<span class="badge state-${esc(state)}">${esc(state)}</span>`;
}

function syncBadge(sync) {
  return `<span class="badge sync-${esc(sync)}">${esc(sync)}</span>`;
}

function positionStatusBadge(status) {
  return `<span class="badge status-${esc(status)}">${esc(status)}</span>`;
}

const ORG_GRAPH_TEAM_COLORS = ['#0F766E', '#F5A524', '#475569', '#2563EB', '#7C3AED', '#BE185D'];
const ORG_GRAPH_UNASSIGNED_COLOR = '#94A3B8';
const ORG_GRAPH_STATE_COLORS = {
  active: ['#DCFCE7', '#166534'],
  draft: ['#DBEAFE', '#1E40AF'],
  onboarding: ['#FEF3C7', '#92400E'],
  paused: ['#FEF3C7', '#92400E'],
  terminating: ['#FEE2E2', '#991B1B'],
  terminated: ['#F3F4F6', '#6B7280'],
  archived: ['#F3F4F6', '#6B7280'],
};

function pluralCount(n, singular, plural = `${singular}s`) {
  return `${n} ${n === 1 ? singular : plural}`;
}

function truncateText(value, max) {
  const text = String(value ?? '');
  if (max <= 0) return '';
  if (text.length <= max) return text;
  if (max === 1) return '…';
  return `${text.slice(0, max - 1)}…`;
}

function wrapTwoLines(value, max) {
  const words = String(value ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  let line1 = '';
  let idx = 0;
  while (idx < words.length) {
    const word = words[idx];
    const candidate = line1 ? `${line1} ${word}` : word;
    if (!line1 || candidate.length <= max) {
      line1 = candidate;
      idx += 1;
    } else {
      break;
    }
  }
  if (idx >= words.length) return [truncateText(line1, max)];
  const line2 = words.slice(idx).join(' ');
  return [truncateText(line1, max), truncateText(line2, max)];
}

function orgGraphInitials(name, emoji) {
  if (emoji) return String(emoji).slice(0, 2);
  const chars = Array.from(String(name ?? '').trim());
  return chars.slice(0, 2).join('').toUpperCase() || '?';
}

function orgGraphTeamColor(teamId, teamIndexById) {
  if (!teamId || !teamIndexById.has(teamId)) return ORG_GRAPH_UNASSIGNED_COLOR;
  return ORG_GRAPH_TEAM_COLORS[teamIndexById.get(teamId) % ORG_GRAPH_TEAM_COLORS.length];
}

function orgGraphStateColors(state) {
  return ORG_GRAPH_STATE_COLORS[state] || ['#F3F4F6', '#6B7280'];
}

function buildOrgGraphTree(roots, teamIndexById) {
  const seen = new Set();
  const nodes = [];
  const build = (raw, depth, parent) => {
    if (!raw || seen.has(raw.id)) return null;
    seen.add(raw.id);
    const node = {
      raw,
      id: raw.id,
      display_name: raw.display_name || raw.name || '',
      title: raw.title || '',
      state: raw.state || 'active',
      team_id: raw.team_id || null,
      emoji: raw.emoji || null,
      depth,
      parent,
      children: [],
      subtreeSize: 1,
      x: 0,
      y: 0,
      mx: 0,
      my: 0,
      mw: 0,
    };
    node.children = (Array.isArray(raw.direct_reports) ? raw.direct_reports : [])
      .map((child) => build(child, depth + 1, node))
      .filter(Boolean);
    return node;
  };
  const rootNodes = (Array.isArray(roots) ? roots : [])
    .map((r) => build(r, 0, null))
    .filter(Boolean);
  const sizeOf = (node) => {
    let size = 1;
    for (const child of node.children) size += sizeOf(child);
    node.subtreeSize = size;
    return size;
  };
  for (const root of rootNodes) sizeOf(root);
  const sortChildren = (node) => {
    node.children.sort((a, b) => {
      const aLeaf = a.children.length === 0;
      const bLeaf = b.children.length === 0;
      if (aLeaf !== bLeaf) return aLeaf ? -1 : 1;
      if (!aLeaf && a.subtreeSize !== b.subtreeSize) return b.subtreeSize - a.subtreeSize;
      const aTeam = teamIndexById.has(a.team_id) ? teamIndexById.get(a.team_id) : teamIndexById.size;
      const bTeam = teamIndexById.has(b.team_id) ? teamIndexById.get(b.team_id) : teamIndexById.size;
      if (aTeam !== bTeam) return aTeam - bTeam;
      const nameDiff = a.display_name.localeCompare(b.display_name);
      if (nameDiff) return nameDiff;
      return String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
    for (const child of node.children) sortChildren(child);
  };
  for (const root of rootNodes) sortChildren(root);
  const collect = (node) => {
    nodes.push(node);
    for (const child of node.children) collect(child);
  };
  for (const root of rootNodes) collect(root);
  return { roots: rootNodes, nodes };
}

function orgGraphEdges(roots) {
  const edges = [];
  const queue = [...roots];
  while (queue.length) {
    const node = queue.shift();
    for (const child of node.children) {
      edges.push({ manager: node, employee: child });
      queue.push(child);
    }
  }
  return edges;
}

function layoutOrgGraphDesktop(nodes, edges) {
  const NODE_W = 114;
  const NODE_H = 76;
  const GAP = 12;
  const LAYER_H = 128;
  const PAD = 8;
  const maxDepth = nodes.reduce((max, n) => Math.max(max, n.depth), 0);
  if (nodes.length === 1) {
    nodes[0].x = Math.round((1000 - NODE_W) / 2);
    nodes[0].y = PAD;
    return { width: 1000, height: PAD * 2 + NODE_H };
  }
  if (edges.length === 0) {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      node.x = 2 + (i % 4) * 126;
      node.y = PAD + Math.floor(i / 4) * (NODE_H + GAP);
    }
    const rows = Math.ceil(nodes.length / 4);
    return { width: 1000, height: PAD + rows * (NODE_H + GAP) - GAP + PAD };
  }
  const deepestNodes = nodes.filter((n) => n.depth === maxDepth);
  const baseWidth = Math.max(1000, 2 + deepestNodes.length * 126 - 12);
  for (let i = 0; i < deepestNodes.length; i += 1) {
    const node = deepestNodes[i];
    node.x = 2 + i * 126;
    node.y = PAD + node.depth * LAYER_H;
  }
  const byDepth = new Map();
  for (const node of nodes) {
    if (node.depth === maxDepth) continue;
    if (!byDepth.has(node.depth)) byDepth.set(node.depth, []);
    byDepth.get(node.depth).push(node);
  }
  for (let depth = maxDepth - 1; depth >= 0; depth -= 1) {
    const level = byDepth.get(depth) || [];
    for (const node of level) {
      node.y = PAD + depth * LAYER_H;
      if (node.children.length) {
        const minX = Math.min(...node.children.map((c) => c.x));
        const maxX = Math.max(...node.children.map((c) => c.x + NODE_W));
        node.x = Math.max(0, Math.min(baseWidth - NODE_W, (minX + maxX) / 2 - NODE_W / 2));
      } else {
        node.x = 2;
      }
    }
    const order = level.slice().sort((a, b) => a.x - b.x || nodes.indexOf(a) - nodes.indexOf(b));
    let prev = null;
    for (const node of order) {
      let x = Math.round(node.x);
      if (prev) x = Math.max(x, prev.x + NODE_W + GAP);
      node.x = x;
      prev = node;
    }
  }
  let maxRight = 0;
  for (const node of nodes) {
    node.y = PAD + node.depth * LAYER_H;
    maxRight = Math.max(maxRight, node.x + NODE_W);
  }
  return {
    width: Math.max(baseWidth, maxRight),
    height: PAD * 2 + maxDepth * LAYER_H + NODE_H,
  };
}

function orgGraphNodeMeta(node, teamNameById) {
  const teamName = node.team_id && teamNameById.has(node.team_id)
    ? teamNameById.get(node.team_id)
    : 'No team';
  const reports = node.children.length;
  const parts = [
    node.display_name,
    node.title || '',
    teamName === 'No team' ? 'No team' : `${teamName} team`,
  ];
  if (!node.parent) parts.push('top of the org');
  else parts.push(`reports to ${node.parent.display_name}`);
  if (reports > 0) parts.push(`${reports} direct report${reports === 1 ? '' : 's'}`);
  if (node.state !== 'active') parts.push(`state ${node.state}`);
  const ariaLabel = parts.filter(Boolean).join(', ');
  const titleParts = [`${node.display_name}${node.title ? ` — ${node.title}` : ''}`, teamName];
  if (reports > 0) titleParts.push(`${reports} report${reports === 1 ? '' : 's'}`);
  if (node.state !== 'active') titleParts.push(node.state);
  return { teamName, reports, ariaLabel, tooltip: titleParts.join(' · ') };
}

function orgGraphStatePillWidthDesktop(state) {
  if (!state || state === 'active') return 0;
  return Math.min(60, Math.max(22, Math.round(state.length * 3.8 + 8)));
}

function orgGraphStatePillWidthMobile(state) {
  if (!state || state === 'active') return 0;
  return Math.min(64, Math.max(24, Math.round(state.length * 4 + 10)));
}

function orgGraphStatePillDesktop(node, x, y) {
  const state = String(node.state || '');
  if (!state || state === 'active') return '';
  const [fill, textFill] = orgGraphStateColors(state);
  const width = orgGraphStatePillWidthDesktop(state);
  const rx = x + 114 - 8 - width;
  const ry = y + 59;
  return `<g class="n-state"><rect x="${rx}" y="${ry}" width="${width}" height="13" rx="6.5" fill="${fill}"/><text x="${rx + width / 2}" y="${ry + 9.3}" text-anchor="middle" font-size="8" font-weight="700" fill="${textFill}">${esc(state)}</text></g>`;
}

function orgGraphStatePillMobile(node, x, y, cardWidth) {
  const state = String(node.state || '');
  if (!state || state === 'active') return '';
  const [fill, textFill] = orgGraphStateColors(state);
  const width = orgGraphStatePillWidthMobile(state);
  const rx = x + cardWidth - 12 - width;
  const ry = y + 49;
  return `<g class="n-state"><rect x="${rx}" y="${ry}" width="${width}" height="14" rx="7" fill="${fill}"/><text x="${rx + width / 2}" y="${ry + 10}" text-anchor="middle" font-size="8.5" font-weight="700" fill="${textFill}">${esc(state)}</text></g>`;
}

function orgGraphDesktopNode(node, base, teamNameById, teamIndexById) {
  const { teamName, reports, ariaLabel, tooltip } = orgGraphNodeMeta(node, teamNameById);
  const x = node.x;
  const y = node.y;
  const color = orgGraphTeamColor(node.team_id, teamIndexById);
  const name = node.display_name || '';
  const nameDisplay = truncateText(name, 12);
  const nameSize = name.length > 10 ? 10.5 : 12;
  const titleLines = wrapTwoLines(node.title, 16);
  const initials = orgGraphInitials(name, node.emoji);
  const href = `${base}/employees/${encodeURIComponent(node.id)}`;
  const pillWidth = orgGraphStatePillWidthDesktop(node.state);
  const teamMax = pillWidth
    ? Math.max(6, Math.floor((114 - 24 - pillWidth - 4) / 4.6))
    : 16;
  const teamDisplay = truncateText(teamName, teamMax);
  const statePill = node.state !== 'active' ? orgGraphStatePillDesktop(node, x, y) : '';
  const countBadge = node.state === 'active' && reports > 0
    ? `<g class="n-count"><circle cx="${x + 11}" cy="${y + 11}" r="7.5" fill="#0F172A"/><text x="${x + 11}" y="${y + 14.2}" text-anchor="middle">${reports}</text></g>`
    : '';
  const kids = node.children.length
    ? `<g class="kids">${node.children.map((child) => orgGraphDesktopBranch(node, child, base, teamNameById, teamIndexById)).join('')}</g>`
    : '';
  return `<g class="node" data-id="${esc(node.id)}">
  <a class="node-link" href="${esc(href)}" aria-label="${esc(ariaLabel)}">
    <title>${esc(tooltip)}</title>
    <rect class="ring" x="${x - 4}" y="${y - 4}" width="122" height="84" rx="12"/>
    <rect class="card" x="${x}" y="${y}" width="114" height="76" rx="8"/>
    <rect x="${x + 1.5}" y="${y + 12}" width="3" height="52" rx="1.5" fill="${color}"/>
    <circle cx="${x + 23}" cy="${y + 20}" r="10" fill="${color}" fill-opacity="0.14"/>
    <text class="n-initials" x="${x + 23}" y="${y + 23.2}" text-anchor="middle">${esc(initials)}</text>
    <text class="n-name" x="${x + 38}" y="${y + 25}" font-size="${nameSize}">${esc(nameDisplay)}</text>
    ${titleLines.map((line, i) => `<text class="n-title" x="${x + 12}" y="${y + 45 + i * 11}">${esc(line)}</text>`).join('')}
    <text class="n-team" x="${x + 12}" y="${y + 69}">${esc(teamDisplay)}</text>
    ${statePill}${countBadge}
  </a>
  ${kids}
</g>`;
}

function orgGraphDesktopBranch(parent, child, base, teamNameById, teamIndexById) {
  const px = parent.x + 57;
  const py = parent.y + 76;
  const cx = child.x + 57;
  const cy = child.y;
  const d = `M ${px} ${py} C ${px} ${py + 26}, ${cx} ${cy - 26}, ${cx} ${cy}`;
  return `<g class="branch"><path class="edge" d="${d}"/>${orgGraphDesktopNode(child, base, teamNameById, teamIndexById)}</g>`;
}

function orgGraphMobileNode(node, base, teamNameById, teamIndexById) {
  const { teamName, reports, ariaLabel, tooltip } = orgGraphNodeMeta(node, teamNameById);
  const x = node.mx;
  const y = node.my;
  const width = node.mw;
  const color = orgGraphTeamColor(node.team_id, teamIndexById);
  const name = node.display_name || '';
  const nameDisplay = truncateText(name, Math.max(12, Math.floor((width - 57) / 8)));
  const titleDisplay = truncateText(node.title, Math.max(12, Math.floor((width - 57) / 5.8)));
  const initials = orgGraphInitials(name, node.emoji);
  const href = `${base}/employees/${encodeURIComponent(node.id)}`;
  const pillWidth = orgGraphStatePillWidthMobile(node.state);
  const teamAvail = width - 45 - 12 - pillWidth - (pillWidth ? 4 : 0);
  const teamMax = Math.min(30, Math.max(6, Math.floor(teamAvail / 5.4)));
  const teamDisplay = truncateText(teamName, teamMax);
  const statePill = node.state !== 'active' ? orgGraphStatePillMobile(node, x, y, width) : '';
  const reportsText = node.state === 'active' && reports > 0
    ? `<text class="n-count-text" x="${x + width - 12}" y="${y + 60}" text-anchor="end">${reports} report${reports === 1 ? '' : 's'}</text>`
    : '';
  const kids = node.children.length
    ? `<g class="kids">${node.children.map((child, idx) => orgGraphMobileBranch(node, child, idx === node.children.length - 1, base, teamNameById, teamIndexById)).join('')}</g>`
    : '';
  return `<g class="node" data-id="${esc(node.id)}">
  <a class="node-link" href="${esc(href)}" aria-label="${esc(ariaLabel)}">
    <title>${esc(tooltip)}</title>
    <rect class="ring" x="${x - 4}" y="${y - 4}" width="${width + 8}" height="76" rx="12"/>
    <rect class="card" x="${x}" y="${y}" width="${width}" height="68" rx="8"/>
    <rect x="${x + 1.5}" y="${y + 10}" width="3" height="48" rx="1.5" fill="${color}"/>
    <circle cx="${x + 25}" cy="${y + 22}" r="11" fill="${color}" fill-opacity="0.14"/>
    <text class="n-initials" x="${x + 25}" y="${y + 25.6}" text-anchor="middle">${esc(initials)}</text>
    <text class="n-name" x="${x + 45}" y="${y + 27}" font-size="14">${esc(nameDisplay)}</text>
    <text class="n-title" x="${x + 45}" y="${y + 45}">${esc(titleDisplay)}</text>
    <text class="n-team" x="${x + 45}" y="${y + 60}">${esc(teamDisplay)}</text>
    ${statePill}${reportsText}
  </a>
  ${kids}
</g>`;
}

function orgGraphMobileBranch(parent, child, isLast, base, teamNameById, teamIndexById) {
  const spineX = parent.mx + 12;
  const parentBottom = parent.my + 68;
  const childCenter = child.my + 34;
  const childX = child.mx;
  const d = isLast
    ? `M ${spineX} ${parentBottom} V ${childCenter - 8} Q ${spineX} ${childCenter} ${childX} ${childCenter}`
    : `M ${spineX} ${childCenter} H ${childX}`;
  return `<g class="branch"><path class="edge" d="${d}"/>${orgGraphMobileNode(child, base, teamNameById, teamIndexById)}</g>`;
}

function orgGraphLegend(teams) {
  if (!Array.isArray(teams) || teams.length < 2) return '';
  const items = teams.map((team, index) => {
    const color = ORG_GRAPH_TEAM_COLORS[index % ORG_GRAPH_TEAM_COLORS.length];
    const count = Array.isArray(team.employees) ? team.employees.length : 0;
    return `<li><a href="#team-${esc(team.id)}"><span class="dot" style="background:${color}"></span>${esc(team.name)} <span class="n">${count}</span></a></li>`;
  }).join('');
  return `<ul class="team-legend" aria-label="Teams">${items}</ul>`;
}

export function renderOrgGraph(chart, { base = '', canWrite = true } = {}) {
  const basePath = base || '';
  const teams = Array.isArray(chart?.teams) ? chart.teams : [];
  const teamNameById = new Map(teams.map((team) => [team.id, team.name]));
  const teamIndexById = new Map(teams.map((team, index) => [team.id, index]));
  const { roots, nodes } = buildOrgGraphTree(chart?.reporting_tree || [], teamIndexById);
  const agentCount = Number.isFinite(chart?.counts?.employees) ? chart.counts.employees : nodes.length;
  if (agentCount === 0 || nodes.length === 0) {
    // A workspace with no teams cannot add an agent (Team is required), so the
    // only primary action here is creating the first team.
    const noTeams = teams.length === 0;
    return `<div class="empty graph-empty">
      <h3>No agents yet</h3>
      <p>${noTeams
        ? (canWrite
          ? 'Create the first team, then add an agent and pick who they report to. The org chart draws itself.'
          : 'Ask a workspace owner or admin to create the first team. Then you can add an agent.')
        : 'Add an agent and pick who they report to. The org chart draws itself.'}</p>
      ${canWrite
        ? (noTeams
          ? `<a class="primary" href="${esc(basePath)}/teams/new">Create the first team</a>`
          : `<a class="primary" href="${esc(basePath)}/employees/new">New agent</a> <a href="${esc(basePath)}/teams/new">New team</a>`)
        : ''}
    </div>`;
  }
  const edges = orgGraphEdges(roots);
  const desktop = layoutOrgGraphDesktop(nodes, edges);
  nodes.forEach((node, index) => {
    node.mx = node.depth * 20;
    node.my = index * 78;
    node.mw = Math.max(120, 329 - node.depth * 20);
  });
  const mobileHeight = Math.max(68, nodes.length * 78 - 10);
  const scrollWide = edges.length > 0 && desktop.width > 1000;
  const orgName = chart?.org?.name || 'Org';
  const svgTitle = `${orgName} reporting lines`;
  const managers = nodes.filter((node) => node.children.length >= 2);
  const managerClause = managers.length
    ? ` ${managers.map((node) => `${node.display_name} has ${node.children.length} direct report${node.children.length === 1 ? '' : 's'}`).join('; ')}.`
    : '';
  const descDesktop = `${pluralCount(agentCount, 'agent')} in ${pluralCount(teams.length, 'team')}, ${pluralCount(edges.length, 'reporting line')}.${managerClause} Each agent is a link; Tab moves through them in reporting order.`;
  const descMobile = `${pluralCount(agentCount, 'agent')} in ${pluralCount(teams.length, 'team')}, ${pluralCount(edges.length, 'reporting line')}, listed top to bottom by reporting depth.`;
  const desktopNodes = roots.map((root) => orgGraphDesktopNode(root, basePath, teamNameById, teamIndexById)).join('');
  const mobileNodes = roots.map((root) => orgGraphMobileNode(root, basePath, teamNameById, teamIndexById)).join('');
  const desktopSvg = `<svg class="org-svg org-svg--desktop${scrollWide ? ' org-svg--wide' : ''}" viewBox="0 0 ${desktop.width} ${desktop.height}" width="${desktop.width}" height="${desktop.height}" role="group" aria-labelledby="org-graph-title" aria-describedby="org-graph-desc" xmlns="http://www.w3.org/2000/svg">
  <title id="org-graph-title">${esc(svgTitle)}</title>
  <desc id="org-graph-desc">${esc(descDesktop)}</desc>
  ${desktopNodes}
</svg>`;
  const mobileSvg = `<svg class="org-svg org-svg--mobile" viewBox="0 0 329 ${mobileHeight}" width="329" height="${mobileHeight}" role="group" aria-labelledby="org-graph-title-m" aria-describedby="org-graph-desc-m" xmlns="http://www.w3.org/2000/svg">
  <title id="org-graph-title-m">${esc(svgTitle)}</title>
  <desc id="org-graph-desc-m">${esc(descMobile)}</desc>
  ${mobileNodes}
</svg>`;
  let note;
  if (agentCount === 1) note = 'Select the agent to open their record.';
  else if (edges.length === 0) note = 'No reporting lines yet. Set a manager on an agent to draw the first line.';
  else note = 'Select an agent to open their record. Hover or tab to a card to trace its reporting lines.';
  const scrollNote = scrollWide
    ? ' <span class="graph-scroll-note">Scroll to see the whole org.</span>'
    : '';
  const edgeList = edges.length
    ? `<ul class="sr-only" aria-label="Reporting lines">${edges.map((edge) => `<li>${esc(edge.employee.display_name)} reports to ${esc(edge.manager.display_name)}.</li>`).join('')}</ul>`
    : '';
  return `<section class="card graph-card" aria-labelledby="org-chart-heading">
  <div class="graph-head">
    <div class="graph-count">${pluralCount(agentCount, 'agent')} <span>· ${pluralCount(teams.length, 'team')} · ${pluralCount(edges.length, 'reporting line')}</span></div>
    ${agentCount > 1 ? orgGraphLegend(teams) : ''}
  </div>
  <div class="graph-body${scrollWide ? ' graph-scroll' : ''}"${scrollWide ? ' tabindex="0" role="region" aria-label="Org graph — scroll horizontally to see all agents"' : ''}>
    <div class="graph-desktop">${desktopSvg}</div>
    <div class="graph-mobile">${mobileSvg}</div>
  </div>
  <p class="graph-note">${esc(note)}${scrollNote}</p>
  ${edgeList}
</section>`;
}

async function renderOrgPage(wf, workspace, ctx, url) {
  const [chart, summary] = await Promise.all([wf.getChart(), wf.getSummary()]);
  const alerts = summary.alerts && summary.alerts.length
    ? `<ul class="alert-list">${summary.alerts.map((a) => `<li>${esc(a.message)}</li>`).join('')}</ul>`
    : '';
  const stats = `<div class="stats">
    <div class="stat"><div class="n">${summary.counts.teams}</div><div class="l">Teams</div></div>
    <div class="stat"><div class="n">${summary.counts.positions}</div><div class="l">Positions</div></div>
    <div class="stat"><div class="n">${summary.counts.employees}</div><div class="l">Agents</div></div>
    <div class="stat"><div class="n">${summary.counts.active_employees}</div><div class="l">Active</div></div>
    <div class="stat"><div class="n">${summary.pending_changes}</div><div class="l">Pending sync</div></div>
  </div>`;

  const teamBands = chart.teams.length
    ? chart.teams.map((team) => {
        const positions = team.positions.length
          ? team.positions.map((p) => {
              const occupant = p.employee
                ? `<a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(p.employee.id)}">${esc(p.employee.display_name)}</a> <span class="meta">${esc(p.employee.state)}</span>`
                : '<span class="meta">Open</span>';
              return `<div class="position-card">
                <div class="row"><span class="title">${esc(p.title)}</span>${positionStatusBadge(p.status)}</div>
                <div class="role">${esc(p.role_key || 'no role key')}</div>
                <div class="meta">${occupant}</div>
              </div>`;
            }).join('')
          : '<div class="empty">No positions in this team yet.</div>';
        const employees = team.employees.length
          ? team.employees.map((e) => `<a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(e.id)}">${esc(e.display_name)}</a> <span class="meta">${esc(e.title || '')} · ${esc(e.state)}</span>`).join(' · ')
          : '<span class="meta">No agents yet.</span>';
        return `<section class="team-band" id="team-${esc(team.id)}">
          <div class="team-head">
            <h3><a href="${esc(ctx.base || '')}/teams/${encodeURIComponent(team.id)}">${esc(team.name)}</a></h3>
            ${team.charter ? `<span class="charter">${esc(team.charter)}</span>` : ''}
          </div>
          <div class="positions-grid">${positions}</div>
          <div class="meta" style="margin-top:8px">Roster: ${employees}</div>
        </section>`;
      }).join('')
    : `<div class="empty">No teams yet. ${ctx.canWrite === false ? 'Ask a workspace owner or admin to create the first team.' : `<a href="${esc(ctx.base || '')}/teams/new">Create the first team</a> to get started.`}</div>`;

  const unassigned = chart.unassigned_employees.length
    ? `<h2>Unassigned</h2><ul>${chart.unassigned_employees.map((e) => `<li><a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(e.id)}">${esc(e.display_name)}</a> <span class="meta">${esc(e.title || '')}</span></li>`).join('')}</ul>`
    : '';

  const callout = `<section class="onboarding-callout" aria-labelledby="connect-agent-heading">
    <h2 id="connect-agent-heading">Connect an agent</h2>
    <ol>
      <li><a href="/skill.md">Read the agent skill</a> — how an agent works with Crew.</li>
      <li><a href="${esc(ctx.base || '')}/keys">Create a workspace key</a> — owner or admin only.</li>
      <li><a href="/skill.md">Add the MCP config</a> — point your agent at <code>https://crew.tenon.page/mcp</code>.</li>
    </ol>
  </section>`;

  const body = `
  <h1>${esc(chart.org ? chart.org.name : workspace.name)}</h1>
  <div class="sub">Org chart and agent registry. Metadata only: Workforce does not run agents or hold keys.</div>
  ${alerts}
  ${callout}
  ${stats}
  <h2 id="org-chart-heading">Org chart</h2>
  ${renderOrgGraph(chart, { base: ctx.base || '', canWrite: ctx.canWrite !== false })}
  <h2>Teams and positions</h2>
  ${teamBands}
  <div class="meta" style="margin-top:12px">Work data unavailable: the task service is not connected in M0.</div>
  ${unassigned}`;
  return renderShell({ title: 'Org chart', ctx, active: 'org', body, url });
}

async function renderTeamPage(wf, workspace, teamId, ctx, url) {
  const chart = await wf.getChart();
  const team = chart.teams.find((t) => t.id === teamId);
  if (!team) return null;
  const employeeNameById = new Map();
  for (const t of chart.teams) for (const e of t.employees) employeeNameById.set(e.id, e.display_name);
  for (const e of chart.unassigned_employees) employeeNameById.set(e.id, e.display_name);
  const employees = team.employees.length
    ? team.employees.map((e) => `<tr>
        <td><a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(e.id)}">${esc(e.display_name)}</a></td>
        <td>${esc(e.title || '')}</td>
        <td>${stateBadge(e.state)}</td>
        <td>${syncBadge(e.sync_state)}</td>
        <td>${e.manager_employee_id ? `<a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(e.manager_employee_id)}">${esc(employeeNameById.get(e.manager_employee_id) || e.manager_employee_id)}</a>` : '<span class="meta">—</span>'}</td>
        <td>${esc(e.agent_handle || '—')}</td>
        <td>${e.budget_monthly_usd === null ? '—' : `$${esc(e.budget_monthly_usd)}`}</td>
      </tr>`).join('')
    : '<tr><td colspan="7" class="meta">No agents in this team yet.</td></tr>';
  const positions = team.positions.length
    ? team.positions.map((p) => `<tr>
        <td>${esc(p.title)}</td>
        <td>${esc(p.role_key || '—')}</td>
        <td>${positionStatusBadge(p.status)}</td>
        <td>${p.employee ? `<a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(p.employee.id)}">${esc(p.employee.display_name)}</a>` : '<span class="meta">Open</span>'}</td>
      </tr>`).join('')
    : '<tr><td colspan="4" class="meta">No positions in this team yet.</td></tr>';
  const body = `
  <a class="back" href="${esc(ctx.base || '')}/">← Org chart</a>
  <h1>${esc(team.name)}</h1>
  <div class="sub">${esc(team.charter || 'Team roster')}</div>
  <h2>Positions</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Title</th><th>Role key</th><th>Status</th><th>Agent</th></tr></thead>
    <tbody>${positions}</tbody>
  </table></div>
  <h2>Roster</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Agent</th><th>Title</th><th>State</th><th>Sync</th><th>Manager</th><th>Handle</th><th>Budget/mo</th></tr></thead>
    <tbody>${employees}</tbody>
  </table></div>
  ${ctx.canWrite === false ? '' : `<p><a class="primary" href="${esc(ctx.base || '')}/employees/new?team=${encodeURIComponent(team.id)}">New agent in ${esc(team.name)}</a></p>`}`;
  return renderShell({ title: team.name, ctx, active: 'org', body, url });
}

async function renderEmployeePage(wf, workspace, employeeId, ctx, url) {
  const detail = await wf.getEmployeeDetail(employeeId);
  if (!detail) return null;
  const tools = detail.tools.length
    ? `<div class="chips">${detail.tools.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>`
    : '<span class="meta">none</span>';
  const reports = detail.direct_reports.length
    ? detail.direct_reports.map((r) => `<a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(r.id)}">${esc(r.display_name)}</a>`).join(', ')
    : '<span class="meta">none</span>';
  const edges = detail.reporting_edges.length
    ? `<div class="table-wrap"><table><thead><tr><th>Manager</th><th>Kind</th><th>From</th><th>To</th><th>Reason</th></tr></thead><tbody>${detail.reporting_edges.map((e) => `<tr><td>${esc(e.manager_employee_id)}</td><td>${esc(e.kind)}</td><td>${esc(e.effective_from || '')}</td><td>${esc(e.effective_to || '')}</td><td>${esc(e.reason || '')}</td></tr>`).join('')}</tbody></table></div>`
    : '<div class="meta">No reporting edges.</div>';
  const events = detail.events.length
    ? `<ul>${detail.events.map((e) => `<li><strong>${esc(e.type)}</strong> <span class="meta">${esc(fmtTime(e.created_at))} · ${esc(e.actor || 'system')}</span></li>`).join('')}</ul>`
    : '<div class="meta">No events yet.</div>';
  const contracts = detail.contracts.length
    ? `<ul>${detail.contracts.map((c) => `<li>${esc(c.type)} · ${esc(c.terms_ref || 'no terms ref')} · ${esc(c.status)}</li>`).join('')}</ul>`
    : '<div class="meta">No contracts.</div>';
  const body = `
  <a class="back" href="${esc(ctx.base || '')}/">← Org chart</a>
  <div class="row">
    <div>
      <h1>${esc(detail.display_name)}</h1>
      <div class="sub">${esc(detail.title || 'Agent')}${detail.role_key ? ` · ${esc(detail.role_key)}` : ''}</div>
    </div>
    <div>${stateBadge(detail.state)} ${syncBadge(detail.sync_state)}</div>
  </div>
  ${ctx.canWrite === false ? '' : `<p><a class="primary" href="${esc(ctx.base || '')}/employees/${encodeURIComponent(detail.id)}/edit">Edit agent</a></p>`}
  <div class="card">
    <dl class="facts">
      <dt>Team</dt><dd>${detail.team ? `<a href="${esc(ctx.base || '')}/teams/${encodeURIComponent(detail.team.id)}">${esc(detail.team.name)}</a>` : '—'}</dd>
      <dt>Position</dt><dd>${detail.position ? `${esc(detail.position.title)} ${positionStatusBadge(detail.position.status)}` : '—'}</dd>
      <dt>Manager</dt><dd>${detail.manager ? `<a href="${esc(ctx.base || '')}/employees/${encodeURIComponent(detail.manager.id)}">${esc(detail.manager.display_name)}</a>` : '—'}</dd>
      <dt>Agent handle</dt><dd>${esc(detail.agent_handle || '—')}</dd>
      <dt>Program</dt><dd>${esc(detail.program || '—')}</dd>
      <dt>Model</dt><dd>${esc(detail.model || '—')}</dd>
      <dt>Tools</dt><dd>${tools}</dd>
      <dt>Budget</dt><dd>${detail.budget_monthly_usd === null ? '—' : `$${esc(detail.budget_monthly_usd)} / month`} · used $${esc(detail.budget_used_usd)}</dd>
      <dt>Context ref</dt><dd>${esc(detail.context_ref || '—')}</dd>
      <dt>Desired / reported</dt><dd>${esc(detail.desired_state)} / ${esc(detail.reported_state || '—')}</dd>
      <dt>Last synced</dt><dd>${esc(detail.last_synced_at || 'never')}</dd>
      <dt>Source</dt><dd>${esc(detail.source || 'manual')}</dd>
      <dt>Created</dt><dd>${esc(detail.created_at || '—')}</dd>
    </dl>
  </div>
  <h2>Instructions</h2>
  ${detail.instructions ? `<pre class="instructions">${esc(detail.instructions)}</pre>` : '<div class="meta">No instructions yet.</div>'}
  <h2>Direct reports</h2>
  <div class="card">${reports}</div>
  <h2>Reporting edges</h2>
  ${edges}
  <h2>Events</h2>
  <div class="card">${events}</div>
  <h2>Contracts</h2>
  <div class="card">${contracts}</div>
  <p><a href="/api/employees/${encodeURIComponent(detail.id)}">employee JSON</a></p>`;
  return renderShell({ title: detail.display_name, ctx, active: 'org', body, url });
}

function optionsHtml(items, selected, { empty = null } = {}) {
  const out = [];
  if (empty !== null) out.push(`<option value="">${esc(empty)}</option>`);
  for (const item of items) {
    out.push(`<option value="${esc(item.value)}"${String(item.value) === String(selected ?? '') ? ' selected' : ''}>${esc(item.label)}</option>`);
  }
  return out.join('');
}

async function renderPositionForm(wf, ctx, { values = {}, error = null } = {}) {
  const [teams, positions] = await Promise.all([wf.listTeams(), wf.listPositions()]);
  const teamOptions = optionsHtml(teams.map((t) => ({ value: t.id, label: t.name })), values.team_id, { empty: 'Select a team…' });
  const reportOptions = optionsHtml(
    positions.map((p) => ({ value: p.id, label: `${p.title} (${p.status})` })),
    values.reports_to_position_id,
    { empty: 'No manager position' }
  );
  const body = `
  <a class="back" href="${esc(ctx.base || '')}/">← Org chart</a>
  <h1>New position</h1>
  <div class="sub">A seat for an agent. The default spec is inherited when a new agent fills it.</div>
  ${error ? `<div class="banner err" role="alert">${esc(error)}</div>` : ''}
  <form class="form" method="post" action="${esc(ctx.base || '')}/positions">
    ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
    <div class="grid-2">
      <div class="field"><label for="title">Title</label><input id="title" name="title" type="text" required maxlength="160" value="${esc(values.title || '')}"></div>
      <div class="field"><label for="role_key">Role key</label><input id="role_key" name="role_key" type="text" maxlength="80" placeholder="researcher" value="${esc(values.role_key || '')}"></div>
    </div>
    <div class="field"><label for="team_id">Team</label><select id="team_id" name="team_id" required>${teamOptions}</select></div>
    <div class="field"><label for="reports_to_position_id">Reports to position</label><select id="reports_to_position_id" name="reports_to_position_id">${reportOptions}</select></div>
    <div class="grid-2">
      <div class="field"><label for="default_program">Default program</label><input id="default_program" name="default_program" type="text" maxlength="120" placeholder="openclaw" value="${esc(values.default_program || '')}"></div>
      <div class="field"><label for="default_model">Default model</label><input id="default_model" name="default_model" type="text" maxlength="160" placeholder="default" value="${esc(values.default_model || '')}"></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="default_tools">Default tools</label><input id="default_tools" name="default_tools" type="text" placeholder="tasks, web_search" value="${esc(values.default_tools || '')}"><div class="hint">Comma or newline separated.</div></div>
      <div class="field"><label for="default_budget_monthly_usd">Default monthly budget (USD)</label><input id="default_budget_monthly_usd" name="default_budget_monthly_usd" type="number" min="0" step="0.01" value="${esc(values.default_budget_monthly_usd || '')}"></div>
    </div>
    <div class="field"><label for="default_context_ref">Default context ref</label><input id="default_context_ref" name="default_context_ref" type="text" maxlength="200" value="${esc(values.default_context_ref || '')}"></div>
    <div class="field"><label for="default_instructions">Default instructions</label><textarea id="default_instructions" name="default_instructions" maxlength="8000">${esc(values.default_instructions || '')}</textarea></div>
    <button class="primary" type="submit">Create position</button>
  </form>`;
  return renderShell({ title: 'New position', ctx, active: 'position-new', body });
}

async function renderTeamForm(wf, ctx, { values = {}, error = null } = {}) {
  const teams = await wf.listTeams();
  const parentOptions = optionsHtml(teams.map((t) => ({ value: t.id, label: t.name })), values.parent_team_id, { empty: 'No parent team' });
  const body = `
  <a class="back" href="${esc(ctx.base || '')}/">← Org chart</a>
  <h1>New team</h1>
  <div class="sub">A team groups positions and agents. Create the first team before adding agents.</div>
  ${error ? `<div class="banner err" role="alert">${esc(error)}</div>` : ''}
  <form class="form" method="post" action="${esc(ctx.base || '')}/teams">
    ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
    <div class="field"><label for="name">Name</label><input id="name" name="name" type="text" required maxlength="120" value="${esc(values.name || '')}"></div>
    <div class="grid-2">
      <div class="field"><label for="slug">Slug</label><input id="slug" name="slug" type="text" maxlength="63" placeholder="research" value="${esc(values.slug || '')}"><div class="hint">Lowercase letters, digits and hyphens. Generated from the name if left blank.</div></div>
      <div class="field"><label for="parent_team_id">Parent team</label><select id="parent_team_id" name="parent_team_id">${parentOptions}</select></div>
    </div>
    <div class="field"><label for="charter">Charter</label><textarea id="charter" name="charter" maxlength="400">${esc(values.charter || '')}</textarea></div>
    <button class="primary" type="submit">Create team</button>
  </form>`;
  return renderShell({ title: 'New team', ctx, active: 'team-new', body });
}

async function renderEmployeeForm(wf, ctx, { values = {}, error = null } = {}) {
  const [teams, positions, employees] = await Promise.all([wf.listTeams(), wf.listPositions(), wf.listEmployees()]);
  const teamOptions = optionsHtml(teams.map((t) => ({ value: t.id, label: t.name })), values.team_id, { empty: teams.length ? 'Select a team…' : 'No teams yet — create a team first' });
  const positionOptions = optionsHtml(
    positions.filter((p) => p.status !== 'closed').map((p) => ({
      value: p.id,
      label: `${p.title} · ${teams.find((t) => t.id === p.team_id)?.name || p.team_id} (${p.status})`,
    })),
    values.position_id,
    { empty: 'No position (optional)' }
  );
  const managerOptions = optionsHtml(
    employees.map((e) => ({ value: e.id, label: `${e.display_name} · ${e.title || 'Agent'}` })),
    values.reports_to_employee_id,
    { empty: 'No manager (root)' }
  );
  if (teams.length === 0) {
    // Team is required on an agent; with no teams the form could never submit.
    // Show the one action that unblocks the user instead of a required select
    // with no options.
    const body = `
  <a class="back" href="${esc(ctx.base || '')}/">← Org chart</a>
  <h1>New agent</h1>
  <div class="sub">Creates a <strong>draft</strong> employee record. Workforce stores metadata only: no keys, no runtime.</div>
  <div class="banner info" role="status">No teams yet. <a href="${esc(ctx.base || '')}/teams/new">Create the first team</a> before creating an agent.</div>
  <p>Every agent belongs to a team. Create your first team, then come back to add the agent.</p>
  <p><a class="primary" href="${esc(ctx.base || '')}/teams/new">Create the first team</a></p>`;
    return renderShell({ title: 'New agent', ctx, active: 'employee-new', body });
  }
  const body = `
  <a class="back" href="${esc(ctx.base || '')}/">← Org chart</a>
  <h1>New agent</h1>
  <div class="sub">Creates a <strong>draft</strong> employee record. Workforce stores metadata only: no keys, no runtime.</div>
  ${error ? `<div class="banner err" role="alert">${esc(error)}</div>` : ''}
  <form class="form" method="post" action="${esc(ctx.base || '')}/employees">
    ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
    <div class="grid-2">
      <div class="field"><label for="display_name">Display name</label><input id="display_name" name="display_name" type="text" required maxlength="120" value="${esc(values.display_name || '')}"></div>
      <div class="field"><label for="title">Title</label><input id="title" name="title" type="text" maxlength="160" placeholder="Research Analyst" value="${esc(values.title || '')}"></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="role_key">Role key</label><input id="role_key" name="role_key" type="text" maxlength="80" placeholder="researcher" value="${esc(values.role_key || '')}"></div>
      <div class="field"><label for="agent_handle">Agent handle</label><input id="agent_handle" name="agent_handle" type="text" maxlength="80" placeholder="researcher-1" value="${esc(values.agent_handle || '')}"><div class="hint">Join key the chief of staff uses; unique per workspace.</div></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="team_id">Team</label><select id="team_id" name="team_id" required>${teamOptions}</select><div class="hint">Required by the API: every agent belongs to a team. <a href="${esc(ctx.base || '')}/teams/new">Create a team</a> if none exists.</div></div>
      <div class="field"><label for="position_id">Position</label><select id="position_id" name="position_id">${positionOptions}</select></div>
    </div>
    <div class="field"><label for="reports_to_employee_id">Reports to</label><select id="reports_to_employee_id" name="reports_to_employee_id">${managerOptions}</select></div>
    <div class="grid-2">
      <div class="field"><label for="program">Program</label><input id="program" name="program" type="text" maxlength="120" placeholder="openclaw" value="${esc(values.program || '')}"></div>
      <div class="field"><label for="model">Model</label><input id="model" name="model" type="text" maxlength="160" placeholder="default" value="${esc(values.model || '')}"></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="tools">Tools</label><input id="tools" name="tools" type="text" placeholder="tasks, web_search" value="${esc(values.tools || '')}"><div class="hint">Comma or newline separated allowlist.</div></div>
      <div class="field"><label for="budget_monthly_usd">Monthly budget (USD)</label><input id="budget_monthly_usd" name="budget_monthly_usd" type="number" min="0" step="0.01" value="${esc(values.budget_monthly_usd || '')}"></div>
    </div>
    <div class="field"><label for="context_ref">Context ref</label><input id="context_ref" name="context_ref" type="text" maxlength="200" value="${esc(values.context_ref || '')}"></div>
    <div class="field"><label for="instructions">Instructions</label><textarea id="instructions" name="instructions" maxlength="8000">${esc(values.instructions || '')}</textarea></div>
    <button class="primary" type="submit">Create draft agent</button>
  </form>`;
  return renderShell({ title: 'New agent', ctx, active: 'employee-new', body });
}

function employeeFormValues(detail) {
  return {
    display_name: detail.display_name || '',
    title: detail.title || '',
    role_key: detail.role_key || '',
    agent_handle: detail.agent_handle || '',
    team_id: detail.team_id || '',
    position_id: detail.position_id || '',
    reports_to_employee_id: detail.reports_to_employee_id || '',
    program: detail.program || '',
    model: detail.model || '',
    tools: Array.isArray(detail.tools) ? detail.tools.join(', ') : '',
    budget_monthly_usd: detail.budget_monthly_usd ?? '',
    context_ref: detail.context_ref || '',
    instructions: detail.instructions || '',
  };
}

async function renderEmployeeEditForm(wf, ctx, employeeId, { values = null, error = null } = {}) {
  const detail = await wf.getEmployeeDetail(employeeId);
  if (!detail) return null;
  const v = values || employeeFormValues(detail);
  const [teams, positions, employees] = await Promise.all([wf.listTeams(), wf.listPositions(), wf.listEmployees()]);
  const teamOptions = optionsHtml(teams.map((t) => ({ value: t.id, label: t.name })), v.team_id, { empty: 'Select a team…' });
  // Keep the agent's current position selectable even if it was closed; otherwise
  // saving any edit would silently clear position_id.
  const selectablePositions = positions.filter((p) => p.status !== 'closed' || p.id === v.position_id);
  const positionOptions = optionsHtml(
    selectablePositions.map((p) => ({
      value: p.id,
      label: `${p.title} · ${teams.find((t) => t.id === p.team_id)?.name || p.team_id} (${p.status})`,
    })),
    v.position_id,
    { empty: 'No position (optional)' }
  );
  const managerOptions = optionsHtml(
    employees.filter((e) => e.id !== detail.id).map((e) => ({ value: e.id, label: `${e.display_name} · ${e.title || 'Agent'}` })),
    v.reports_to_employee_id,
    { empty: 'No manager (root)' }
  );
  const body = `
  <a class="back" href="${esc(ctx.base || '')}/employees/${encodeURIComponent(detail.id)}">← ${esc(detail.display_name)}</a>
  <h1>Edit agent</h1>
  <div class="sub">Updates the employee record and instructions. Lifecycle and sync fields stay with their flows.</div>
  ${error ? `<div class="banner err" role="alert">${esc(error)}</div>` : ''}
  <form class="form" method="post" action="${esc(ctx.base || '')}/employees/${encodeURIComponent(detail.id)}">
    ${ctx.csrf ? `<input type="hidden" name="_csrf" value="${esc(ctx.csrf)}">` : ''}
    <div class="grid-2">
      <div class="field"><label for="display_name">Display name</label><input id="display_name" name="display_name" type="text" required maxlength="120" value="${esc(v.display_name || '')}"></div>
      <div class="field"><label for="title">Title</label><input id="title" name="title" type="text" maxlength="160" placeholder="Research Analyst" value="${esc(v.title || '')}"></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="role_key">Role key</label><input id="role_key" name="role_key" type="text" maxlength="80" placeholder="researcher" value="${esc(v.role_key || '')}"></div>
      <div class="field"><label for="agent_handle">Agent handle</label><input id="agent_handle" name="agent_handle" type="text" maxlength="80" placeholder="researcher-1" value="${esc(v.agent_handle || '')}"><div class="hint">Join key the chief of staff uses; unique per workspace.</div></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="team_id">Team</label><select id="team_id" name="team_id" required>${teamOptions}</select></div>
      <div class="field"><label for="position_id">Position</label><select id="position_id" name="position_id">${positionOptions}</select></div>
    </div>
    <div class="field"><label for="reports_to_employee_id">Reports to</label><select id="reports_to_employee_id" name="reports_to_employee_id">${managerOptions}</select></div>
    <div class="grid-2">
      <div class="field"><label for="program">Program</label><input id="program" name="program" type="text" maxlength="120" placeholder="openclaw" value="${esc(v.program || '')}"></div>
      <div class="field"><label for="model">Model</label><input id="model" name="model" type="text" maxlength="160" placeholder="default" value="${esc(v.model || '')}"></div>
    </div>
    <div class="grid-2">
      <div class="field"><label for="tools">Tools</label><input id="tools" name="tools" type="text" placeholder="tasks, web_search" value="${esc(v.tools || '')}"><div class="hint">Comma or newline separated allowlist.</div></div>
      <div class="field"><label for="budget_monthly_usd">Monthly budget (USD)</label><input id="budget_monthly_usd" name="budget_monthly_usd" type="number" min="0" step="0.01" value="${esc(v.budget_monthly_usd ?? '')}"></div>
    </div>
    <div class="field"><label for="context_ref">Context ref</label><input id="context_ref" name="context_ref" type="text" maxlength="200" value="${esc(v.context_ref || '')}"></div>
    <div class="field"><label for="instructions">Instructions</label><textarea id="instructions" name="instructions" maxlength="8000">${esc(v.instructions || '')}</textarea></div>
    <button class="primary" type="submit">Save changes</button>
  </form>`;
  return renderShell({ title: `Edit ${detail.display_name}`, ctx, active: 'org', body });
}

async function renderKeysPage(workspace, ctx, url, { created = null, error = null } = {}) {
  const base = ctx.base || '';
  const keys = await store.listApiKeys(workspace.id);
  const csrf = ctx.csrf || '';
  const spacesKeysHref = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/keys`;
  const showOnce = created
    ? `<div class="banner ok" role="status" data-key-show-once>
        <div><strong>New key:</strong> <code>${esc(created.key)}</code></div>
        <div>Copy now; shown once; stored hashed.</div>
        <div class="meta">Prefix ${esc(created.api_key.prefix)} · label ${esc(created.api_key.label || '')}</div>
      </div>`
    : '';
  const rows = keys.length
    ? keys.map((k) => {
        const scopes = normalizeStoredScopes(k.scopes);
        const active = !k.revoked_at;
        const revoke = active
          ? `<form method="post" action="${esc(base)}/keys/${encodeURIComponent(k.id)}/revoke">
              <input type="hidden" name="_csrf" value="${esc(csrf)}">
              <button class="link-button" type="submit">Revoke</button>
            </form>`
          : '<span class="meta">—</span>';
        return `<tr>
          <td><code>${esc(k.prefix)}</code></td>
          <td>${esc(k.label || '')}</td>
          <td>${scopes.map((s) => `<span class="chip">${esc(s)}</span>`).join(' ')}</td>
          <td>${esc(k.created_by || '—')}</td>
          <td>${esc(fmtTime(k.created_at))}</td>
          <td>${k.last_used_at ? esc(fmtTime(k.last_used_at)) : '<span class="meta">Never</span>'}</td>
          <td><span class="badge ${active ? 'state-active' : 'state-archived'}">${active ? 'active' : 'revoked'}</span></td>
          <td>${revoke}</td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="8" class="meta">No legacy keys yet.</td></tr>';
  const body = `
  <h1>Legacy keys</h1>
  <div class="sub">Workspace ${esc(workspace.name)} · keys created here before workspace keys moved to Spaces. They keep working until revoked. Read the <a href="/skill.md">Crew skill</a> for onboarding and import steps.</div>
  <div class="banner" role="status"><strong>Legacy keys.</strong> New workspace keys are created in Spaces and work in tenon and Crew. <a href="${esc(spacesKeysHref)}">Open workspace keys in Spaces</a>.</div>
  ${error ? `<div class="banner err" role="alert">${esc(error)}</div>` : ''}
  ${showOnce}
  <h2>Legacy keys</h2>
  <div class="table-wrap">
    <table>
      <thead><tr><th>Prefix</th><th>Label</th><th>Scopes</th><th>Created by</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
  return renderShell({ title: 'Legacy keys', ctx, active: 'keys', body, url });
}

function renderAuthPage({ title, heading, sub, redirectTo = '/', entry = 'login', error = false }) {
  const qs = new URLSearchParams();
  if (redirectTo && redirectTo !== '/') qs.set('redirect_to', redirectTo);
  if (entry === 'signup') qs.set('entry', 'signup');
  const href = `/auth/google/start${qs.toString() ? `?${qs}` : ''}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Tenon Workforce</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<main class="auth-page">
  <div class="card">
    <div class="auth-head">
      ${brandHtml('')}
      ${productsMenuHtml()}
    </div>
    <h1 style="margin-top:14px">${esc(heading)}</h1>
    <div class="sub">${esc(sub)}</div>
    ${error ? '<div class="banner err" role="alert">Google sign-in did not complete. Try again.</div>' : ''}
    <a class="primary" href="${esc(href)}">Continue with Google</a>
    <p class="meta" style="margin-top:14px">Open signup: a Google account with no workspace gets a new personal workspace.</p>
    <p class="meta" style="margin-top:10px"><a href="/skill.md">Agent skill</a> — install the Crew skill in your agent.</p>
  </div>
</main>
</body>
</html>`;
}

function renderMessagePage(title, message, { link = '/', linkLabel = 'Back' } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Tenon Workforce</title><style>${PAGE_CSS}</style></head>
<body><main class="auth-page"><div class="card">
<div class="auth-head">${brandHtml('')}${productsMenuHtml()}</div><h1 style="margin-top:14px">${esc(title)}</h1><div class="sub">${esc(message)}</div>
<a class="primary" href="${esc(link)}">${esc(linkLabel)}</a>
</div></main></body></html>`;
}

function renderChooserPage(auth, memberships) {
  const rows = memberships.map((m) => `<li class="card"><a href="/w/${encodeURIComponent(m.workspace.slug)}/">${esc(m.workspace.name)}</a> <span class="meta">${esc(m.role)} · ${esc(m.workspace.slug)}</span></li>`).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Choose a workspace — Tenon Workforce</title><style>${PAGE_CSS}</style></head>
<body><main class="auth-page"><div class="card">
<div class="auth-head">${brandHtml('')}${productsMenuHtml()}</div><h1 style="margin-top:14px">Choose a workspace</h1>
<div class="sub">Signed in as ${esc(auth.user.email || auth.user.id)}</div>
<ul style="list-style:none;padding:0">${rows}</ul>
<form method="post" action="/logout"><input type="hidden" name="_csrf" value="${esc(auth.session.csrf_token)}"><button class="link-button" type="submit">Sign out</button></form>
</div></main></body></html>`;
  return html;
}

// --- Form parsing -----------------------------------------------------------

function parseListField(raw) {
  if (typeof raw !== 'string') return [];
  return [...new Set(raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean))];
}

function parseOptionalNumberField(raw, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${label} must be a non-negative number`);
  return n;
}

function positionBodyFromForm(form) {
  const defaultSpec = {};
  if (form.default_program && form.default_program.trim()) defaultSpec.program = form.default_program.trim();
  if (form.default_model && form.default_model.trim()) defaultSpec.model = form.default_model.trim();
  const tools = parseListField(form.default_tools || '');
  if (tools.length) defaultSpec.tools = tools;
  const budget = parseOptionalNumberField(form.default_budget_monthly_usd, 'default_budget_monthly_usd');
  if (budget !== null) defaultSpec.budget_monthly_usd = budget;
  if (form.default_context_ref && form.default_context_ref.trim()) defaultSpec.context_ref = form.default_context_ref.trim();
  if (form.default_instructions && form.default_instructions.trim()) defaultSpec.instructions = form.default_instructions.trim();
  return {
    team_id: form.team_id || null,
    title: form.title || '',
    role_key: form.role_key || null,
    reports_to_position_id: form.reports_to_position_id || null,
    default_spec: defaultSpec,
  };
}

function teamBodyFromForm(form) {
  const body = { name: form.name || '' };
  if (form.slug && form.slug.trim()) body.slug = form.slug.trim();
  if (form.parent_team_id) body.parent_team_id = form.parent_team_id;
  if (form.charter && form.charter.trim()) body.charter = form.charter.trim();
  return body;
}

function employeeBodyFromForm(form) {
  const body = {
    display_name: form.display_name || '',
    title: form.title || null,
    role_key: form.role_key || null,
    team_id: form.team_id || null,
    position_id: form.position_id || null,
    reports_to_employee_id: form.reports_to_employee_id || null,
    agent_handle: form.agent_handle || null,
    program: form.program || null,
    model: form.model || null,
    tools: parseListField(form.tools || ''),
    budget_monthly_usd: parseOptionalNumberField(form.budget_monthly_usd, 'budget_monthly_usd'),
    context_ref: form.context_ref || null,
    instructions: form.instructions || null,
  };
  return body;
}

// --- API --------------------------------------------------------------------

function handleHealth(wf, { hosted = false } = {}) {
  if (hosted) return { ok: true, service: WORKFORCE_SERVICE, version: WORKFORCE_VERSION };
  return (async () => {
    const summary = await wf.getSummary();
    return {
      ok: true,
      service: WORKFORCE_SERVICE,
      version: WORKFORCE_VERSION,
      store: store.kind,
      counts: summary.counts,
      now: nowIso(),
    };
  })();
}

async function buildPublicEnvelope(workspaceId, slug) {
  const wf = store.forWorkspace(workspaceId);
  const [org, teams, positions, employees, edges] = await Promise.all([
    wf.getOrg(), wf.listTeams(), wf.listPositions(), wf.listEmployees(), wf.listReportingEdges(),
  ]);
  const envelope = redactRecord(buildPublicOrg({ slug, org, teams, positions, employees, edges }));
  assertPublicPayloadClean(envelope);
  return envelope;
}

function publicEnvelopeError(err, { publish = false } = {}) {
  if (err && err.code === 'public_denylist_hit') {
    return new HttpError(
      publish ? 400 : 500,
      'Public org failed the safety check',
      { hits: err.hits },
      'public_denylist_hit'
    );
  }
  return err;
}

async function listPublicOrgSummaries() {
  const rows = await store.listPublicOrgs();
  const orgs = rows.map((r) => ({ slug: r.slug, name: r.name, updated_at: r.updated_at ?? r.published_at ?? null }));
  return { orgs, count: orgs.length };
}

async function handlePublic(req, res, url, seg, method) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, accept, mcp-protocol-version');
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-max-age': '600', 'content-length': 0 });
    res.end();
    return;
  }

  if (seg[1] === 'orgs') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (seg.length === 2) {
      const payload = await listPublicOrgSummaries();
      sendPublicJson(res, 200, payload, { cacheControl: 'public, max-age=60' });
      return;
    }
    if (seg.length === 3) {
      const row = await store.getPublicOrgBySlug(seg[2]);
      if (!row || row.published !== true) throw new HttpError(404, 'Public org not found');
      let envelope;
      try {
        envelope = await buildPublicEnvelope(row.workspace_id, row.slug);
      } catch (err) {
        throw publicEnvelopeError(err);
      }
      sendPublicJson(res, 200, envelope, { cacheControl: 'public, max-age=60' });
      return;
    }
    throw new HttpError(404, 'Not found');
  }

  if (seg[1] === 'mcp') {
    if (seg.length !== 2) throw new HttpError(404, 'Not found');
    if (method === 'GET' || method === 'HEAD') {
      throw new HttpError(405, 'Method not allowed; POST JSON-RPC to /public/mcp');
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const raw = await readRawBody(req);
    let message;
    try {
      message = raw.trim() ? JSON.parse(raw) : null;
    } catch {
      sendPublicJson(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const response = await processPublicMcp(message, {
      listPublicOrgs: listPublicOrgSummaries,
      getPublicOrg: async (slug) => {
        const row = await store.getPublicOrgBySlug(slug);
        if (!row || row.published !== true) return null;
        try {
          return await buildPublicEnvelope(row.workspace_id, row.slug);
        } catch (err) {
          throw publicEnvelopeError(err);
        }
      },
    });
    if (response === null) {
      res.writeHead(202, { 'cache-control': 'no-store', 'content-length': 0 });
      res.end();
      return;
    }
    sendPublicJson(res, 200, response, { cacheControl: 'no-store' });
    return;
  }

  throw new HttpError(404, 'Not found');
}

async function dispatchApi(req, res, url, seg, method, { wf, workspace, actor = null, member = null, hosted = false }) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    checkSameOrigin(req);
    const isKeyRotate = method === 'POST' && seg[1] === 'keys' && seg.length === 4 && seg[3] === 'rotate';
    if (method !== 'DELETE' && !isKeyRotate) requireJsonContentType(req);
  }
  const isRead = method === 'GET' || method === 'HEAD';
  if (!isRead && hosted && (!member || !MEMBER_WRITE_ROLE_SET.has(member.role))) {
    throw new HttpError(403, 'Your role is read-only', undefined, 'read_only');
  }

  if (seg.length === 2 && seg[1] === 'session') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, {
      auth: hosted ? 'session' : 'off',
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      role: member ? member.role : 'owner',
      csrf_token: member?.csrf_token || null,
    });
    return;
  }

  if (seg[1] === 'keys') {
    if (hosted && (!member || !['owner', 'admin'].includes(member.role))) {
      throw new HttpError(403, 'Only workspace owners or admins can manage keys', undefined, 'owner_admin_only');
    }
    const meta = requestMeta(req, res);
    const createdBy = actor || 'local';
    if (seg.length === 2) {
      if (method === 'GET' || method === 'HEAD') {
        const keys = (await store.listApiKeys(workspace.id)).map(apiKeyMetaOut);
        sendJson(res, 200, { keys, count: keys.length });
        return;
      }
      if (method === 'POST') {
        if (SPACES_CUTOVER_ON) {
          throw new HttpError(
            410,
            'Legacy key minting is disabled; create workspace keys in Spaces',
            { target: `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/keys` },
            'legacy_mint_disabled',
          );
        }
        const body = await readBody(req);
        const label = normalizeKeyLabel(body.label);
        const scopes = normalizeKeyScopes(body.scopes);
        const generated = generateApiKey();
        const row = await store.createApiKey({
          id: newId('key'),
          workspaceId: workspace.id,
          keyHash: generated.keyHash,
          prefix: generated.prefix,
          label,
          scopes,
          createdBy,
          now: nowIso(),
        });
        await writeAudit(workspace.id, {
          actor: createdBy, action: 'key.create', target: row.id, outcome: 'ok', ...meta,
        });
        sendJson(res, 201, { key: generated.key, api_key: apiKeyCreateOut(row) });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'DELETE') {
        const before = (await store.listApiKeys(workspace.id)).find((k) => k.id === id);
        const row = await store.revokeApiKey(workspace.id, id, { now: nowIso() });
        await writeAudit(workspace.id, {
          actor: createdBy,
          action: 'key.revoke',
          target: row.id,
          outcome: before && before.revoked_at ? 'already_revoked' : 'revoked',
          ...meta,
        });
        sendJson(res, 200, { ok: true, revoked_at: row.revoked_at });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 4 && seg[3] === 'rotate') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      if (SPACES_CUTOVER_ON) {
        throw new HttpError(
          410,
          'Legacy key rotation is disabled; rotate workspace keys in Spaces',
          { target: `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/keys` },
          'legacy_mint_disabled',
        );
      }
      const old = (await store.listApiKeys(workspace.id)).find((k) => k.id === seg[2]);
      if (!old) throw new HttpError(404, 'API key not found');
      const revoked = await store.revokeApiKey(workspace.id, old.id, { now: nowIso() });
      const generated = generateApiKey();
      const row = await store.createApiKey({
        id: newId('key'),
        workspaceId: workspace.id,
        keyHash: generated.keyHash,
        prefix: generated.prefix,
        label: old.label || 'rotated key',
        scopes: normalizeKeyScopes(normalizeStoredScopes(old.scopes)),
        createdBy,
        now: nowIso(),
      });
      await writeAudit(workspace.id, {
        actor: createdBy,
        action: 'key.rotate',
        target: revoked.id,
        outcome: 'ok',
        ...meta,
      });
      sendJson(res, 201, { key: generated.key, api_key: apiKeyCreateOut(row) });
      return;
    }
    throw new HttpError(404, 'Not found');
  }

  if (seg.length === 2 && seg[1] === 'org') {
    if (method === 'GET') {
      sendJson(res, 200, { org: orgOut(await wf.getOrg()) });
      return;
    }
    if (method === 'PATCH') {
      const body = await readBody(req);
      sendJson(res, 200, { org: await wf.updateOrg(body, { actor }) });
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (seg.length === 3 && seg[1] === 'org' && seg[2] === 'chart') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await wf.getChart());
    return;
  }

  if (seg.length === 3 && seg[1] === 'org' && seg[2] === 'publication') {
    const requirePublisher = () => {
      if (hosted && (!member || !['owner', 'admin'].includes(member.role))) {
        throw new HttpError(403, 'Only workspace owners or admins can publish', undefined, 'owner_admin_only');
      }
    };
    if (method === 'GET') {
      const pub = await store.getPublication(workspace.id);
      sendJson(res, 200, {
        publication: pub ? { slug: pub.slug, url: publicOrgUrl(pub.slug, PUBLIC_URL) } : null,
      });
      return;
    }
    if (method === 'POST') {
      requirePublisher();
      const body = await readBody(req);
      const slug = validatePublicSlug(body.slug);
      let envelope;
      try {
        envelope = await buildPublicEnvelope(workspace.id, slug);
      } catch (err) {
        throw publicEnvelopeError(err, { publish: true });
      }
      const pub = await store.publishPublicOrg({
        slug,
        workspaceId: workspace.id,
        name: envelope.name,
        actor,
        now: nowIso(),
      });
      sendJson(res, 201, { publication: { slug: pub.slug, url: publicOrgUrl(pub.slug, PUBLIC_URL) } });
      return;
    }
    if (method === 'DELETE') {
      requirePublisher();
      await store.unpublishPublicOrg(workspace.id);
      sendJson(res, 200, { ok: true });
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (seg[1] === 'teams') {
    if (seg.length === 2) {
      if (method === 'GET') {
        const teams = await wf.listTeams();
        sendJson(res, 200, { teams, count: teams.length });
        return;
      }
      if (method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { team: await wf.createTeam(body, { actor }) });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'GET') {
        const team = await wf.getTeam(id);
        if (!team) throw new HttpError(404, 'Team not found');
        const positions = (await wf.listPositions()).filter((p) => p.team_id === id);
        const employees = (await wf.listEmployees({ team: id }));
        sendJson(res, 200, { team, positions, employees });
        return;
      }
      if (method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { team: await wf.updateTeam(id, body, { actor }) });
        return;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await wf.deleteTeam(id, { actor }));
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
  }

  if (seg[1] === 'positions') {
    if (seg.length === 2) {
      if (method === 'GET') {
        let positions = await wf.listPositions();
        const status = url.searchParams.get('status');
        const teamId = url.searchParams.get('team_id');
        if (status) positions = positions.filter((p) => p.status === status);
        if (teamId) positions = positions.filter((p) => p.team_id === teamId);
        sendJson(res, 200, { positions, count: positions.length });
        return;
      }
      if (method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { position: await wf.createPosition(body, { actor }) });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'GET') {
        const position = await wf.getPosition(id);
        if (!position) throw new HttpError(404, 'Position not found');
        const employees = (await wf.listEmployees()).filter((e) => e.position_id === id);
        sendJson(res, 200, { position, employees });
        return;
      }
      if (method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { position: await wf.updatePosition(id, body, { actor }) });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
  }

  if (seg[1] === 'employees') {
    if (seg.length === 2) {
      if (method === 'GET') {
        const employees = await wf.listEmployees({
          state: url.searchParams.get('state'),
          team: url.searchParams.get('team'),
          sync: url.searchParams.get('sync'),
          q: url.searchParams.get('q'),
        });
        sendJson(res, 200, { employees, count: employees.length });
        return;
      }
      if (method === 'POST') {
        const body = await readBody(req);
        sendJson(res, 201, { employee: await wf.createEmployee(body, { actor }) });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'GET') {
        const detail = await wf.getEmployeeDetail(id);
        if (!detail) throw new HttpError(404, 'Employee not found');
        sendJson(res, 200, detail);
        return;
      }
      if (method === 'PATCH') {
        const body = await readBody(req);
        sendJson(res, 200, { employee: await wf.updateEmployee(id, body, { actor }) });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 4) {
      const id = seg[2];
      const action = seg[3];
      const meta = requestMeta(req, res);
      const lifecycle = async (fn, { auditAction, webhookType, roleGate = null }) => {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        if (roleGate && hosted && (!member || !roleGate.includes(member.role))) {
          throw new HttpError(403, 'Only workspace owners or admins can terminate agents', undefined, 'owner_admin_only');
        }
        const result = await fn();
        await writeAudit(workspace.id, {
          actor,
          action: auditAction,
          target: id,
          outcome: 'ok',
          ...meta,
        });
        if (webhookType) {
          await emitWebhookEvent(workspace.id, webhookType, {
            employee: result.employee,
            ...(result.event?.data || {}),
          });
        }
        sendJson(res, 200, { employee: result.employee, event: result.event });
        return result;
      };
      if (action === 'hire') {
        await lifecycle(() => wf.hireEmployee(id, { actor }), {
          auditAction: 'employee.hire', webhookType: 'employee.hire_requested',
        });
        return;
      }
      if (action === 'pause') {
        await lifecycle(() => wf.pauseEmployee(id, { actor }), {
          auditAction: 'employee.pause', webhookType: 'employee.paused',
        });
        return;
      }
      if (action === 'resume') {
        await lifecycle(() => wf.resumeEmployee(id, { actor }), {
          auditAction: 'employee.resume', webhookType: 'employee.resumed',
        });
        return;
      }
      if (action === 'terminate') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readBody(req);
        await lifecycle(() => wf.terminateEmployee(id, body, { actor }), {
          auditAction: 'employee.terminate',
          webhookType: 'employee.termination_requested',
          roleGate: ['owner', 'admin'],
        });
        return;
      }
      if (action === 'reinstate') {
        await lifecycle(() => wf.reinstateEmployee(id, { actor }), {
          auditAction: 'employee.reinstate', webhookType: 'employee.reinstated',
        });
        return;
      }
      if (action === 'archive') {
        await lifecycle(() => wf.archiveEmployee(id, { actor }), {
          auditAction: 'employee.archive', webhookType: 'employee.archived',
        });
        return;
      }
      if (action === 'sync') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const current = await wf.getEmployee(id);
        if (!current) throw new HttpError(404, 'Employee not found');
        if (['draft', 'archived'].includes(current.state)) {
          throw new HttpError(409, `Nothing to resync from state ${current.state}`, undefined, 'illegal_transition');
        }
        const now = nowIso();
        await wf._internals.appendChange({
          entity: 'employee', entity_id: id, op: 'update', payload: current, actor, at: now,
        });
        const eventType = current.state === 'onboarding' ? 'employee.hire_requested'
          : current.state === 'paused' ? 'employee.paused'
            : current.state === 'terminating' ? 'employee.termination_requested'
              : 'employee.resumed';
        const event = await wf._internals.appendEvent({
          employee_id: id, type: eventType, actor, data: { resync_requested: true, state: current.state }, at: now,
        });
        await writeAudit(workspace.id, { actor, action: 'employee.sync', target: id, outcome: 'ok', ...meta });
        await emitWebhookEvent(workspace.id, eventType, { employee: current, resync_requested: true });
        sendJson(res, 200, { employee: current, event, resync: true });
        return;
      }
      if (action === 'usage') {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
        const body = await readBody(req);
        const result = await wf.recordUsage({ ...body, employee_id: id }, { actor });
        await writeAudit(workspace.id, { actor, action: 'employee.usage', target: id, outcome: 'ok', ...meta });
        sendJson(res, 200, result);
        return;
      }
      if (action === 'work') {
        if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
        const employee = await wf.getEmployee(id);
        if (!employee) throw new HttpError(404, 'Employee not found');
        const linked = employee.agent_handle
          ? await store.listTasksByOwner(workspace.id, employee.agent_handle)
          : { tasks: [], action_items: [] };
        sendJson(res, 200, buildWorkResponse(employee, linked));
        return;
      }
      throw new HttpError(404, 'Not found');
    }
  }

  if (seg.length === 2 && seg[1] === 'summary') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await wf.getSummary());
    return;
  }

  if (seg[1] === 'webhooks') {
    if (hosted && (!member || !['owner', 'admin'].includes(member.role))) {
      throw new HttpError(403, 'Only workspace owners or admins can manage webhooks', undefined, 'owner_admin_only');
    }
    const meta = requestMeta(req, res);
    if (seg.length === 2) {
      if (method === 'GET' || method === 'HEAD') {
        const webhooks = await store.listWebhooks(workspace.id);
        sendJson(res, 200, { webhooks, count: webhooks.length });
        return;
      }
      if (method === 'POST') {
        const body = await readBody(req);
        const url = normalizeWebhookUrl(body.url, { allowLoopback: DEV_INSECURE });
        const events = normalizeWebhookEvents(body.events);
        const description = normalizeWebhookDescription(body.description);
        const existingHooks = await store.listWebhooks(workspace.id);
        if (existingHooks.length >= WEBHOOK_MAX_PER_WORKSPACE) {
          throw new HttpError(409, `Webhook limit reached (max ${WEBHOOK_MAX_PER_WORKSPACE} per workspace)`, undefined, 'webhook_limit');
        }
        const id = newId('wh');
        const row = await store.createWebhook({
          id,
          workspaceId: workspace.id,
          url,
          events,
          description,
          active: body.active === undefined ? true : Boolean(body.active),
          createdBy: actor,
          now: nowIso(),
        });
        await writeAudit(workspace.id, {
          actor, action: 'webhook.create', target: id, outcome: 'ok', ...meta,
        });
        const secret = WEBHOOK_MASTER_SECRET ? deriveWebhookSecret(id, WEBHOOK_MASTER_SECRET) : null;
        sendJson(res, 201, {
          webhook: row,
          signing_secret: secret,
          secret_shown_once: true,
        });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 3) {
      const id = seg[2];
      if (method === 'DELETE') {
        const existing = await store.getWebhook(workspace.id, id);
        if (!existing) throw new HttpError(404, 'Webhook not found');
        const result = await store.deleteWebhook(workspace.id, id);
        await writeAudit(workspace.id, {
          actor, action: 'webhook.delete', target: id, outcome: 'ok', ...meta,
        });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (method === 'GET') {
        const webhook = await store.getWebhook(workspace.id, id);
        if (!webhook) throw new HttpError(404, 'Webhook not found');
        const deliveries = await store.listWebhookDeliveries(workspace.id, { webhookId: id, limit: 50 });
        sendJson(res, 200, { webhook, deliveries });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    throw new HttpError(404, 'Not found');
  }

  if (seg.length === 2 && seg[1] === 'export') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    if (hosted && member && !['owner'].includes(member.role)) {
      throw new HttpError(403, 'Only workspace owners can export');
    }
    sendJson(res, 200, await wf.exportData(workspace));
    return;
  }

  if (seg.length === 2 && seg[1] === 'import') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    if (hosted && member && !['owner', 'admin'].includes(member.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can import');
    }
    const body = await readBody(req);
    const payload = body && body.data && body.data.format ? body.data : body;
    const mode = url.searchParams.get('mode') || (typeof body.mode === 'string' ? body.mode : 'replace');
    if (!['replace', 'merge'].includes(mode)) {
      throw new HttpError(400, 'mode must be replace or merge');
    }
    sendJson(res, 200, await wf.importData(payload, { mode, actor }));
    return;
  }

  if (seg.length === 3 && seg[1] === 'sync' && seg[2] === 'changes') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const changes = await wf.listSyncChanges();
    sendJson(res, 200, { changes, count: changes.length });
    return;
  }

  if (isRead) throw new HttpError(404, 'Not found');
  throw new HttpError(404, 'Not found');
}

// --- Auth-off local server --------------------------------------------------

async function resolveLocalWorkspace(req) {
  const rawHeader = req.headers['x-workforce-workspace'];
  const ref = typeof rawHeader === 'string' && rawHeader.trim() ? rawHeader.trim() : DEFAULT_WORKSPACE;
  const workspace = await store.resolveWorkspace(ref);
  if (!workspace) throw new HttpError(404, 'Workspace not found');
  return workspace;
}

async function handleLocal(req, res, url, seg, method) {
  if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'consent.js') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    sendConsentScript(res, method);
    return;
  }
  if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'workforce-menu.js' && method === 'GET') {
    sendProductsMenuScript(res);
    return;
  }
  const workspace = await resolveLocalWorkspace(req);
  const wf = store.forWorkspace(workspace.id);
  const ctx = { hosted: false, base: '', workspace, actor: 'local' };

  if (seg.length === 0) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const html = await renderOrgPage(wf, workspace, ctx, url);
    if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
    else sendHtml(res, 200, html);
    return;
  }
  if (seg.length === 1 && seg[0] === 'health') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, await handleHealth(wf, { hosted: false }));
    return;
  }
  if (seg.length === 2 && seg[0] === 'teams' && seg[1] === 'new' && method === 'GET') {
    sendHtml(res, 200, await renderTeamForm(wf, ctx));
    return;
  }
  if (seg.length === 2 && seg[0] === 'teams' && method === 'GET') {
    const html = await renderTeamPage(wf, workspace, seg[1], ctx, url);
    if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That team does not exist.', { link: '/', linkLabel: 'Org chart' })); return; }
    sendHtml(res, 200, html);
    return;
  }
  if (seg.length === 1 && seg[0] === 'teams' && method === 'POST') {
    checkSameOrigin(req);
    const form = await readFormBody(req);
    try {
      const team = await wf.createTeam(teamBodyFromForm(form), { actor: 'local' });
      sendRedirect(res, `/?flash=team_created#team-${encodeURIComponent(team.id)}`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        sendHtml(res, 400, await renderTeamForm(wf, ctx, { values: form, error: err.message }));
        return;
      }
      throw err;
    }
    return;
  }
  if (seg.length === 2 && seg[0] === 'employees' && seg[1] === 'new' && method === 'GET') {
    const values = { team_id: url.searchParams.get('team') || '' };
    sendHtml(res, 200, await renderEmployeeForm(wf, ctx, { values }));
    return;
  }
  if (seg.length === 3 && seg[0] === 'employees' && seg[2] === 'edit' && method === 'GET') {
    const html = await renderEmployeeEditForm(wf, ctx, seg[1]);
    if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That employee does not exist.', { link: '/', linkLabel: 'Org chart' })); return; }
    sendHtml(res, 200, html);
    return;
  }
  if (seg.length === 2 && seg[0] === 'employees' && method === 'GET') {
    const html = await renderEmployeePage(wf, workspace, seg[1], ctx, url);
    if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That employee does not exist.', { link: '/', linkLabel: 'Org chart' })); return; }
    sendHtml(res, 200, html);
    return;
  }
  if (seg.length === 2 && seg[0] === 'employees' && method === 'POST') {
    checkSameOrigin(req);
    const form = await readFormBody(req);
    try {
      if (!form.team_id || !String(form.team_id).trim()) {
        throw new HttpError(400, 'Team is required: every agent belongs to a team.', undefined, 'team_required');
      }
      const employee = await wf.updateEmployee(seg[1], employeeBodyFromForm(form), { actor: 'local' });
      sendRedirect(res, `/employees/${encodeURIComponent(employee.id)}?flash=employee_updated`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        const html = await renderEmployeeEditForm(wf, ctx, seg[1], { values: form, error: err.message });
        if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That employee does not exist.', { link: '/', linkLabel: 'Org chart' })); return; }
        sendHtml(res, 400, html);
        return;
      }
      throw err;
    }
    return;
  }
  if (seg.length === 2 && seg[0] === 'positions' && seg[1] === 'new' && method === 'GET') {
    const values = { team_id: url.searchParams.get('team') || '' };
    sendHtml(res, 200, await renderPositionForm(wf, ctx, { values }));
    return;
  }
  if (seg.length === 1 && seg[0] === 'positions' && method === 'POST') {
    checkSameOrigin(req);
    const form = await readFormBody(req);
    try {
      const position = await wf.createPosition(positionBodyFromForm(form), { actor: 'local' });
      sendRedirect(res, `/?flash=position_created#team-${encodeURIComponent(position.team_id)}`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        sendHtml(res, 400, await renderPositionForm(wf, ctx, { values: form, error: err.message }));
        return;
      }
      throw err;
    }
    return;
  }
  if (seg.length === 1 && seg[0] === 'employees' && method === 'POST') {
    checkSameOrigin(req);
    const form = await readFormBody(req);
    try {
      const employee = await wf.createEmployee(employeeBodyFromForm(form), { actor: 'local' });
      sendRedirect(res, `/employees/${encodeURIComponent(employee.id)}?flash=employee_created`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        sendHtml(res, 400, await renderEmployeeForm(wf, ctx, { values: form, error: err.message }));
        return;
      }
      throw err;
    }
    return;
  }
  if (seg[0] === 'api') {
    if (seg.length === 3 && seg[1] === 'sync' && ['org', 'report', 'status'].includes(seg[2])) {
      await handleBearerSync(req, res, url, seg, method);
      return;
    }
    await dispatchApi(req, res, url, seg, method, { wf, workspace, actor: 'local', hosted: false });
    return;
  }
  throw new HttpError(404, 'Not found');
}

// --- Hosted server ----------------------------------------------------------

async function resolveHostedApiContext(req, auth) {
  const assertedRaw = req.headers['x-workforce-workspace'];
  if (typeof assertedRaw === 'string' && assertedRaw.trim()) {
    const workspace = await store.resolveWorkspace(assertedRaw.trim());
    if (!workspace) throw new HttpError(404, 'Workspace not found');
    const member = await store.getMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found');
    return { workspace, member };
  }
  const memberships = await store.listUserWorkspaces(auth.user.id);
  if (memberships.length === 0) throw new HttpError(403, 'No workspace for this account');
  if (memberships.length > 1) {
    throw new HttpError(400, 'Multiple workspaces: send X-Workforce-Workspace with a workspace id or slug');
  }
  return { workspace: memberships[0].workspace, member: await store.getMembership(memberships[0].workspace.id, auth.user.id) };
}

async function createPersonalWorkspace(user, email, claims) {
  const base = workspaceSlugFromEmail(email, user.name || '');
  const reserved = PROTECTED_WORKSPACE_SLUGS.has(base);
  let slug = reserved ? `${base}-2` : base;
  for (let i = reserved ? 3 : 2; i < 100; i += 1) {
    try {
      const id = newId('ws');
      const name = user.name ? `${user.name}'s workspace` : `${base}'s workspace`;
      const res = await store.createWorkspace({
        id,
        name,
        slug,
        createdBy: email,
        ownerUserId: user.id,
        now: nowIso(),
      });
      const wf = store.forWorkspace(id);
      await wf.getOrg();
      await wf.updateOrg({ name }, { actor: 'system' });
      return res.workspace;
    } catch (err) {
      if (err instanceof HttpError && err.status === 409 && err.code === 'slug_taken') {
        slug = `${base}-${i}`;
        continue;
      }
      throw err;
    }
  }
  throw new HttpError(500, 'Could not allocate a workspace slug');
}

async function handleGoogleStart(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  await rateLimitLogin(req);
  if (Date.now() - lastOidcPruneMs >= 60_000) {
    lastOidcPruneMs = Date.now();
    try { await store.pruneOidcStates({ now: nowIso() }); } catch { /* best effort */ }
  }
  const provider = await getOidcProvider();
  const state = await newOidcState();
  const nonce = await newOidcNonce();
  const { codeVerifier, codeChallenge } = await newPkce();
  const redirectTo = safeLocalPath(url.searchParams.get('redirect_to') || url.searchParams.get('next') || '/', '/');
  const now = nowIso();
  const expiresAt = new Date(Date.now() + OIDC_STATE_TTL_MS).toISOString();
  const binding = randomToken(32);
  await store.createOidcState({
    stateHash: crypto.createHash('sha256').update(state).digest('hex'),
    nonce,
    codeVerifier,
    redirectTo,
    bindingHash: crypto.createHash('sha256').update(binding).digest('hex'),
    createdAt: now,
    expiresAt,
  });
  res.setHeader('Set-Cookie', oidcCookieHeader(binding));
  const redirectUri = `${PUBLIC_URL}/auth/google/callback`;
  const authUrl = await provider.buildAuthorizationUrl({ redirectUri, state, nonce, codeChallenge });
  sendRedirect(res, authUrl, 302);
}

async function handleGoogleCallback(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  await rateLimitLogin(req);
  res.setHeader('Set-Cookie', clearOidcCookieHeader());
  const error = url.searchParams.get('error');
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (error || !state || !code) {
    sendRedirect(res, '/login?error=google', 303);
    return;
  }
  const stateHash = crypto.createHash('sha256').update(state).digest('hex');
  const stateRow = await store.consumeOidcState(stateHash, { now: nowIso() });
  if (!stateRow) {
    setRequestErrorCode(res, 'signin_expired');
    sendHtml(res, 400, renderMessagePage('Sign-in expired', 'That sign-in link expired or was already used. Start again.', { link: '/login', linkLabel: 'Sign in' }));
    return;
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const binding = cookies[OIDC_COOKIE];
  if (!binding || !stateRow.binding_hash || !safeEqual(crypto.createHash('sha256').update(binding).digest('hex'), String(stateRow.binding_hash))) {
    setRequestErrorCode(res, 'signin_failed');
    sendHtml(res, 400, renderMessagePage('Sign-in failed', 'This sign-in link is not bound to this browser. Start again.', { link: '/login', linkLabel: 'Sign in' }));
    return;
  }
  const provider = await getOidcProvider();
  let claims;
  try {
    claims = await provider.exchangeCallback({
      callbackUrl: `${PUBLIC_URL}${url.pathname}${url.search}`,
      state,
      nonce: stateRow.nonce,
      codeVerifier: stateRow.code_verifier,
      redirectUri: `${PUBLIC_URL}/auth/google/callback`,
    });
  } catch (err) {
    console.error('[workforce auth] oidc callback failed:', err && err.message ? err.message : String(err));
    setRequestErrorCode(res, 'signin_failed');
    sendHtml(res, 400, renderMessagePage('Sign-in failed', 'Could not verify the Google sign-in response. Try again.', { link: '/login', linkLabel: 'Sign in' }));
    return;
  }
  const email = claims && claims.email ? String(claims.email).trim().toLowerCase() : '';
  if (!claims || !claims.sub || !email || claims.email_verified !== true) {
    sendHtml(res, 403, renderMessagePage('Sign-in failed', 'A verified Google email is required.', { link: '/login', linkLabel: 'Sign in' }));
    return;
  }
  if (ALLOWED_EMAILS && !ALLOWED_EMAILS.has(email)) {
    sendHtml(res, 403, renderMessagePage('Sign-in unavailable', 'This account is not allowed on this deployment.', { link: '/login', linkLabel: 'Sign in' }));
    return;
  }
  const now = nowIso();
  const user = await store.upsertUser({
    googleSub: String(claims.sub),
    email,
    name: claims.name ?? null,
    now,
  });
  const memberships = await store.listUserWorkspaces(user.id);
  let redirectTo = '/';
  if (memberships.length === 0) {
    // Open signup: any Google account gets a personal workspace with an org record.
    const workspace = await createPersonalWorkspace(user, email, claims);
    redirectTo = `/w/${encodeURIComponent(workspace.slug)}/`;
  } else if (memberships.length === 1) {
    redirectTo = `/w/${encodeURIComponent(memberships[0].workspace.slug)}/`;
  }
  const sessionId = await createSessionForUser(user.id);
  appendSetCookie(res, sessionCookieHeader(sessionId, SESSION_SECRET));
  sendRedirect(res, redirectTo, 303);
}

async function handleSso(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  const token = url.searchParams.get('token') || '';
  const verified = verifyWorkforceServiceToken(token, SERVICE_TOKEN_KEY);
  if (!verified.ok) {
    const status = verified.error === 'sso_not_configured' ? 503 : 401;
    if (acceptsHtml(req)) {
      sendHtml(res, status, renderMessagePage('SSO sign-in failed', `Could not accept the tenon.page token (${verified.error}).`, { link: '/login', linkLabel: 'Sign in with Google' }));
    } else {
      sendJson(res, status, { error: 'sso_failed', reason: verified.error });
    }
    return;
  }
  const claims = verified.claims;
  const now = nowIso();
  const user = await store.upsertUser({
    ssoSub: String(claims.sub),
    email: String(claims.email).trim().toLowerCase(),
    name: claims.name ?? null,
    now,
  });
  let workspace = await store.resolveWorkspace(claims.workspace_id);
  if (!workspace) {
    const slug = String(claims.workspace_slug);
    if (!WORKSPACE_SLUG_RE.test(slug)) {
      setRequestErrorCode(res, 'sso_failed');
      sendHtml(res, 400, renderMessagePage('SSO sign-in failed', 'The workspace slug in the token is invalid.', { link: '/login', linkLabel: 'Sign in' }));
      return;
    }
    if (PROTECTED_WORKSPACE_SLUGS.has(slug.toLowerCase())) {
      sendHtml(res, 409, renderMessagePage('SSO sign-in failed', 'That workspace slug is reserved.', { link: '/login', linkLabel: 'Sign in' }));
      return;
    }
    try {
      const created = await store.createWorkspace({
        id: claims.workspace_id,
        name: claims.workspace_name || claims.workspace_slug,
        slug,
        createdBy: 'tenon-sso',
        now,
      });
      workspace = created.workspace;
      const wf = store.forWorkspace(workspace.id);
      await wf.getOrg();
      await wf.updateOrg({ name: workspace.name }, { actor: 'system' });
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        sendHtml(res, 409, renderMessagePage('SSO sign-in failed', 'That workspace could not be created because its id or slug is taken.', { link: '/login', linkLabel: 'Sign in' }));
        return;
      }
      throw err;
    }
  }
  const role = validateMemberRole(claims.role);
  await store.addMember(workspace.id, user.id, role, now);
  const sessionId = await createSessionForUser(user.id);
  appendSetCookie(res, sessionCookieHeader(sessionId, SESSION_SECRET));
  const target = safeLocalPath(url.searchParams.get('redirect_to') || '', `/w/${encodeURIComponent(workspace.slug)}/`);
  sendRedirect(res, target.startsWith('/w/') ? target : `/w/${encodeURIComponent(workspace.slug)}/`, 303);
}

async function handleLogout(req, res) {
  if ((req.method || 'GET') !== 'POST') throw new HttpError(405, 'Method not allowed');
  checkSameOrigin(req);
  const auth = await loadSessionAuth(req);
  if (!auth) {
    res.setHeader('Set-Cookie', clearSessionCookieHeader());
    sendRedirect(res, '/login', 303);
    return;
  }
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  await store.revokeSession(auth.idHash, { now: nowIso() });
  res.setHeader('Set-Cookie', clearSessionCookieHeader());
  sendRedirect(res, '/login?flash=signed_out', 303);
}

async function handleHostedApi(req, res, url, seg, method) {
  const auth = await loadSessionAuth(req);
  if (!auth) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized');
  }
  const reqLimit = await apiRequestLimiter.hit(`user:${auth.user.id}`);
  if (!reqLimit.allowed) {
    res.setHeader('retry-after', String(reqLimit.retryAfter));
    throw new HttpError(429, 'Rate limit exceeded', { retry_after: reqLimit.retryAfter }, 'rate_limited');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const writeLimit = await apiWriteLimiter.hit(`user:${auth.user.id}`);
    if (!writeLimit.allowed) {
      res.setHeader('retry-after', String(writeLimit.retryAfter));
      throw new HttpError(429, 'Write rate limit exceeded', { retry_after: writeLimit.retryAfter }, 'rate_limited');
    }
    const supplied = req.headers['x-csrf-token'];
    if (!csrfMatches(auth.session.csrf_token, supplied)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
  }
  const { workspace, member } = await resolveHostedApiContext(req, auth);
  const wf = store.forWorkspace(workspace.id);
  const actor = auth.user.email || auth.user.id;
  // GET /api/session is special: it returns the CSRF token the client just proved it has
  // through the cookie. It is a read, so no token is required.
  if (seg.length === 2 && seg[1] === 'session') {
    sendJson(res, 200, {
      auth: 'session',
      user: { id: auth.user.id, email: auth.user.email, name: auth.user.name || null },
      workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
      role: member ? member.role : null,
      csrf_token: auth.session.csrf_token,
    });
    return;
  }
  await dispatchApi(req, res, url, seg, method, {
    wf,
    workspace,
    actor,
    member: member ? { ...member, csrf_token: auth.session.csrf_token } : null,
    hosted: true,
  });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    // Best-effort, fire-and-forget: a failed emit never fails the write.
    void emitWorkforceActivity(auth.user.id, workspace.id);
  }
}

async function handleHostedUi(req, res, url, seg, method, auth) {
  if (!auth) {
    if (method === 'POST') {
      sendHtml(res, 401, renderMessagePage('Session expired', 'Sign in again to continue.', { link: '/login', linkLabel: 'Sign in' }));
      return;
    }
    const next = safeLocalPath(url.pathname, '/');
    sendRedirect(res, `/login?redirect_to=${encodeURIComponent(next)}`, 303);
    return;
  }
  const slug = seg[1];
  const workspace = await store.resolveWorkspace(slug);
  if (!workspace) {
    sendHtml(res, 404, renderMessagePage('Not found', 'That workspace does not exist.', { link: '/', linkLabel: 'Your workspaces' }));
    return;
  }
  const member = await store.getMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, renderMessagePage('Not found', 'That page does not exist.', { link: '/', linkLabel: 'Your workspaces' }));
    return;
  }
  const base = `/w/${encodeURIComponent(workspace.slug)}`;
  const canWrite = MEMBER_WRITE_ROLE_SET.has(member.role);
  const ctx = {
    hosted: true,
    base,
    csrf: auth.session.csrf_token,
    user: auth.user,
    workspace,
    member,
    canWrite,
    canManageKeys: ['owner', 'admin'].includes(member.role),
    actor: auth.user.email || auth.user.id,
  };
  const wf = store.forWorkspace(workspace.id);
  res.activityWorkspaceId = workspace.id;

  if (seg.length === 2) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const html = await renderOrgPage(wf, workspace, ctx, url);
    if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
    else sendHtml(res, 200, html);
    return;
  }

  if (seg.length === 3 && seg[2] === 'export') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (member.role !== 'owner') {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners can export.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    const payload = await wf.exportData(workspace);
    const body = JSON.stringify(payload, null, 2);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-disposition': `attachment; filename="tenon-workforce-${workspace.slug}.json"`,
      'content-length': Buffer.byteLength(body),
    });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  if (seg.length === 3 && seg[2] === 'keys') {
    if (!ctx.canManageKeys) {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners or admins can manage keys.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      const html = await renderKeysPage(workspace, ctx, url);
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    if (method === 'POST') {
      // Keys M0: new workspace keys are minted in Spaces (/w/:slug/keys).
      // This page keeps the read-only legacy list and legacy revoke only.
      const target = `${SPACES_URL}/w/${encodeURIComponent(workspace.slug)}/keys`;
      res.setHeader('location', target);
      sendHtml(res, 409, renderMessagePage(
        'API keys moved to Spaces',
        'Create workspace keys in Spaces now.',
        { link: target, linkLabel: 'Open keys in Spaces' },
      ));
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (seg.length === 5 && seg[2] === 'keys' && seg[4] === 'revoke') {
    if (!ctx.canManageKeys) {
      sendHtml(res, 403, renderMessagePage('Forbidden', 'Only workspace owners or admins can manage keys.', { link: `${base}/`, linkLabel: 'Back' }));
      return;
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
    const before = (await store.listApiKeys(workspace.id)).find((k) => k.id === seg[3]);
    const row = await store.revokeApiKey(workspace.id, seg[3], { now: nowIso() });
    await writeAudit(workspace.id, {
      actor: ctx.actor,
      action: 'key.revoke',
      target: row.id,
      outcome: before && before.revoked_at ? 'already_revoked' : 'revoked',
      ...requestMeta(req, res),
    });
    sendRedirect(res, `${base}/keys`, 303);
    return;
  }

  if (seg.length === 4 && seg[2] === 'teams' && seg[3] === 'new' && method === 'GET') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    sendHtml(res, 200, await renderTeamForm(wf, ctx));
    return;
  }

  if (seg.length === 4 && seg[2] === 'teams' && method === 'GET') {
    const html = await renderTeamPage(wf, workspace, seg[3], ctx, url);
    if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That team does not exist.', { link: `${base}/`, linkLabel: 'Org chart' })); return; }
    sendHtml(res, 200, html);
    return;
  }

  if (seg.length === 3 && seg[2] === 'teams' && method === 'POST') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    try {
      const team = await wf.createTeam(teamBodyFromForm(form), { actor: ctx.actor });
      sendRedirect(res, `${base}/?flash=team_created#team-${encodeURIComponent(team.id)}`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        sendHtml(res, 400, await renderTeamForm(wf, ctx, { values: form, error: err.message }));
        return;
      }
      throw err;
    }
    return;
  }

  if (seg.length === 4 && seg[2] === 'employees' && seg[3] === 'new' && method === 'GET') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    const values = { team_id: url.searchParams.get('team') || '' };
    sendHtml(res, 200, await renderEmployeeForm(wf, ctx, { values }));
    return;
  }

  if (seg.length === 5 && seg[2] === 'employees' && seg[4] === 'edit' && method === 'GET') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    const html = await renderEmployeeEditForm(wf, ctx, seg[3]);
    if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That employee does not exist.', { link: `${base}/`, linkLabel: 'Org chart' })); return; }
    sendHtml(res, 200, html);
    return;
  }

  if (seg.length === 4 && seg[2] === 'employees' && method === 'GET') {
    const html = await renderEmployeePage(wf, workspace, seg[3], ctx, url);
    if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That employee does not exist.', { link: `${base}/`, linkLabel: 'Org chart' })); return; }
    sendHtml(res, 200, html);
    return;
  }

  if (seg.length === 4 && seg[2] === 'employees' && method === 'POST') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    try {
      const employee = await wf.updateEmployee(seg[3], employeeBodyFromForm(form), { actor: ctx.actor });
      sendRedirect(res, `${base}/employees/${encodeURIComponent(employee.id)}?flash=employee_updated`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        const html = await renderEmployeeEditForm(wf, ctx, seg[3], { values: form, error: err.message });
        if (!html) { sendHtml(res, 404, renderMessagePage('Not found', 'That employee does not exist.', { link: `${base}/`, linkLabel: 'Org chart' })); return; }
        sendHtml(res, 400, html);
        return;
      }
      throw err;
    }
    return;
  }

  if (seg.length === 4 && seg[2] === 'positions' && seg[3] === 'new' && method === 'GET') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    const values = { team_id: url.searchParams.get('team') || '' };
    sendHtml(res, 200, await renderPositionForm(wf, ctx, { values }));
    return;
  }

  if (seg.length === 3 && seg[2] === 'positions' && method === 'POST') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    try {
      const position = await wf.createPosition(positionBodyFromForm(form), { actor: ctx.actor });
      sendRedirect(res, `${base}/?flash=position_created#team-${encodeURIComponent(position.team_id)}`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        sendHtml(res, 400, await renderPositionForm(wf, ctx, { values: form, error: err.message }));
        return;
      }
      throw err;
    }
    return;
  }

  if (seg.length === 3 && seg[2] === 'employees' && method === 'POST') {
    if (!canWrite) { sendHtml(res, 403, renderMessagePage('Forbidden', 'Your role is read-only.', { link: `${base}/`, linkLabel: 'Back' })); return; }
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    try {
      const employee = await wf.createEmployee(employeeBodyFromForm(form), { actor: ctx.actor });
      sendRedirect(res, `${base}/employees/${encodeURIComponent(employee.id)}?flash=employee_created`);
    } catch (err) {
      if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        sendHtml(res, 400, await renderEmployeeForm(wf, ctx, { values: form, error: err.message }));
        return;
      }
      throw err;
    }
    return;
  }

  throw new HttpError(404, 'Not found');
}

// --- Spaces -> Workforce crew transfer (service token only) -----------------
//
// POST /api/org/transfer. The caller is Spaces, authenticated by a short-lived svc1
// HMAC token. The actor named in the token is still re-checked as owner/admin in BOTH
// workspaces from the shared members collection; a service token never grants a role.
async function handleOrgTransfer(req, res, url, method) {
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  const headerToken = parseBearerToken(req)
    || (typeof req.headers['x-workforce-service-token'] === 'string'
      ? req.headers['x-workforce-service-token'].trim()
      : null);
  const verified = verifySpacesToWorkforceToken(headerToken, SPACES_SERVICE_KEY);
  if (!verified.ok) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized service token', { reason: verified.error }, 'service_auth_failed');
  }
  const claims = verified.claims;
  requireJsonContentType(req);
  const body = await readBody(req);
  const fromWorkspaceId = typeof body.from_workspace_id === 'string' ? body.from_workspace_id.trim() : '';
  const toWorkspaceId = typeof body.to_workspace_id === 'string' ? body.to_workspace_id.trim() : '';
  const mode = typeof body.mode === 'string' ? body.mode.trim() : 'copy';
  if (!fromWorkspaceId || !toWorkspaceId) {
    throw new HttpError(400, 'from_workspace_id and to_workspace_id are required', undefined, 'invalid_request');
  }
  if (fromWorkspaceId === toWorkspaceId) {
    throw new HttpError(400, 'Source and target workspaces must differ', undefined, 'same_workspace');
  }
  if (mode !== 'copy' && mode !== 'move') {
    throw new HttpError(400, 'Only mode=copy or mode=move is supported', undefined, 'unsupported_mode');
  }
  if (claims.from_workspace_id !== fromWorkspaceId
    || claims.to_workspace_id !== toWorkspaceId
    || claims.mode !== mode) {
    throw new HttpError(400, 'Service token does not match the transfer request', undefined, 'token_mismatch');
  }

  const fromWs = await store.resolveWorkspace(fromWorkspaceId);
  let toWs = await store.resolveWorkspace(toWorkspaceId);
  // In split-store deployments the Spaces workspace may not have a Workforce
  // registry row yet. Spaces is the trusted service caller; create it from the
  // name/slug it supplies so the copy has a real target.
  if (!toWs && mode === 'copy'
    && typeof body.target_workspace_name === 'string' && body.target_workspace_name.trim()
    && typeof body.target_workspace_slug === 'string' && body.target_workspace_slug.trim()) {
    const created = await store.createWorkspace({
      id: toWorkspaceId,
      name: body.target_workspace_name.trim(),
      slug: body.target_workspace_slug.trim(),
      createdBy: 'spaces',
      ownerUserId: claims.actor_user_id,
      now: nowIso(),
    });
    toWs = created.workspace;
  }
  if (!fromWs || !toWs) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
  if (fromWs.archived_at || toWs.archived_at) {
    throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
  }

  const fromMember = await store.getMembership(fromWs.id, claims.actor_user_id);
  const toMember = await store.getMembership(toWs.id, claims.actor_user_id);
  const isAdmin = (m) => ['owner', 'admin'].includes(String(m.role || '').toLowerCase());
  // The designated public workspace (slug "public") is a read-only template:
  // any signed-in caller may copy its crew into a workspace they administer,
  // without being a member of the public workspace itself.
  const publicSource = mode === 'copy' && fromWs.slug === 'public';
  if (!toMember) throw new HttpError(404, 'Not found', undefined, 'not_found');
  if (!isAdmin(toMember)) {
    throw new HttpError(403, 'Caller must be owner or admin in the target workspace', undefined, 'forbidden');
  }
  if (!publicSource) {
    if (!fromMember) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdmin(fromMember)) {
      throw new HttpError(403, 'Caller must be owner or admin in both workspaces', undefined, 'forbidden');
    }
  }

  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
  const dryRun = body.dry_run === true;
  if (dryRun) {
    if (mode === 'move') {
      const preview = await store.previewCrewMove({
        fromWorkspaceId: fromWs.id,
        toWorkspaceId: toWs.id,
        actor: claims.actor_email,
        now: nowIso(),
      });
      sendJson(res, 200, {
        dry_run: true,
        mode: 'move',
        from_workspace_id: fromWs.id,
        to_workspace_id: toWs.id,
        name: preview.plan.org.name,
        counts: preview.plan.counts,
        stayed: preview.stayed,
        dangling_task_refs: preview.dangling_task_refs,
        blockers: preview.plan.blockers,
        target: { has_org: false },
        source: preview.plan.source,
      });
      return;
    }
    const target = await store.readOrgData(toWs.id);
    if (hasOrgData(target)) {
      throw new HttpError(409, 'Target workspace already has a Workforce org', undefined, 'target_has_org');
    }
    const source = await store.readOrgData(fromWs.id);
    if (!source.org) {
      throw new HttpError(404, 'Source workspace has no Workforce org', undefined, 'source_no_org');
    }
    const plan = planCrewCopy({
      source,
      fromWorkspaceId: fromWs.id,
      toWorkspaceId: toWs.id,
      name,
      actor: claims.actor_email,
      now: nowIso(),
    });
    sendJson(res, 200, {
      dry_run: true,
      mode: 'copy',
      from_workspace_id: fromWs.id,
      to_workspace_id: toWs.id,
      name: plan.org.name,
      counts: plan.counts,
      source: plan.source,
      target: { has_org: false },
    });
    return;
  }

  const headerKey = typeof req.headers['idempotency-key'] === 'string'
    ? req.headers['idempotency-key'].trim()
    : '';
  const bodyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new HttpError(400, 'Idempotency-Key header and body idempotency_key differ', undefined, 'idempotency_conflict');
  }
  const idempotencyKey = headerKey || bodyKey;
  if (!idempotencyKey) {
    throw new HttpError(400, 'Idempotency-Key header or idempotency_key is required', undefined, 'idempotency_key_required');
  }
  if (idempotencyKey.length > 200) {
    throw new HttpError(400, 'Idempotency key is too long', undefined, 'invalid_request');
  }
  const idempotencyKeyHash = sha256Hex(idempotencyKey);
  const digest = sha256Hex(JSON.stringify({
    from_workspace_id: fromWs.id,
    to_workspace_id: toWs.id,
    mode,
    name,
    actor_user_id: claims.actor_user_id,
  }));
  const meta = requestMeta(req, res);
  if (mode === 'move') {
    let result;
    try {
      result = await store.moveCrewAtomic({
        fromWorkspaceId: fromWs.id,
        toWorkspaceId: toWs.id,
        actor: claims.actor_email || claims.actor_user_id,
        actorUserId: claims.actor_user_id,
        actorEmail: claims.actor_email,
        idempotencyKeyHash,
        digest,
        ip: meta.ip,
        requestId: meta.requestId,
        now: nowIso(),
      });
    } catch (err) {
      // SEC-02: the transaction rolled back, so its success audit rows never landed.
      // Record a best-effort outcome=error row in both workspaces, then rethrow the
      // original error (an audit failure must never mask it).
      try {
        await store.recordCrewMoveFailure({
          fromWorkspaceId: fromWs.id,
          toWorkspaceId: toWs.id,
          actor: claims.actor_email || claims.actor_user_id,
          actorUserId: claims.actor_user_id,
          actorEmail: claims.actor_email,
          errorCode: (err && err.code) || (err instanceof HttpError ? `http_${err.status}` : 'move_failed'),
          errorStatus: err instanceof HttpError ? err.status : 500,
          blockers: err && err.details && Array.isArray(err.details.blockers)
            ? err.details.blockers
            : null,
          digest,
          ip: meta.ip,
          requestId: meta.requestId,
          now: nowIso(),
        });
      } catch (auditErr) {
        console.error(
          '[workforce] crew.move failure audit threw:',
          auditErr && auditErr.message ? auditErr.message : String(auditErr),
        );
      }
      throw err;
    }
    sendJson(res, result.replayed ? 200 : 201, result);
    return;
  }
  const result = await store.copyCrewAtomic({
    fromWorkspaceId: fromWs.id,
    toWorkspaceId: toWs.id,
    name,
    actor: claims.actor_email || claims.actor_user_id,
    actorUserId: claims.actor_user_id,
    actorEmail: claims.actor_email,
    idempotencyKeyHash,
    digest,
    ip: meta.ip,
    requestId: meta.requestId,
    // Cipher F4: the public source is a shared template; never write a
    // per-import audit row (visitor email/IP) into it. Target audit stays.
    skipSourceAudit: publicSource,
    now: nowIso(),
  });
  sendJson(res, result.replayed ? 200 : 201, result);
}

// --- Spaces -> Workforce export/purge (M0.6, service token only) ------------
//
// GET /api/org/export and POST /api/org/purge use the svc2 token (op=export|purge)
// signed by the same Spaces<->Workforce key. The actor is re-checked against the
// shared members collection: owner for purge, owner/admin for export.
async function authorizeWorkforceServiceOp(req, res, op) {
  const headerToken = parseBearerToken(req)
    || (typeof req.headers['x-workforce-service-token'] === 'string'
      ? req.headers['x-workforce-service-token'].trim()
      : null);
  const verified = verifySpacesToWorkforceOpToken(headerToken, SPACES_SERVICE_KEY);
  if (!verified.ok) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized service token', { reason: verified.error }, 'service_auth_failed');
  }
  const claims = verified.claims;
  if (claims.op !== op) {
    throw new HttpError(400, 'Service token does not match this operation', undefined, 'token_mismatch');
  }
  const ws = await store.resolveWorkspace(claims.workspace_id);
  if (!ws) {
    return { claims, ws: null, member: null };
  }
  if (op === 'public_export') {
    if (ws.slug !== 'public') throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (ws.archived_at) throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    return { claims, ws, member: null };
  }
  const member = await store.getMembership(ws.id, claims.actor_user_id);
  if (!member) {
    // SEC-07: fail closed whenever the workspace exists and the actor is not
    // an owner; already_gone is only for an absent registry.
    if (op === 'purge') {
      throw new HttpError(403, 'Only workspace owners can purge', undefined, 'forbidden');
    }
    throw new HttpError(404, 'Not found', undefined, 'not_found');
  }
  if (op === 'purge') {
    if (String(member.role || '').toLowerCase() !== 'owner') {
      throw new HttpError(403, 'Only workspace owners can purge', undefined, 'forbidden');
    }
  } else if (!['owner', 'admin'].includes(String(member.role || '').toLowerCase())) {
    throw new HttpError(403, 'Only workspace owners or admins can export', undefined, 'forbidden');
  }
  return { claims, ws, member };
}

async function handleOrgServiceExport(req, res, method) {
  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const { claims, ws } = await authorizeWorkforceServiceOp(req, res, 'export');
  if (!ws) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
  const wf = store.forWorkspace(ws.id);
  sendJson(res, 200, await wf.exportData(ws));
}

// Public workspace preview for Spaces /w/public. Allowlist-only envelope
// (buildPublicOrg), readable by any signed-in caller via the Spaces service.
async function handleOrgPublicExport(req, res, method) {
  if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const { ws } = await authorizeWorkforceServiceOp(req, res, 'public_export');
  if (!ws) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
  const wf = store.forWorkspace(ws.id);
  const data = await wf.exportData(ws);
  const envelope = redactRecord(buildPublicOrg({
    slug: 'public',
    org: data.org,
    teams: data.teams,
    positions: data.positions,
    employees: data.employees,
    edges: data.reporting_edges,
    now: nowIso(),
  }), null, { keepPlaceholderEmail: true });
  assertPublicCrewPayloadClean(envelope);
  sendJson(res, 200, envelope);
}

async function handleOrgServicePurge(req, res, method) {
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  const { claims, ws } = await authorizeWorkforceServiceOp(req, res, 'purge');
  requireJsonContentType(req);
  const body = await readBody(req);
  const headerKey = typeof req.headers['idempotency-key'] === 'string'
    ? req.headers['idempotency-key'].trim()
    : '';
  const bodyKey = typeof body.purge_id === 'string' ? body.purge_id.trim() : '';
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new HttpError(400, 'Idempotency-Key header and body purge_id differ', undefined, 'idempotency_conflict');
  }
  const purgeId = bodyKey || headerKey;
  if (!purgeId) {
    throw new HttpError(400, 'purge_id is required', undefined, 'purge_id_required');
  }
  if (purgeId.length > 200) {
    throw new HttpError(400, 'purge_id is too long', undefined, 'invalid_request');
  }
  const meta = requestMeta(req, res);
  const result = await store.purgeWorkspace(claims.workspace_id, {
    purgeId,
    actor: claims.actor_email || claims.actor_user_id,
    actorEmail: claims.actor_email,
    requestId: meta.requestId,
    now: nowIso(),
    dryRun: body.dry_run === true,
  });
  sendJson(res, 200, result);
}

async function handleHosted(req, res, url, seg, method) {
  if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'consent.js') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    sendConsentScript(res, method);
    return;
  }
  if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'workforce-menu.js' && method === 'GET') {
    sendProductsMenuScript(res);
    return;
  }
  if (seg.length === 1 && seg[0] === 'health') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, { ok: true, service: WORKFORCE_SERVICE, version: WORKFORCE_VERSION, store: store.kind });
    return;
  }
  if (seg.length === 1 && seg[0] === 'login') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    await rateLimitLogin(req);
    const redirectTo = safeLocalPath(url.searchParams.get('redirect_to') || url.searchParams.get('next') || '/', '/');
    const auth = await loadSessionAuth(req);
    if (auth) { sendRedirect(res, redirectTo, 303); return; }
    const html = renderAuthPage({
      title: 'Sign in',
      heading: 'Sign in to Tenon Workforce',
      sub: 'Use your Google account. The session cookie is host-only to crew.tenon.page.',
      redirectTo,
      entry: 'login',
      error: url.searchParams.get('error') === 'google',
    });
    if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
    else sendHtml(res, 200, html);
    return;
  }
  if (seg.length === 1 && seg[0] === 'signup') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    await rateLimitLogin(req);
    const redirectTo = safeLocalPath(url.searchParams.get('redirect_to') || url.searchParams.get('next') || '/', '/');
    const auth = await loadSessionAuth(req);
    if (auth) {
      const memberships = await store.listUserWorkspaces(auth.user.id);
      if (memberships.length === 1) sendRedirect(res, `/w/${encodeURIComponent(memberships[0].workspace.slug)}/`, 303);
      else sendRedirect(res, redirectTo, 303);
      return;
    }
    const html = renderAuthPage({
      title: 'Create a workspace',
      heading: 'Create your Workforce workspace',
      sub: 'Open signup: sign in with Google and your workspace is created with an org record.',
      redirectTo,
      entry: 'signup',
      error: url.searchParams.get('error') === 'google',
    });
    if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
    else sendHtml(res, 200, html);
    return;
  }
  if (seg.length === 3 && seg[0] === 'auth' && seg[1] === 'google' && seg[2] === 'start') {
    await handleGoogleStart(req, res, url);
    return;
  }
  if (seg.length === 3 && seg[0] === 'auth' && seg[1] === 'google' && seg[2] === 'callback') {
    await handleGoogleCallback(req, res, url);
    return;
  }
  if (seg.length === 2 && seg[0] === 'auth' && seg[1] === 'sso') {
    await handleSso(req, res, url);
    return;
  }
  if (seg.length === 1 && seg[0] === 'logout') {
    await handleLogout(req, res);
    return;
  }
  if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'sync' && ['org', 'report', 'status'].includes(seg[2])) {
    await handleBearerSync(req, res, url, seg, method);
    return;
  }
  if (seg.length >= 2 && seg[0] === 'api' && seg[1] === 'webhooks' && parseBearerToken(req)) {
    const auth = await authenticateKeyRequest(req);
    if (auth.error === 'rate_limited') {
      sendBearerAuthFailure(res, { status: 429, retryAfter: auth.retryAfter });
      return;
    }
    if (auth.error) {
      sendBearerAuthFailure(res, {
        status: auth.status || 401,
        code: auth.code || null,
        message: auth.message || 'Unauthorized',
      });
      return;
    }
    if (!keyHasScope(auth.key, 'workforce:sync')) {
      res.setHeader('www-authenticate', 'Bearer error="insufficient_scope", scope="workforce:sync"');
      sendJson(res, 403, { error: 'insufficient_scope' });
      return;
    }
    await dispatchApi(req, res, url, seg, method, {
      wf: store.forWorkspace(auth.workspace.id),
      workspace: auth.workspace,
      actor: `key:${auth.key.prefix}`,
      member: null,
      hosted: false,
    });
    return;
  }
  if (seg[0] === 'api') {
    await handleHostedApi(req, res, url, seg, method);
    return;
  }

  const auth = await loadSessionAuth(req);
  if (seg.length === 0) {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    if (!auth) {
      const html = renderAuthPage({
        title: 'Sign in',
        heading: 'Tenon Workforce',
        sub: 'The org layer for agent workers. Sign in with Google to open your workspace.',
        entry: 'login',
        error: url.searchParams.get('error') === 'google',
      });
      if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
      else sendHtml(res, 200, html);
      return;
    }
    const memberships = await store.listUserWorkspaces(auth.user.id);
    if (memberships.length === 0) {
      // A user whose membership disappeared can sign up again through /signup.
      sendRedirect(res, '/signup', 303);
      return;
    }
    if (memberships.length === 1) {
      sendRedirect(res, `/w/${encodeURIComponent(memberships[0].workspace.slug)}/`, 303);
      return;
    }
    const html = renderChooserPage(auth, memberships);
    if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); }
    else sendHtml(res, 200, html);
    return;
  }
  if (seg[0] === 'w' && seg.length >= 2) {
    await handleHostedUi(req, res, url, seg, method, auth);
    if (auth && method === 'POST' && res.statusCode < 400 && !res.activitySuppressed) {
      void emitWorkforceActivity(auth.user.id, res.activityWorkspaceId || null);
    }
    return;
  }
  throw new HttpError(404, 'Not found');
}

// --- Public assets ----------------------------------------------------------

function loadAsset(name) {
  try {
    return fs.readFileSync(new URL(`../assets/${name}`, import.meta.url));
  } catch {
    return null;
  }
}
const FAVICON_SVG = loadAsset('favicon.svg');
const FAVICON_ICO = loadAsset('favicon.ico');

// --- Server loop ------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);
  const requestId = newId('req');
  res.setHeader('x-request-id', requestId);
  startRequestLog(req, res, { requestId });
  try {
    const url = new URL(req.url, 'http://localhost');
    let seg;
    try {
      seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    } catch {
      throw new HttpError(400, 'Invalid URL encoding');
    }
    const method = req.method || 'GET';
    if (seg[0] === 'w' && seg[1]) setRequestWorkspace(res, seg[1]);

    if (seg.length === 1 && seg[0] === 'favicon.svg' && FAVICON_SVG) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400', 'content-length': FAVICON_SVG.length });
      res.end(method === 'HEAD' ? undefined : FAVICON_SVG);
      return;
    }
    if (seg.length === 1 && seg[0] === 'favicon.ico' && FAVICON_ICO) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      res.writeHead(200, { 'content-type': 'image/x-icon', 'cache-control': 'public, max-age=86400', 'content-length': FAVICON_ICO.length });
      res.end(method === 'HEAD' ? undefined : FAVICON_ICO);
      return;
    }

    if (seg[0] === '.well-known' && seg[1] === 'oauth-protected-resource'
      && (seg.length === 2 || (seg.length === 3 && seg[2] === 'mcp'))) {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      handleOAuthProtectedResourceMetadata(req, res);
      return;
    }
    if (seg.length === 2 && seg[0] === '.well-known' && seg[1] === 'oauth-authorization-server') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      handleOAuthServerMetadata(req, res);
      return;
    }
    if (seg.length === 1 && seg[0] === 'register') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleOAuthRegister(req, res);
      return;
    }
    if (seg.length === 1 && seg[0] === 'authorize') {
      if (method === 'GET' || method === 'HEAD') {
        await handleOAuthAuthorizeGet(req, res, url);
        return;
      }
      if (method === 'POST') {
        await handleOAuthAuthorizePost(req, res);
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }
    if (seg.length === 1 && seg[0] === 'callback') {
      await handleOAuthCallback(req, res, url);
      return;
    }
    if (seg.length === 1 && seg[0] === 'token') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleOAuthToken(req, res);
      return;
    }
    if (seg.length === 1 && seg[0] === 'revoke') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      await handleOAuthRevoke(req, res);
      return;
    }

    // Public Crew agent skill: no auth, available in every mode/surface.
    if (seg.length === 1 && seg[0] === 'skill.md') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      if (method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'x-content-type-options': 'nosniff',
        });
        res.end();
      } else {
        sendMarkdown(res, 200, SKILL_MD);
      }
      return;
    }

    if (seg.length >= 1 && seg[0] === 'public') {
      await handlePublic(req, res, url, seg, method);
      return;
    }

    if (seg.length === 1 && seg[0] === 'mcp') {
      await handleMcp(req, res, method);
      return;
    }

    if (SURFACE === 'api' && !(seg[0] === 'api' || seg[0] === 'mcp' || (seg.length === 1 && seg[0] === 'health'))) {
      throw new HttpError(404, 'Not found');
    }
    if (SURFACE === 'ui' && seg[0] === 'api') {
      throw new HttpError(404, 'Not found');
    }

    if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'org' && seg[2] === 'transfer') {
      await handleOrgTransfer(req, res, url, method);
      return;
    }
    if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'org' && seg[2] === 'export') {
      await handleOrgServiceExport(req, res, method);
      return;
    }
    if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'org' && seg[2] === 'public-export') {
      await handleOrgPublicExport(req, res, method);
      return;
    }
    if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'org' && seg[2] === 'purge') {
      await handleOrgServicePurge(req, res, method);
      return;
    }

    if (AUTH_ON) {
      await handleHosted(req, res, url, seg, method);
      return;
    }
    await handleLocal(req, res, url, seg, method);
  } catch (err) {
    if (err instanceof HttpError) {
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      if (err.headers && typeof err.headers === 'object') {
        for (const [key, value] of Object.entries(err.headers)) res.setHeader(key, value);
      }
      const payload = { error: err.message };
      if (err.details !== undefined) payload.details = err.details;
      if (err.code !== undefined) payload.code = err.code;
      if (acceptsHtml(req) && !String(req.url || '').startsWith('/api')) {
        sendHtml(res, err.status, renderMessagePage('Error', err.message, { link: '/', linkLabel: 'Home' }));
      } else {
        sendJson(res, err.status, payload);
      }
    } else {
      setRequestErrorCode(res, 'internal_error');
      console.error('[workforce-service] unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
});
// Keep idle keep-alive sockets open longer than a proxy idle timeout so a
// client reusing a pooled connection does not race a server-side close.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`[workforce-service] listening on http://${HOST}:${actualPort} (store: ${STORE_KIND}${store.kind === 'sqlite' ? `, db: ${DB_PATH}` : ''})`);
});

export { server, store };

function shutdown(signal) {
  console.log(`[workforce-service] ${signal} received, shutting down`);
  server.close(async () => {
    try { await store.close(); } catch { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
