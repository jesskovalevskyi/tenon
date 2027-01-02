#!/usr/bin/env node
// Tenon Spaces M0.1 — workspace registry skeleton (spaces.tenon.page).
//
// Env:
//   PORT (default 18820), HOST (default 0.0.0.0),
//   SPACES_STORE=sqlite|firestore (default sqlite), SPACES_DB (default /data/spaces.sqlite),
//   SPACES_FIRESTORE_PROJECT, SPACES_FIRESTORE_DATABASE (must be (default)),
//   SPACES_AUTH=tenon-sso|google (default tenon-sso),
//   SPACES_PUBLIC_URL, SPACES_TENON_URL (default https://tenon.page),
//   SPACES_TASKS_URL (default https://tasks.tenon.page),
//   SPACES_WORKFORCE_URL (default https://crew.tenon.page),
//   SPACES_WORKFORCE_SERVICE_KEY (svc1 key shared with Workforce WORKFORCE_SPACES_SERVICE_KEY),
//   SPACES_SESSION_COOKIE (default __Host-spaces_session),
//   SPACES_SESSION_SECRET (required),
//   SPACES_SSO_KEY (Spaces-only HMAC key shared with tenon.page; never WORKFORCE_SERVICE_TOKEN_KEY),
//   SPACES_GOOGLE_CLIENT_ID, SPACES_GOOGLE_CLIENT_SECRET, SPACES_OIDC_ISSUER,
//   SPACES_ALLOWED_EMAILS (optional).
//
// Single writer: Spaces alone writes workspaces, slugs, members, invites and
// users.workspace_ids. M0.1 implements create/rename and the audit rows.

import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  randomToken,
  hashSessionId,
  buildSessionCookieValue,
  verifySessionCookieValue,
  parseCookieHeader,
  generateCsrfToken,
  generateApiKey,
  csrfMatches,
  safeEqual,
  clientIp,
  parseBearerToken,
} from '../lib/auth.mjs';
import { createOidcProvider, newPkce, newOidcState, newOidcNonce } from '../lib/oidc.mjs';
import { HttpError, nowIso, newId } from '../lib/core.mjs';
import { createActivityEmitter } from '../lib/activity-ingest.mjs';
import {
  startRequestLog,
  setRequestErrorCode,
  setRequestWorkspace,
  defaultErrorCode,
} from '../lib/request-log.mjs';
import {
  SPACES_SERVICE,
  SPACES_VERSION,
  PROTECTED_WORKSPACE_SLUGS,
  assertWorkspaceRenameAllowed,
  assertWorkspaceSlugAvailable,
  canGrantRole,
  buildServiceCards,
  isAdminRole,
  isArchivedWorkspace,
  isPurgingWorkspace,
  isProtectedWorkspace,
  isOwnerRole,
  normalizeDeleteNow,
  normalizePurgeConfirm,
  inviteOut,
  memberOut,
  normalizeArchiveConfirm,
  normalizeInviteCreate,
  normalizeMemberRoleUpdate,
  normalizeMembershipRole,
  normalizeWorkspaceCreate,
  normalizeWorkspaceKeyLabel,
  normalizeWorkspaceKeyScopes,
  normalizeWorkspaceRename,
  publicWorkspaceOut,
  workspaceKeyOut,
  workspaceOut,
  workspaceListItemOut,
} from '../lib/spaces-core.mjs';
import {
  verifySpacesServiceToken,
  verifyTenonToSpacesServiceToken,
  safeSpacesReturnPath,
  signSpacesToTenonToken,
} from '../lib/spaces-sso.mjs';
import {
  signSpacesToWorkforceToken,
  signSpacesToWorkforceOpToken,
} from '../lib/workforce-sso.mjs';
import {
  FLASH_MESSAGES,
  SPACES_UI_SCRIPT_SHA256,
  renderWorkspacesPage,
  renderWorkspaceOverviewPage,
  renderServicesPage,
  renderCreateWorkspacePage,
  renderSettingsPage,
  renderMembersPage,
  renderKeysPage,
  renderWorkspaceKeysPage,
  renderKeyConfirmPage,
  renderCrewCopyPage,
  renderCrewCopyResult,
  renderCrewMovePage,
  renderCrewMoveResult,
  renderPublicCrewPage,
  suggestSlug,
  renderMessagePage,
} from '../spaces/ui.mjs';
import { createSqliteSpacesStore } from '../lib/spaces-store-sqlite.mjs';
import { createFirestoreSpacesStore } from '../lib/spaces-store-firestore.mjs';
import {
  buildAnalytics,
  injectAnalytics,
  analyticsCspAdditions,
  CONSENT_JS,
} from '../lib/analytics.mjs';
import {
  createInviteEmailer,
  deliverInviteEmail,
  isInviteEmailEnabled,
  verifyResendWebhookSignature,
} from '../lib/invite-email.mjs';

const PORT = Number(process.env.PORT || 18820);
const HOST = process.env.HOST || '0.0.0.0';
const STORE_KIND = String(process.env.SPACES_STORE || 'sqlite').toLowerCase();
if (!['sqlite', 'firestore'].includes(STORE_KIND)) {
  throw new Error(`SPACES_STORE must be sqlite or firestore (got ${STORE_KIND})`);
}
const AUTH_MODE = String(process.env.SPACES_AUTH || 'tenon-sso').toLowerCase();
if (!['tenon-sso', 'google'].includes(AUTH_MODE)) {
  throw new Error(`SPACES_AUTH must be tenon-sso or google (got ${AUTH_MODE})`);
}
const DB_PATH = process.env.SPACES_DB || '/data/spaces.sqlite';
const PUBLIC_URL = (process.env.SPACES_PUBLIC_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const TENON_URL = (process.env.SPACES_TENON_URL || 'https://tenon.page').replace(/\/+$/, '');
const TASKS_URL = (process.env.SPACES_TASKS_URL || 'https://tasks.tenon.page').replace(/\/+$/, '');
const WORKFORCE_URL = (process.env.SPACES_WORKFORCE_URL || 'https://crew.tenon.page').replace(/\/+$/, '');
const CONTEXT4_URL = (process.env.SPACES_CONTEXT4_URL || 'https://context4.tenon.page').replace(/\/+$/, '');
const WORKFORCE_SERVICE_KEY = process.env.SPACES_WORKFORCE_SERVICE_KEY || null;
const SESSION_COOKIE = process.env.SPACES_SESSION_COOKIE || '__Host-spaces_session';
const OIDC_COOKIE = '__Host-spaces_oidc';
const SESSION_SECRET = process.env.SPACES_SESSION_SECRET || null;
const SSO_KEY = process.env.SPACES_SSO_KEY || null;
const GOOGLE_CLIENT_ID = process.env.SPACES_GOOGLE_CLIENT_ID || null;
const GOOGLE_CLIENT_SECRET = process.env.SPACES_GOOGLE_CLIENT_SECRET || null;
const OIDC_ISSUER = process.env.SPACES_OIDC_ISSUER || 'https://accounts.google.com';
const ALLOWED_EMAILS = process.env.SPACES_ALLOWED_EMAILS
  ? new Set(String(process.env.SPACES_ALLOWED_EMAILS).split(',').map((e) => e.trim().toLowerCase()).filter(Boolean))
  : null;
const TRUST_PROXY = STORE_KIND === 'firestore';
const ANALYTICS = buildAnalytics(process.env, { privacyUrl: 'https://tenon.page/privacy' });
const INVITE_EMAIL_ENABLED = isInviteEmailEnabled();
const inviteEmailer = createInviteEmailer();
// Active-user activity events (slice 2): best-effort opaque writes posted to
// Tenon's ingest endpoint. Reuses the shared metrics service token when a
// Spaces-specific token is not set.
const ACTIVITY_INGEST_URL = process.env.SPACES_ACTIVITY_INGEST_URL
  || `${TENON_URL}/api/service/activity-events`;
const ACTIVITY_SERVICE_TOKEN = process.env.SPACES_ACTIVITY_SERVICE_TOKEN
  || process.env.TENON_METRICS_SERVICE_TOKEN
  || '';
const emitSpacesActivity = createActivityEmitter({
  url: ACTIVITY_INGEST_URL,
  token: ACTIVITY_SERVICE_TOKEN,
  product: 'spaces',
  action: 'spaces_write',
});

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TOUCH_MS = 60 * 60 * 1000;
const OIDC_STATE_TTL_MS = 10 * 60 * 1000;

if (!SESSION_SECRET) throw new Error('SPACES_SESSION_SECRET is required');
if (AUTH_MODE === 'google') {
  const missing = [];
  if (!GOOGLE_CLIENT_ID) missing.push('SPACES_GOOGLE_CLIENT_ID');
  if (!GOOGLE_CLIENT_SECRET) missing.push('SPACES_GOOGLE_CLIENT_SECRET');
  if (!process.env.SPACES_PUBLIC_URL) missing.push('SPACES_PUBLIC_URL');
  if (missing.length) throw new Error(`SPACES_AUTH=google requires ${missing.join(', ')}`);
}
if (AUTH_MODE === 'tenon-sso' && !SSO_KEY && String(process.env.NODE_ENV || '').toLowerCase() === 'production') {
  throw new Error('SPACES_AUTH=tenon-sso requires SPACES_SSO_KEY in production');
}

const store = STORE_KIND === 'firestore'
  ? createFirestoreSpacesStore({
      projectId: process.env.SPACES_FIRESTORE_PROJECT || null,
      databaseId: process.env.SPACES_FIRESTORE_DATABASE || '(default)',
    })
  : createSqliteSpacesStore({ dbPath: DB_PATH });
await store.init();

// Shared fixed-window limits: counters live in the Spaces store (SQLite on-prem,
// Firestore hosted), so two Cloud Run instances share one budget.
const LOGIN_LIMIT_MAX = Number(process.env.SPACES_LOGIN_LIMIT || 20);
const API_LIMIT_MAX = Number(process.env.SPACES_API_LIMIT || 600);
const API_WRITE_LIMIT_MAX = Number(process.env.SPACES_WRITE_LIMIT || 60);
const EXPORT_LIMIT_MAX = Number(process.env.SPACES_EXPORT_LIMIT || 10);

// --- Small HTTP helpers -----------------------------------------------------

const CSP_ADD = analyticsCspAdditions(ANALYTICS);
// PC-LIVE-01: the one-click import form POSTs here and redirects to the Tasks
// origin. Chrome enforces form-action across redirects, so allow that origin.
const TASKS_ORIGIN = (() => {
  try { return new URL(TASKS_URL).origin; } catch { return null; }
})();
const FORM_ACTION = ["'self'", TASKS_ORIGIN].filter(Boolean).join(' ');
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  `img-src 'self' data:${CSP_ADD.img}`,
  `script-src ${ANALYTICS.enabled ? "'self' " : ''}'sha256-${SPACES_UI_SCRIPT_SHA256}'${CSP_ADD.script}`,
  `connect-src 'self'${CSP_ADD.connect}`,
  ...(CSP_ADD.frame ? [`frame-src${CSP_ADD.frame}`] : []),
  `form-action ${FORM_ACTION}`,
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

function applySecurityHeaders(res) {
  res.setHeader('strict-transport-security', 'max-age=31536000');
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

function acceptsHtml(req) {
  return String(req.headers.accept || '').includes('text/html');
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

function readRawBodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        reject(new HttpError(413, 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', (err) => { if (!done) reject(err); });
  });
}

async function readJsonBody(req) {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'JSON body must be an object');
  }
  return parsed;
}

async function readFormBody(req) {
  const raw = await readRawBody(req);
  const params = new URLSearchParams(raw);
  const out = {};
  for (const [key, value] of params) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = value;
    else if (Array.isArray(out[key])) out[key].push(value);
    else out[key] = [out[key], value];
  }
  return out;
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
    if (!originHost || !host || originHost !== host) {
      throw new HttpError(403, 'Cross-origin request rejected');
    }
  }
}

function requireJsonContentType(req) {
  const raw = req.headers['content-type'];
  const type = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
  if (type !== 'application/json') throw new HttpError(415, 'content-type must be application/json');
}

function requestMeta(req, res) {
  return {
    ip: clientIp(req, { trustProxy: TRUST_PROXY }),
    requestId: String(res.getHeader('x-request-id') || '') || null,
  };
}

// --- Cookies / sessions -----------------------------------------------------

function appendSetCookie(res, value) {
  const existing = res.getHeader('set-cookie');
  if (!existing) res.setHeader('set-cookie', [value]);
  else if (Array.isArray(existing)) res.setHeader('set-cookie', [...existing, value]);
  else res.setHeader('set-cookie', [existing, value]);
}

function sessionCookieHeader(id, { secure = true } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${buildSessionCookieValue(id, SESSION_SECRET)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookieHeader({ secure = true } = {}) {
  const parts = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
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

async function rateLimitLogin(req) {
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const r = await store.hitRateLimit({
    key: `login:ip:${ip}`,
    windowMs: 60_000,
    max: LOGIN_LIMIT_MAX,
    now: nowIso(),
  });
  if (!r.allowed) {
    const err = new HttpError(429, 'Too many sign-in attempts', { retry_after: r.retryAfter }, 'rate_limited');
    err.headers = { 'retry-after': String(r.retryAfter) };
    throw err;
  }
}

// SEC-04 (F2): HTML form mutations must consume the same shared per-user write
// budget as POST/PATCH/DELETE /api, so two Cloud Run instances share one cap.
async function rateLimitWrite(auth, res) {
  const r = await store.hitRateLimit({
    key: `api-write:user:${auth.user.id}`,
    windowMs: 60_000,
    max: API_WRITE_LIMIT_MAX,
    now: nowIso(),
  });
  if (!r.allowed) {
    res.setHeader('retry-after', String(r.retryAfter));
    throw new HttpError(429, 'Write rate limit exceeded', { retry_after: r.retryAfter }, 'rate_limited');
  }
}

async function getOidcProvider() {
  return createOidcProvider({
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    publicUrl: PUBLIC_URL,
    issuer: OIDC_ISSUER,
  });
}

function pageCtx(auth) {
  return {
    user: { email: auth.user.email, name: auth.user.name || null },
    csrf: auth.session.csrf_token,
    urls: { tenon: TENON_URL, workforce: WORKFORCE_URL },
  };
}

// Cipher F8: legacy manager/viewer docs read as member (never admin); unknown or
// missing roles grant no access. Never rewrite the shared member docs in M0.
async function loadMembership(workspaceId, userId) {
  const member = await store.getMembership(workspaceId, userId);
  if (!member) return null;
  const role = normalizeMembershipRole(member.role);
  if (!role) return null;
  return { ...member, role };
}

async function listMembershipsForUser(userId, options = {}) {
  const memberships = await store.listUserWorkspaces(userId, options);
  const out = [];
  for (const m of memberships) {
    const role = normalizeMembershipRole(m.role);
    if (!role) continue;
    out.push({ ...m, role });
  }
  return out;
}

// Claim every pending invite whose exact normalized email matches the verified
// Google email. Claim runs per invite in its own transaction (lock check, replay,
// revoke and expiry inside it). One bad/raced invite must not block the others.
async function claimPendingInvitesForEmail({
  userId, email, now: at = nowIso(), ip = null, requestId = null,
}) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return [];
  const pending = await store.listPendingInvitesByEmail(normalized, { now: at });
  const claimed = [];
  for (const inv of pending) {
    try {
      const result = await store.claimInvite(inv.workspace_id, inv.id, {
        userId, email: normalized, now: at, ip, requestId,
      });
      claimed.push({
        workspace_id: inv.workspace_id,
        invite_id: inv.id,
        role: result.role,
        member_created: result.member_created,
      });
    } catch (err) {
      if (err instanceof HttpError && [403, 404, 409].includes(err.status)) continue;
      throw err;
    }
  }
  return claimed;
}

// Cipher F3: a workspace identifier in the body must never override the path.
function rejectWorkspaceMismatch(body, workspace) {
  for (const field of ['workspace_id', 'workspaceId']) {
    if (body[field] !== undefined && String(body[field]).trim() !== workspace.id) {
      throw new HttpError(400, `${field} does not match the path workspace`, undefined, 'workspace_mismatch');
    }
  }
  if (body.workspace_slug !== undefined && String(body.workspace_slug).trim() !== workspace.slug) {
    throw new HttpError(400, 'workspace_slug does not match the path workspace', undefined, 'workspace_mismatch');
  }
}

function flashFrom(url) {
  const value = url.searchParams.get('flash');
  if (value && Object.prototype.hasOwnProperty.call(FLASH_MESSAGES, value)) return value;
  return '';
}

function isTruthyQuery(value) {
  return ['1', 'true', 'yes'].includes(String(value || '').trim().toLowerCase());
}

function messagePage({ title, message, link = '/', linkLabel = 'Your workspaces', ctx = {} }) {
  return renderMessagePage({ ctx, title, message, link, linkLabel });
}

async function loadServiceCardsForWorkspace(workspace) {
  const usage = await store.getServiceUsage(workspace.id);
  return buildServiceCards({
    workspace,
    usage,
    urls: { tenon: TENON_URL, workforce: WORKFORCE_URL, context4: CONTEXT4_URL },
  });
}

async function countWorkspaceMembers(workspaceId) {
  const rows = await store.listMembers(workspaceId);
  return rows.filter((row) => normalizeMembershipRole(row.role)).length;
}

// --- Auth handlers ----------------------------------------------------------

async function handleLogin(req, res, url) {
  if ((req.method || 'GET') !== 'GET' && (req.method || 'GET') !== 'HEAD') {
    throw new HttpError(405, 'Method not allowed');
  }
  await rateLimitLogin(req);
  const auth = await loadSessionAuth(req);
  const returnTo = safeSpacesReturnPath(
    url.searchParams.get('redirect_to') || url.searchParams.get('next'),
    '/',
  );
  if (auth) {
    sendRedirect(res, returnTo, 303);
    return;
  }
  if (AUTH_MODE === 'google') {
    const target = `/auth/google/start${returnTo !== '/' ? `?redirect_to=${encodeURIComponent(returnTo)}` : ''}`;
    sendRedirect(res, target, 303);
    return;
  }
  // tenon.page is the identity provider: /auth/spaces mints a short-lived sp1
  // token for the current Tenon session and bounces to /auth/sso here.
  const target = `${TENON_URL}/auth/spaces${returnTo !== '/' ? `?redirect_to=${encodeURIComponent(returnTo)}` : ''}`;
  sendRedirect(res, target, 303);
}

// SEC-05: /auth/sso changes session state, so it accepts POST only, from a form
// posted by tenon.page. Requiring the Origin header to equal TENON_URL's origin
// (with no-store/no-referrer) blocks login-CSRF links and cross-site forms.
function checkSsoOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') {
    throw new HttpError(403, 'Cross-origin request rejected', undefined, 'cross_origin');
  }
  let originOrigin = null;
  let allowed = null;
  try { originOrigin = new URL(origin).origin; } catch { originOrigin = null; }
  try { allowed = new URL(TENON_URL).origin; } catch { allowed = null; }
  if (!originOrigin || !allowed || originOrigin !== allowed) {
    throw new HttpError(403, 'Cross-origin request rejected', undefined, 'cross_origin');
  }
}

async function handleSso(req, res, url) {
  if ((req.method || 'GET') !== 'POST') throw new HttpError(405, 'Method not allowed');
  // The token travels in the POST body; never cache this response, never leak it
  // through Referer, and never log the body (Cipher F1, SEC-05).
  res.setHeader('cache-control', 'no-store');
  res.setHeader('pragma', 'no-cache');
  res.setHeader('referrer-policy', 'no-referrer');
  checkSsoOrigin(req);
  await rateLimitLogin(req);
  const form = await readFormBody(req);
  const token = typeof form.token === 'string' ? form.token : '';
  const redirectToInput = typeof form.redirect_to === 'string' ? form.redirect_to : null;
  const verified = verifySpacesServiceToken(token, SSO_KEY);
  if (!verified.ok) {
    const status = verified.error === 'sso_not_configured' ? 503 : 401;
    if (acceptsHtml(req)) {
      sendHtml(res, status, messagePage({
        title: 'SSO sign-in failed',
        message: `Could not accept the tenon.page token (${verified.error}).`,
        link: '/login',
        linkLabel: 'Sign in',
      }));
    } else {
      sendJson(res, status, { error: 'sso_failed', reason: verified.error });
    }
    return;
  }
  const claims = verified.claims;
  const jtiExpiresAt = new Date((claims.exp + 60) * 1000).toISOString();
  const jtiFresh = await store.consumeSsoJti(claims.jti, { expiresAt: jtiExpiresAt, now: nowIso() });
  if (!jtiFresh) {
    const status = 401;
    if (acceptsHtml(req)) {
      sendHtml(res, status, messagePage({
        title: 'SSO sign-in failed',
        message: 'That sign-in link was already used. Start again from tenon.page.',
        link: '/login',
        linkLabel: 'Sign in',
      }));
    } else {
      sendJson(res, status, { error: 'sso_failed', reason: 'token_replayed' });
    }
    return;
  }
  const now = nowIso();
  let user;
  try {
    user = await store.upsertUser({
      googleSub: claims.sub,
      email: claims.email,
      name: claims.name ?? null,
      now,
    });
  } catch (err) {
    if (err instanceof HttpError && err.status === 409) {
      if (acceptsHtml(req)) {
        sendHtml(res, 409, messagePage({
          title: 'SSO sign-in failed',
          message: err.message,
          link: '/login',
          linkLabel: 'Sign in',
        }));
      } else {
        sendJson(res, 409, { error: err.message, code: err.code });
      }
      return;
    }
    throw err;
  }
  try {
    await claimPendingInvitesForEmail({ userId: user.id, email: user.email });
  } catch (err) {
    console.error('[spaces auth] invite claim failed:', err && err.message ? err.message : String(err));
  }
  const sessionId = await createSessionForUser(user.id);
  if (isTruthyQuery(form.reauth)) {
    // PC-LIVE-03: tenon.page SSO handoff carried a reauth marker. Record it on
    // the new session so the purge re-auth guard accepts this sign-in.
    await store.markSessionReauth(hashSessionId(sessionId), { now });
  }
  appendSetCookie(res, sessionCookieHeader(sessionId));
  const target = safeSpacesReturnPath(redirectToInput, '/');
  sendRedirect(res, target, 303);
}

async function handleReauth(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  await rateLimitLogin(req);
  const redirectTo = safeSpacesReturnPath(
    url.searchParams.get('redirect_to') || url.searchParams.get('next'),
    '/',
  );
  const auth = await loadSessionAuth(req);
  if (!auth) {
    const backParams = new URLSearchParams();
    if (redirectTo !== '/') backParams.set('redirect_to', redirectTo);
    const backQs = backParams.toString();
    const back = `/auth/reauth${backQs ? `?${backQs}` : ''}`;
    sendRedirect(res, `/login?redirect_to=${encodeURIComponent(back)}`, 303);
    return;
  }
  if (AUTH_MODE === 'tenon-sso') {
    // Google OIDC is optional in tenon-sso mode. When it is not configured
    // (production Spaces), use the tenon.page SSO handoff instead of 500ing.
    let googleAvailable = false;
    try {
      await getOidcProvider();
      googleAvailable = true;
    } catch {
      googleAvailable = false;
    }
    if (!googleAvailable) {
      const params = new URLSearchParams();
      if (redirectTo !== '/') params.set('redirect_to', redirectTo);
      params.set('reauth', '1');
      sendRedirect(res, `${TENON_URL}/auth/spaces?${params.toString()}`, 303);
      return;
    }
  }
  await handleGoogleStart(req, res, url);
}

async function handleGoogleStart(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  await rateLimitLogin(req);
  const reauth = url.pathname.endsWith('/auth/reauth')
    || isTruthyQuery(url.searchParams.get('reauth'));
  let auth = null;
  if (reauth) {
    auth = await loadSessionAuth(req);
    if (!auth) {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
  }
  try { await store.pruneOidcStates({ now: nowIso() }); } catch { /* best effort */ }
  const provider = await getOidcProvider();
  const state = await newOidcState();
  const nonce = await newOidcNonce();
  const { codeVerifier, codeChallenge } = await newPkce();
  const redirectTo = safeSpacesReturnPath(
    url.searchParams.get('redirect_to') || url.searchParams.get('next'),
    reauth ? '/' : '/',
  );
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
    reauth,
    sessionHash: auth ? auth.idHash : null,
  });
  res.setHeader('Set-Cookie', oidcCookieHeader(binding));
  const redirectUri = `${PUBLIC_URL}/auth/google/callback`;
  const authUrl = await provider.buildAuthorizationUrl({
    redirectUri, state, nonce, codeChallenge, maxAge: reauth ? '0' : null,
  });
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
    sendHtml(res, 400, messagePage({
      title: 'Sign-in expired',
      message: 'That sign-in link expired or was already used. Start again.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  const binding = cookies[OIDC_COOKIE];
  if (!binding || !stateRow.binding_hash
    || !safeEqual(crypto.createHash('sha256').update(binding).digest('hex'), String(stateRow.binding_hash))) {
    setRequestErrorCode(res, 'signin_failed');
    sendHtml(res, 400, messagePage({
      title: 'Sign-in failed',
      message: 'This sign-in link is not bound to this browser. Start again.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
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
    console.error('[spaces auth] oidc callback failed:', err && err.message ? err.message : String(err));
    setRequestErrorCode(res, 'signin_failed');
    sendHtml(res, 400, messagePage({
      title: 'Sign-in failed',
      message: 'Could not verify the Google sign-in response. Try again.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  const email = claims && claims.email ? String(claims.email).trim().toLowerCase() : '';
  if (!claims || !claims.sub || !email || claims.email_verified !== true) {
    sendHtml(res, 403, messagePage({
      title: 'Sign-in failed',
      message: 'A verified Google email is required.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  if (ALLOWED_EMAILS && !ALLOWED_EMAILS.has(email)) {
    sendHtml(res, 403, messagePage({
      title: 'Sign-in unavailable',
      message: 'This account is not allowed on this deployment.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  const now = nowIso();
  const user = await store.upsertUser({
    googleSub: String(claims.sub),
    email,
    name: claims.name ?? null,
    now,
  });
  if (stateRow.reauth) {
    const cookies = parseCookieHeader(req.headers.cookie);
    const raw = cookies[SESSION_COOKIE];
    const sessionId = raw ? verifySessionCookieValue(raw, SESSION_SECRET) : null;
    const idHash = sessionId ? hashSessionId(sessionId) : null;
    if (!idHash || !stateRow.session_hash || !safeEqual(idHash, String(stateRow.session_hash))) {
      sendHtml(res, 403, messagePage({
        title: 'Re-authentication failed',
        message: 'This re-authentication is not bound to your current session. Sign in again.',
        link: '/login',
        linkLabel: 'Sign in',
      }));
      return;
    }
    const session = await store.getSession(idHash);
    if (!session || session.revoked_at || session.user_id !== user.id) {
      sendHtml(res, 403, messagePage({
        title: 'Re-authentication failed',
        message: 'This re-authentication is not bound to your account. Sign in again.',
        link: '/login',
        linkLabel: 'Sign in',
      }));
      return;
    }
    await store.markSessionReauth(idHash, { now });
    sendRedirect(res, safeSpacesReturnPath(stateRow.redirect_to, '/'), 303);
    return;
  }
  try {
    await claimPendingInvitesForEmail({ userId: user.id, email: user.email, now });
  } catch (err) {
    console.error('[spaces auth] invite claim failed:', err && err.message ? err.message : String(err));
  }
  const sessionId = await createSessionForUser(user.id);
  appendSetCookie(res, sessionCookieHeader(sessionId));
  const target = safeSpacesReturnPath(stateRow.redirect_to, '/');
  sendRedirect(res, target, 303);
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
  sendRedirect(res, '/login', 303);
}

// Resend bounce/failure webhook. Verified with the Svix signature over the raw
// body; unverified requests are rejected (503 when the secret is unset).
async function handleResendWebhook(req, res, method) {
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret || !String(secret).trim()) {
    throw new HttpError(503, 'Webhook secret not configured', undefined, 'webhook_unconfigured');
  }
  const raw = await readRawBodyWithLimit(req, 256 * 1024);
  const verdict = verifyResendWebhookSignature({
    secret,
    id: req.headers['svix-id'],
    timestamp: req.headers['svix-timestamp'],
    signature: req.headers['svix-signature'],
    rawBody: raw,
  });
  if (!verdict.ok) {
    const status = verdict.reason === 'timestamp_out_of_range' ? 400 : 401;
    throw new HttpError(status, 'Invalid webhook signature', { reason: verdict.reason }, 'invalid_signature');
  }
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
  const type = event && typeof event.type === 'string' ? event.type : '';
  const data = event && event.data && typeof event.data === 'object' ? event.data : {};
  if (type === 'email.bounced' || type === 'email.failed') {
    const providerId = typeof data.email_id === 'string'
      ? data.email_id
      : (typeof data.id === 'string' ? data.id : null);
    const tags = Array.isArray(data.tags) ? data.tags : [];
    const tagValue = (name) => {
      const hit = tags.find((t) => t && t.name === name && typeof t.value === 'string');
      return hit ? hit.value : null;
    };
    const workspaceId = tagValue('workspace_id') || (typeof data.workspace_id === 'string' ? data.workspace_id : null);
    const inviteId = tagValue('invite_id') || (typeof data.invite_id === 'string' ? data.invite_id : null);
    console.warn(`[invite-email] bounce/failed: event=${type} provider_id=${providerId || 'unknown'}`);
    if (workspaceId) {
      try {
        const workspace = await store.resolveWorkspace(workspaceId);
        if (workspace) {
          await store.appendAuditEvent({
            id: newId('aud'),
            workspaceId: workspace.id,
            actor: null,
            action: type === 'email.bounced' ? 'invite.email_bounced' : 'invite.email_failed',
            target: inviteId,
            outcome: 'error',
            metadata: {
              provider: 'resend',
              provider_id: providerId,
              event: type,
              invite_id: inviteId,
            },
            now: nowIso(),
          });
        }
      } catch (err) {
        console.warn(`[invite-email] bounce audit failed: ${(err && err.message) || err}`);
      }
    }
  }
  sendJson(res, 200, { received: true });
}

// Service-to-service invite claim used by tenon.page's login callback. The caller
// proves a verified Google identity with a short-lived single-use sp1 token; the
// email is taken from the token only, never from the body (Cipher F6).
async function handleInviteClaims(req, res) {
  if ((req.method || 'GET') !== 'POST') throw new HttpError(405, 'Method not allowed');
  const ip = clientIp(req, { trustProxy: TRUST_PROXY });
  const limit = await store.hitRateLimit({
    key: `claim:ip:${ip}`,
    windowMs: 60_000,
    max: 60,
    now: nowIso(),
  });
  if (!limit.allowed) {
    res.setHeader('retry-after', String(limit.retryAfter));
    throw new HttpError(429, 'Too many invite claim attempts', { retry_after: limit.retryAfter }, 'rate_limited');
  }
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const verified = verifySpacesServiceToken(token, SSO_KEY);
  if (!verified.ok) {
    const status = verified.error === 'sso_not_configured' ? 503 : 401;
    sendJson(res, status, { error: 'service_auth_failed', reason: verified.error });
    return;
  }
  const claims = verified.claims;
  const now = nowIso();
  const jtiExpiresAt = new Date((claims.exp + 60) * 1000).toISOString();
  const fresh = await store.consumeSsoJti(claims.jti, { expiresAt: jtiExpiresAt, now });
  if (!fresh) {
    sendJson(res, 401, { error: 'token_replayed' });
    return;
  }
  const meta = requestMeta(req, res);
  const user = await store.upsertUser({
    googleSub: claims.sub,
    email: claims.email,
    name: claims.name ?? null,
    now,
  });
  const claimed = await claimPendingInvitesForEmail({
    userId: user.id,
    email: user.email,
    now,
    ip,
    requestId: meta.requestId,
  });
  sendJson(res, 200, { user_id: user.id, email: user.email, claimed });
}

// --- API handlers -----------------------------------------------------------

// Spaces calls Workforce with a short-lived svc1 service token that names the acting
// user (id + email) and binds the exact from/to workspace pair. Workforce re-checks the
// actor's owner/admin role in both workspaces from the shared members collection.
async function callWorkforceTransfer({
  actorUserId,
  actorEmail,
  fromWorkspaceId,
  toWorkspaceId,
  payload,
  mode = 'copy',
  idempotencyKey = null,
  requestId = null,
}) {
  if (!WORKFORCE_SERVICE_KEY) {
    throw new HttpError(503, 'Workforce service is not configured', undefined, 'workforce_unavailable');
  }
  const token = signSpacesToWorkforceToken({
    actor_user_id: actorUserId,
    actor_email: actorEmail,
    from_workspace_id: fromWorkspaceId,
    to_workspace_id: toWorkspaceId,
    mode,
  }, WORKFORCE_SERVICE_KEY);
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  if (requestId) headers['x-request-id'] = requestId;
  let response;
  try {
    response = await fetch(`${WORKFORCE_URL}/api/org/transfer`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(502, 'Workforce service is unavailable', undefined, 'workforce_unavailable');
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 600 ? response.status : 502;
    throw new HttpError(
      status,
      (data && data.error) || `Workforce transfer failed (${response.status})`,
      data && data.details,
      data && data.code,
    );
  }
  if (!data || typeof data !== 'object') {
    throw new HttpError(502, 'Workforce service returned an invalid response', undefined, 'workforce_unavailable');
  }
  return data;
}

// --- M0.6: service calls for export/purge ----------------------------------

async function callTenonService({
  op, workspaceId, actorUserId, actorEmail, purgeId = null, method = 'GET', body = null, requestId = null, subpath = '',
}) {
  if (!SSO_KEY) {
    throw new HttpError(503, 'Tenon service is not configured', undefined, 'tenon_unavailable');
  }
  const claims = {
    op,
    actor_user_id: actorUserId,
    actor_email: actorEmail,
    workspace_id: workspaceId,
  };
  if (purgeId) claims.purge_id = purgeId;
  const token = signSpacesToTenonToken(claims, SSO_KEY);
  const headers = { authorization: `Bearer ${token}` };
  if (body !== null) headers['content-type'] = 'application/json';
  if (requestId) headers['x-request-id'] = requestId;
  let response;
  try {
    const extra = subpath ? `/${String(subpath).replace(/^\/+/, '')}` : '';
    response = await fetch(`${TENON_URL}/api/service/workspaces/${encodeURIComponent(workspaceId)}/${op}${extra}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new HttpError(502, 'Tenon service is unavailable', undefined, 'tenon_unavailable');
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 600 ? response.status : 502;
    throw new HttpError(
      status,
      (data && data.error) || `Tenon service failed (${response.status})`,
      data && data.details,
      data && data.code,
    );
  }
  if (!data || typeof data !== 'object') {
    throw new HttpError(502, 'Tenon service returned an invalid response', undefined, 'tenon_unavailable');
  }
  return data;
}

async function callWorkforceService({
  op, workspaceId, actorUserId, actorEmail, purgeId = null, method = 'GET', body = null, requestId = null,
}) {
  if (!WORKFORCE_SERVICE_KEY) {
    throw new HttpError(503, 'Workforce service is not configured', undefined, 'workforce_unavailable');
  }
  const claims = {
    op,
    actor_user_id: actorUserId,
    actor_email: actorEmail,
    workspace_id: workspaceId,
  };
  if (purgeId) claims.purge_id = purgeId;
  const token = signSpacesToWorkforceOpToken(claims, WORKFORCE_SERVICE_KEY);
  const headers = { authorization: `Bearer ${token}` };
  if (body !== null) headers['content-type'] = 'application/json';
  if (requestId) headers['x-request-id'] = requestId;
  if (purgeId) headers['idempotency-key'] = purgeId;
  let response;
  try {
    response = await fetch(`${WORKFORCE_URL}/api/org/${op}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new HttpError(502, 'Workforce service is unavailable', undefined, 'workforce_unavailable');
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 600 ? response.status : 502;
    throw new HttpError(
      status,
      (data && data.error) || `Workforce service failed (${response.status})`,
      data && data.details,
      data && data.code,
    );
  }
  if (!data || typeof data !== 'object') {
    throw new HttpError(502, 'Workforce service returned an invalid response', undefined, 'workforce_unavailable');
  }
  return data;
}

// Public workspace preview: Workforce allows this op only for the workspace
// whose slug is "public" and returns the allowlist-only public envelope.
async function callWorkforcePublicExport({
  workspaceId, actorUserId, actorEmail, requestId = null,
}) {
  if (!WORKFORCE_SERVICE_KEY) {
    throw new HttpError(503, 'Workforce service is not configured', undefined, 'workforce_unavailable');
  }
  const claims = {
    op: 'public_export',
    actor_user_id: actorUserId,
    actor_email: actorEmail,
    workspace_id: workspaceId,
  };
  const token = signSpacesToWorkforceOpToken(claims, WORKFORCE_SERVICE_KEY);
  const headers = { authorization: `Bearer ${token}` };
  if (requestId) headers['x-request-id'] = requestId;
  let response;
  try {
    response = await fetch(`${WORKFORCE_URL}/api/org/public-export`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(502, 'Workforce service is unavailable', undefined, 'workforce_unavailable');
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 600 ? response.status : 502;
    throw new HttpError(
      status,
      (data && data.error) || `Workforce public export failed (${response.status})`,
      data && data.details,
      data && data.code,
    );
  }
  if (!data || typeof data !== 'object') {
    throw new HttpError(502, 'Workforce service returned an invalid response', undefined, 'workforce_unavailable');
  }
  return data;
}

function taskCountsFromExport(tasks = {}) {
  return {
    goals: Array.isArray(tasks.goals) ? tasks.goals.length : 0,
    tasks: Array.isArray(tasks.tasks) ? tasks.tasks.length : 0,
    action_items: Array.isArray(tasks.action_items) ? tasks.action_items.length : 0,
    task_events: Array.isArray(tasks.task_events) ? tasks.task_events.length : 0,
    goal_events: Array.isArray(tasks.goal_events) ? tasks.goal_events.length : 0,
    heartbeats: Array.isArray(tasks.heartbeats) ? tasks.heartbeats.length : 0,
  };
}

function workforceCountsFromExport(wf = {}) {
  return {
    employees: Array.isArray(wf.employees) ? wf.employees.length : 0,
    teams: Array.isArray(wf.teams) ? wf.teams.length : 0,
    positions: Array.isArray(wf.positions) ? wf.positions.length : 0,
    reporting_edges: Array.isArray(wf.reporting_edges) ? wf.reporting_edges.length : 0,
    contracts: Array.isArray(wf.contracts) ? wf.contracts.length : 0,
    employee_events: Array.isArray(wf.employee_events) ? wf.employee_events.length : 0,
    sync_changes: Array.isArray(wf.sync_changes) ? wf.sync_changes.length : 0,
  };
}

function context4PointersFromExports(tasks = {}, wf = {}) {
  const pointers = [];
  for (const goal of Array.isArray(tasks.goals) ? tasks.goals : []) {
    if (typeof goal.context_ref === 'string' && goal.context_ref.trim()) {
      pointers.push({ source: 'goal', id: goal.id, context_ref: goal.context_ref });
    }
  }
  for (const employee of Array.isArray(wf.employees) ? wf.employees : []) {
    if (typeof employee.context_ref === 'string' && employee.context_ref.trim()) {
      pointers.push({ source: 'employee', id: employee.id, context_ref: employee.context_ref });
    }
  }
  return pointers;
}

async function handleWorkspaceExport(req, res, url, seg, auth, meta) {
  const workspace = await store.resolveWorkspace(seg[2]);
  if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
  if (!isAdminRole(member.role)) {
    throw new HttpError(403, 'Only workspace owners or admins can export', undefined, 'forbidden');
  }
  const limit = await store.hitRateLimit({
    key: `export:user:${auth.user.id}`,
    windowMs: 60_000,
    max: EXPORT_LIMIT_MAX,
    now: nowIso(),
  });
  if (!limit.allowed) {
    res.setHeader('retry-after', String(limit.retryAfter));
    throw new HttpError(429, 'Too many exports', { retry_after: limit.retryAfter }, 'rate_limited');
  }

  const actorUserId = auth.user.id;
  const actor = auth.user.email || auth.user.id;
  const [tasks, workforce] = await Promise.all([
    callTenonService({
      op: 'export', workspaceId: workspace.id, actorUserId, actorEmail: actor, method: 'GET',
      requestId: meta.requestId,
    }),
    callWorkforceService({
      op: 'export', workspaceId: workspace.id, actorUserId, actorEmail: actor, method: 'GET',
      requestId: meta.requestId,
    }),
  ]);

  const services = await loadServiceCardsForWorkspace(workspace);
  const pointers = context4PointersFromExports(tasks, workforce);
  const counts = {
    tasks: taskCountsFromExport(tasks),
    workforce: workforceCountsFromExport(workforce),
    context4_pointers: pointers.length,
  };
  const exportId = newId('exp');
  const exportedAt = nowIso();
  const baseBundle = {
    version: SPACES_VERSION,
    workspace: workspaceOut(workspace, member.role),
    tasks,
    workforce,
    service_manifest: { generated_at: exportedAt, services },
    context4: { exported: false, pointers },
    counts,
  };
  const contentHash = crypto.createHash('sha256').update(JSON.stringify(baseBundle)).digest('hex');
  const bundle = {
    export_id: exportId,
    exported_at: exportedAt,
    ...baseBundle,
    content_hash: contentHash,
  };

  await store.createExportRecord(workspace.id, {
    id: exportId,
    actorUserId,
    actor,
    contentHash,
    counts,
    now: exportedAt,
  });
  await store.appendAuditEvent({
    id: newId('aud'),
    workspaceId: workspace.id,
    actor,
    action: 'workspace.export',
    target: workspace.id,
    ip: meta.ip,
    requestId: meta.requestId,
    metadata: { export_id: exportId, content_hash: contentHash, counts },
    now: exportedAt,
  });

  const body = JSON.stringify(bundle);
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-content-type-options': 'nosniff',
    'content-disposition': `attachment; filename="spaces-export-${workspace.slug}.json"`,
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function handleWorkspacePurge(req, res, url, seg, auth, meta) {
  const workspace = await store.resolveWorkspace(seg[2]);
  if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
  if (!isOwnerRole(member.role)) {
    throw new HttpError(403, 'Only workspace owners can purge a workspace', undefined, 'forbidden');
  }
  if (isProtectedWorkspace(workspace)) {
    throw new HttpError(409, 'This workspace is protected from purge', undefined, 'protected_workspace');
  }

  let body = {};
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('application/json')) {
    body = await readJsonBody(req);
  }
  rejectWorkspaceMismatch(body, workspace);

  const confirmRaw = url.searchParams.get('confirm') ?? body.confirm_slug ?? body.confirm;
  normalizePurgeConfirm({ confirm_slug: confirmRaw }, workspace);

  const headerKey = typeof req.headers['idempotency-key'] === 'string'
    ? req.headers['idempotency-key'].trim()
    : '';
  const bodyKey = typeof body.purge_id === 'string' ? body.purge_id.trim() : '';
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new HttpError(400, 'Idempotency-Key header and body purge_id differ', undefined, 'idempotency_conflict');
  }
  const requestedPurgeId = bodyKey || headerKey || null;

  const now = nowIso();
  const actorUserId = auth.user.id;
  const actor = auth.user.email || auth.user.id;
  const retrying = isPurgingWorkspace(workspace);

  let purgeId = workspace.purge_id || null;
  let tombstone = await store.getWorkspaceTombstone(workspace.id);
  let counts = retrying && tombstone && tombstone.counts ? tombstone.counts : null;

  if (retrying) {
    if (requestedPurgeId && purgeId && requestedPurgeId !== purgeId) {
      throw new HttpError(409, 'A different purge is already in progress', {
        purge_id: purgeId,
      }, 'purge_in_progress');
    }
    purgeId = purgeId || newId('purge');
    // SEC-09: a different owner resuming another owner's purge must re-authenticate.
    const startedBy = tombstone && tombstone.actor_user_id ? tombstone.actor_user_id : null;
    if (!startedBy || startedBy !== actorUserId) {
      const reauthAt = auth.session.reauth_at ? Date.parse(auth.session.reauth_at) : 0;
      if (!reauthAt || (Date.now() - reauthAt) > 5 * 60 * 1000) {
        throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
      }
      const consumed = await store.consumeSessionReauth(auth.idHash, { now });
      if (!consumed || consumed.id_hash !== auth.idHash) {
        throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
      }
    }
  } else {
    // Re-auth (F4): fresh Google login (max_age=0) within 5 minutes, server-recorded
    // on this session, not already consumed by a purge.
    const reauthAt = auth.session.reauth_at ? Date.parse(auth.session.reauth_at) : 0;
    const reauthUsed = Boolean(auth.session.reauth_used_at);
    if (!reauthAt || reauthUsed || (Date.now() - reauthAt) > 5 * 60 * 1000) {
      throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
    }
    // Server-side export record (F9): a checkbox is not evidence.
    const exportRecord = await store.getLatestExportRecord(workspace.id, {
      actorUserId, now,
    });
    if (!exportRecord) {
      throw new HttpError(409, 'Export this workspace within the last 24 hours before purging', undefined, 'export_required');
    }
    const deleteNow = normalizeDeleteNow(body.delete_now ?? url.searchParams.get('delete_now'));
    if (!workspace.archived_at && !deleteNow) {
      throw new HttpError(
        409,
        'Archive the workspace first, or pass delete_now=true to purge it now',
        undefined,
        'workspace_not_archived',
      );
    }
    // SEC-01: a fresh purge never trusts a client purge_id; generate it server-side.
    purgeId = newId('purge');
    counts = exportRecord.counts || counts;
    // SEC-03: consume re-auth atomically in the same transaction that marks the
    // workspace purging, so concurrent purges cannot reuse one re-auth.
    const begun = await store.beginPurge(workspace.id, {
      purgeId, actor, now, sessionIdHash: auth.idHash,
    });
    if (!begun) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (begun.already_purging) {
      throw new HttpError(409, 'A different purge is already in progress', {
        purge_id: begun.workspace.purge_id || null,
      }, 'purge_in_progress');
    }
    if (!begun.session || begun.session.id_hash !== auth.idHash) {
      throw new HttpError(403, 'Re-authenticate with Google before purging', undefined, 'reauth_required');
    }
  }

  const snapshotCounts = counts || {
    tasks: { goals: 0, tasks: 0, action_items: 0, task_events: 0, goal_events: 0, heartbeats: 0 },
    workforce: { employees: 0, teams: 0, positions: 0, reporting_edges: 0, contracts: 0, employee_events: 0, sync_changes: 0 },
    context4_pointers: 0,
  };
  const baseTombstone = {
    action: 'workspace.delete',
    purge_id: purgeId,
    actor,
    actor_user_id: actorUserId,
    workspace_slug: workspace.slug,
    workspace_name: workspace.name,
    counts: snapshotCounts,
    started_at: (retrying && tombstone && tombstone.started_at) || now,
    updated_at: now,
  };
  if (!retrying) {
    await store.writeWorkspaceTombstone(workspace.id, {
      ...baseTombstone,
      status: 'purging',
      steps: {},
    });
  }

  const steps = (retrying && tombstone && tombstone.steps) ? { ...tombstone.steps } : {};
  let workforceResult;
  let tenonResult;
  try {
    workforceResult = await callWorkforceService({
      op: 'purge',
      workspaceId: workspace.id,
      actorUserId,
      actorEmail: actor,
      purgeId,
      method: 'POST',
      body: { purge_id: purgeId },
      requestId: meta.requestId,
    });
    steps.workforce = {
      ok: true,
      already_gone: Boolean(workforceResult.already_gone),
      remaining: workforceResult.remaining ?? 0,
    };
    tenonResult = await callTenonService({
      op: 'purge',
      workspaceId: workspace.id,
      actorUserId,
      actorEmail: actor,
      purgeId,
      method: 'POST',
      body: { purge_id: purgeId },
      requestId: meta.requestId,
    });
    steps.tenon = {
      ok: true,
      already_gone: Boolean(tenonResult.already_gone),
      remaining: tenonResult.remaining ?? 0,
    };
  } catch (err) {
    const failedStep = steps.workforce && steps.workforce.ok ? 'tenon' : 'workforce';
    await store.writeWorkspaceTombstone(workspace.id, {
      ...baseTombstone,
      status: 'failed',
      failed_step: failedStep,
      error: { code: err && err.code ? err.code : 'purge_failed', message: err && err.message ? err.message : 'Purge failed' },
      steps,
      updated_at: nowIso(),
    });
    throw new HttpError(
      err instanceof HttpError ? err.status : 502,
      err instanceof HttpError ? err.message : 'Workspace purge failed',
      { purge_id: purgeId, workspace_id: workspace.id, failed_step: failedStep, retryable: true, tombstone_status: 'failed' },
      'purge_incomplete',
    );
  }

  // SEC-02: the registry is deleted only after every service reports empty.
  const workforceRemaining = Number(workforceResult.remaining ?? 0);
  const tenonRemaining = Number(tenonResult.remaining ?? 0);
  if (workforceRemaining > 0 || tenonRemaining > 0) {
    const remaining = { workforce: workforceRemaining, tenon: tenonRemaining };
    await store.writeWorkspaceTombstone(workspace.id, {
      ...baseTombstone,
      status: 'incomplete',
      steps,
      remaining,
      updated_at: nowIso(),
    });
    throw new HttpError(
      409,
      'Purge incomplete: data remains in services',
      { purge_id: purgeId, workspace_id: workspace.id, retryable: true, remaining, tombstone_status: 'incomplete' },
      'purge_incomplete',
    );
  }

  const registry = await store.completePurge(workspace.id, { now: nowIso() });
  const deletedTasks = tenonResult.deleted || {};
  const deletedWorkforce = workforceResult.deleted || {};
  const finalCounts = {
    tasks: {
      goals: deletedTasks.goals ?? 0,
      tasks: deletedTasks.tasks ?? 0,
      action_items: deletedTasks.action_items ?? 0,
      task_events: deletedTasks.task_events ?? 0,
      goal_events: deletedTasks.goal_events ?? 0,
      heartbeats: deletedTasks.heartbeats ?? 0,
      attachments: deletedTasks.attachments ?? 0,
      api_keys: deletedTasks.api_keys ?? 0,
    },
    workforce: {
      employees: deletedWorkforce.employees ?? 0,
      teams: deletedWorkforce.teams ?? 0,
      positions: deletedWorkforce.positions ?? 0,
      reporting_edges: deletedWorkforce.reporting_edges ?? 0,
      contracts: deletedWorkforce.contracts ?? 0,
      employee_events: deletedWorkforce.employee_events ?? 0,
      sync_changes: deletedWorkforce.sync_changes ?? 0,
      usage: deletedWorkforce.usage ?? 0,
      sync_reports: deletedWorkforce.sync_reports ?? 0,
      api_keys: deletedWorkforce.api_keys ?? 0,
      org: deletedWorkforce.org ?? 0,
      public_orgs: deletedWorkforce.public_orgs ?? 0,
      oauth_tokens: deletedWorkforce.oauth_tokens ?? 0,
    },
    shared_agents_unlisted: workforceResult.shared_agents_unlisted ?? 0,
    members: registry.deleted.members ?? 0,
    invites: registry.deleted.invites ?? 0,
    invite_locks: registry.deleted.invite_locks ?? 0,
    slugs: registry.deleted.slugs ?? 0,
    users_updated: registry.deleted.users_updated ?? 0,
    audit_rows: registry.deleted.audit_rows ?? 0,
    exports: registry.deleted.exports ?? 0,
    workspace_keys: registry.deleted.workspace_keys ?? 0,
  };
  const purgedAt = nowIso();
  steps.registry = { ok: true };
  await store.writeWorkspaceTombstone(workspace.id, {
    ...baseTombstone,
    status: 'deleted',
    counts: finalCounts,
    steps,
    deleted_at: purgedAt,
    updated_at: purgedAt,
  });
  sendJson(res, 200, {
    ok: true,
    purged: true,
    workspace_id: workspace.id,
    workspace_slug: workspace.slug,
    purge_id: purgeId,
    purged_at: purgedAt,
    counts: finalCounts,
    steps,
    audit: { workspace_id: workspace.id, status: 'deleted' },
  });
}

// --- Keys M0: shared key mutations (JSON API and the /w/:slug/keys page) ----
// Plaintext is returned to the caller only; the store keeps sha256. Audit rows
// carry metadata (prefix, label, scopes) and never the plaintext or hash.
async function createWorkspaceKeyFor({ workspace, actor, meta, label, scopes }) {
  const generated = generateApiKey();
  const now = nowIso();
  const created = await store.createWorkspaceKey({
    id: newId('key'),
    workspaceId: workspace.id,
    keyHash: generated.keyHash,
    prefix: generated.prefix,
    label,
    scopes,
    createdBy: actor,
    now,
  });
  await store.appendAuditEvent({
    id: newId('aud'),
    workspaceId: workspace.id,
    actor,
    action: 'key.create',
    target: created.id,
    ip: meta.ip,
    requestId: meta.requestId,
    metadata: { prefix: created.prefix, label, scopes },
    now,
  });
  return { key: generated.key, workspaceKey: created };
}

async function revokeWorkspaceKeyFor({ workspace, actor, meta, keyId }) {
  const now = nowIso();
  const result = await store.revokeWorkspaceKey(workspace.id, keyId, { now });
  await store.appendAuditEvent({
    id: newId('aud'),
    workspaceId: workspace.id,
    actor,
    action: 'key.revoke',
    target: result.key.id,
    outcome: result.already_revoked ? 'already_revoked' : 'ok',
    ip: meta.ip,
    requestId: meta.requestId,
    metadata: {
      prefix: result.key.prefix,
      label: result.key.label,
      scopes: result.key.scopes,
    },
    now,
  });
  return result;
}

async function rotateWorkspaceKeyFor({ workspace, actor, meta, keyId }) {
  const existing = await store.getWorkspaceKey(workspace.id, keyId);
  if (!existing) throw new HttpError(404, 'API key not found', undefined, 'not_found');
  const generated = generateApiKey();
  const now = nowIso();
  const result = await store.rotateWorkspaceKey(workspace.id, keyId, {
    id: newId('key'),
    keyHash: generated.keyHash,
    prefix: generated.prefix,
    createdBy: actor,
    now,
  });
  await store.appendAuditEvent({
    id: newId('aud'),
    workspaceId: workspace.id,
    actor,
    action: 'key.rotate',
    target: result.old_key.id,
    ip: meta.ip,
    requestId: meta.requestId,
    metadata: {
      prefix: result.new_key.prefix,
      label: result.new_key.label,
      scopes: result.new_key.scopes,
    },
    now,
  });
  return { key: generated.key, result };
}

async function handleApi(req, res, url, seg, method) {
  const auth = await loadSessionAuth(req);
  if (!auth) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized', undefined, 'unauthorized');
  }
  await handleApiAuthed(req, res, url, seg, method, auth);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)
      && res.statusCode < 400
      && !res.activitySuppressed) {
    let workspaceId = res.activityWorkspaceId || null;
    if (!workspaceId && seg[1] === 'workspaces' && typeof seg[2] === 'string'
        && seg[2].startsWith('ws_')) {
      workspaceId = seg[2];
    }
    // Best-effort, fire-and-forget: a failed emit never fails the write.
    void emitSpacesActivity(auth.user.id, workspaceId);
  }
}

async function handleApiAuthed(req, res, url, seg, method, auth) {
  const reqLimit = await store.hitRateLimit({
    key: `api:user:${auth.user.id}`,
    windowMs: 60_000,
    max: API_LIMIT_MAX,
    now: nowIso(),
  });
  if (!reqLimit.allowed) {
    res.setHeader('retry-after', String(reqLimit.retryAfter));
    throw new HttpError(429, 'Rate limit exceeded', { retry_after: reqLimit.retryAfter }, 'rate_limited');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const writeLimit = await store.hitRateLimit({
      key: `api-write:user:${auth.user.id}`,
      windowMs: 60_000,
      max: API_WRITE_LIMIT_MAX,
      now: nowIso(),
    });
    if (!writeLimit.allowed) {
      res.setHeader('retry-after', String(writeLimit.retryAfter));
      throw new HttpError(429, 'Write rate limit exceeded', { retry_after: writeLimit.retryAfter }, 'rate_limited');
    }
    checkSameOrigin(req);
    const supplied = req.headers['x-csrf-token'];
    if (!csrfMatches(auth.session.csrf_token, supplied)) {
      throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
    }
  }
  const meta = requestMeta(req, res);
  const actor = auth.user.email || auth.user.id;

  // A workspace in the purging state rejects every mutation except the purge
  // retry itself (DELETE /api/workspaces/:id).
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)
      && seg[1] === 'workspaces' && seg[2]
      && !(method === 'DELETE' && seg.length === 3)) {
    const target = await store.resolveWorkspace(seg[2]);
    if (target && isPurgingWorkspace(target)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
  }

  if (seg.length === 2 && seg[1] === 'session') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, {
      auth: 'session',
      user: { id: auth.user.id, email: auth.user.email, name: auth.user.name || null },
      csrf_token: auth.session.csrf_token,
    });
    return;
  }

  // Public crew preview + one-click import (signed-in, any user).
  if (seg.length === 3 && seg[1] === 'public' && seg[2] === 'crew') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const publicWs = await resolvePublicWorkspace();
    const crew = await loadPublicCrew({ workspace: publicWs, auth, requestId: meta.requestId });
    sendJson(res, 200, { public_workspace: publicWorkspaceOut(publicWs), crew });
    return;
  }
  if (seg.length === 4 && seg[1] === 'public' && seg[2] === 'crew' && seg[3] === 'import') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    requireJsonContentType(req);
    const body = await readJsonBody(req);
    const headerKey = typeof req.headers['idempotency-key'] === 'string'
      ? req.headers['idempotency-key'].trim()
      : '';
    const bodyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (headerKey && bodyKey && headerKey !== bodyKey) {
      throw new HttpError(400, 'Idempotency-Key header and body idempotency_key differ', undefined, 'idempotency_conflict');
    }
    const idempotencyKey = headerKey || bodyKey;
    if (!idempotencyKey) {
      throw new HttpError(400, 'idempotency_key is required', undefined, 'idempotency_key_required');
    }
    const targetRef = typeof body.target_workspace_id === 'string' && body.target_workspace_id.trim()
      ? body.target_workspace_id.trim()
      : null;
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
    const imported = await importPublicCrew({
      auth, targetRef, name, idempotencyKey, meta,
    });
    res.activityWorkspaceId = imported.workspace.id;
    const status = imported.result.replayed ? 200 : 201;
    sendJson(res, status, {
      ...imported.result,
      workspace: workspaceOut(imported.workspace, 'owner'),
      created_workspace: imported.created,
    });
    return;
  }

  // M0.6: export bundle (owner/admin) and hard purge (owner only).
  if (seg.length === 4 && seg[1] === 'workspaces' && seg[3] === 'export') {
    // SEC-04: POST-only with JSON + CSRF/same-origin; GET/HEAD never writes an
    // export record or audit row.
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed', undefined, 'method_not_allowed');
    requireJsonContentType(req);
    await readJsonBody(req);
    await handleWorkspaceExport(req, res, url, seg, auth, meta);
    return;
  }
  if (seg.length === 3 && seg[1] === 'workspaces' && method === 'DELETE') {
    await handleWorkspacePurge(req, res, url, seg, auth, meta);
    return;
  }

  if (seg.length === 5 && seg[1] === 'workspaces' && seg[3] === 'crews' && seg[4] === 'copy') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    requireJsonContentType(req);
    const body = await readJsonBody(req);

    // Target workspace comes from the path. Any body target must match it exactly
    // (Cipher F3: no body/path workspace swap).
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const memberB = await loadMembership(workspace.id, auth.user.id);
    if (!memberB) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(memberB.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can copy a crew', undefined, 'forbidden');
    }
    for (const field of ['to_workspace_id', 'workspace_id', 'target_workspace_id']) {
      if (body[field] !== undefined && String(body[field]).trim() !== workspace.id) {
        throw new HttpError(400, `${field} does not match the path workspace`, undefined, 'workspace_mismatch');
      }
    }
    if (body.to_workspace_slug !== undefined && String(body.to_workspace_slug).trim() !== workspace.slug) {
      throw new HttpError(400, 'to_workspace_slug does not match the path workspace', undefined, 'workspace_mismatch');
    }
    if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }

    const fromRef = typeof body.from_workspace_id === 'string' ? body.from_workspace_id.trim() : '';
    if (!fromRef) {
      throw new HttpError(400, 'from_workspace_id is required', undefined, 'invalid_request');
    }
    const fromWs = await store.resolveWorkspace(fromRef);
    if (!fromWs) throw new HttpError(404, 'Source workspace not found', undefined, 'not_found');
    if (fromWs.id === workspace.id) {
      throw new HttpError(400, 'Source and target workspaces must differ', undefined, 'same_workspace');
    }
    const memberA = await loadMembership(fromWs.id, auth.user.id);
    if (!memberA) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(memberA.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can copy a crew', undefined, 'forbidden');
    }
    if (isPurgingWorkspace(fromWs)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(fromWs)) {
      throw new HttpError(409, 'Source workspace is archived', undefined, 'workspace_archived');
    }
    if (isPurgingWorkspace(fromWs)) {
      throw new HttpError(409, 'Source workspace is being purged', undefined, 'workspace_purging');
    }

    const dryRun = body.dry_run === true;
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
    const headerKey = typeof req.headers['idempotency-key'] === 'string'
      ? req.headers['idempotency-key'].trim()
      : '';
    const bodyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (headerKey && bodyKey && headerKey !== bodyKey) {
      throw new HttpError(400, 'Idempotency-Key header and body idempotency_key differ', undefined, 'idempotency_conflict');
    }
    const idempotencyKey = headerKey || bodyKey || (dryRun ? null : newId('idem'));
    const payload = {
      from_workspace_id: fromWs.id,
      to_workspace_id: workspace.id,
      mode: 'copy',
      dry_run: dryRun,
    };
    if (name) payload.name = name;
    const result = await callWorkforceTransfer({
      actorUserId: auth.user.id,
      actorEmail: auth.user.email,
      fromWorkspaceId: fromWs.id,
      toWorkspaceId: workspace.id,
      payload,
      idempotencyKey,
      requestId: meta.requestId,
    });
    if (result.dry_run) res.activitySuppressed = true;
    sendJson(res, result.dry_run ? 200 : (result.replayed ? 200 : 201), {
      ...result,
      workspace: workspaceOut(workspace, memberB.role),
      from_workspace: workspaceOut(fromWs, memberA.role),
    });
    return;
  }

  if (seg.length === 5 && seg[1] === 'workspaces' && seg[3] === 'crews' && seg[4] === 'move') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    requireJsonContentType(req);
    const body = await readJsonBody(req);

    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const memberB = await loadMembership(workspace.id, auth.user.id);
    if (!memberB) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(memberB.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can move a crew', undefined, 'forbidden');
    }
    for (const field of ['to_workspace_id', 'workspace_id', 'target_workspace_id']) {
      if (body[field] !== undefined && String(body[field]).trim() !== workspace.id) {
        throw new HttpError(400, `${field} does not match the path workspace`, undefined, 'workspace_mismatch');
      }
    }
    if (body.to_workspace_slug !== undefined && String(body.to_workspace_slug).trim() !== workspace.slug) {
      throw new HttpError(400, 'to_workspace_slug does not match the path workspace', undefined, 'workspace_mismatch');
    }
    if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }

    const fromRef = typeof body.from_workspace_id === 'string' ? body.from_workspace_id.trim() : '';
    if (!fromRef) {
      throw new HttpError(400, 'from_workspace_id is required', undefined, 'invalid_request');
    }
    const fromWs = await store.resolveWorkspace(fromRef);
    if (!fromWs) throw new HttpError(404, 'Source workspace not found', undefined, 'not_found');
    if (fromWs.id === workspace.id) {
      throw new HttpError(400, 'Source and target workspaces must differ', undefined, 'same_workspace');
    }
    const memberA = await loadMembership(fromWs.id, auth.user.id);
    if (!memberA) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(memberA.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can move a crew', undefined, 'forbidden');
    }
    if (isPurgingWorkspace(fromWs)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(fromWs)) {
      throw new HttpError(409, 'Source workspace is archived', undefined, 'workspace_archived');
    }
    if (isPurgingWorkspace(fromWs)) {
      throw new HttpError(409, 'Source workspace is being purged', undefined, 'workspace_purging');
    }

    const dryRun = body.dry_run === true;
    if (!dryRun) {
      const raw = body.confirm_slug ?? body.confirm;
      if (typeof raw !== 'string' || !raw.trim()) {
        throw new HttpError(400, 'Type the source workspace slug to confirm', undefined, 'confirm_slug_required');
      }
      if (raw.trim().toLowerCase() !== fromWs.slug) {
        throw new HttpError(400, 'Typed slug does not match the source workspace', undefined, 'slug_mismatch');
      }
    }

    const headerKey = typeof req.headers['idempotency-key'] === 'string'
      ? req.headers['idempotency-key'].trim()
      : '';
    const bodyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
    if (headerKey && bodyKey && headerKey !== bodyKey) {
      throw new HttpError(400, 'Idempotency-Key header and body idempotency_key differ', undefined, 'idempotency_conflict');
    }
    const idempotencyKey = headerKey || bodyKey || (dryRun ? null : newId('idem'));
    const payload = {
      from_workspace_id: fromWs.id,
      to_workspace_id: workspace.id,
      mode: 'move',
      dry_run: dryRun,
    };
    const result = await callWorkforceTransfer({
      actorUserId: auth.user.id,
      actorEmail: auth.user.email,
      fromWorkspaceId: fromWs.id,
      toWorkspaceId: workspace.id,
      mode: 'move',
      payload,
      idempotencyKey,
      requestId: meta.requestId,
    });

    const moveCounts = (counts = {}) => ({
      employees: counts.employees ?? 0,
      teams: counts.teams ?? 0,
      positions: counts.positions ?? 0,
      edges: counts.reporting_edges ?? counts.edges ?? 0,
    });
    if (dryRun) {
      res.activitySuppressed = true;
      sendJson(res, 200, {
        dry_run: true,
        mode: 'move',
        from_workspace_id: result.from_workspace_id ?? fromWs.id,
        to_workspace_id: result.to_workspace_id ?? workspace.id,
        name: result.name ?? null,
        counts: moveCounts(result.counts),
        stayed: result.stayed ?? {
          tasks: 0, goals: 0, action_items: 0, context_refs: 0, shared_agents: 0,
        },
        dangling_task_refs: result.dangling_task_refs ?? 0,
        blockers: Array.isArray(result.blockers) ? result.blockers : [],
        target: result.target ?? { has_org: false },
      });
      return;
    }
    sendJson(res, result.replayed ? 200 : 201, {
      ...result,
      counts: moveCounts(result.counts),
      workspace: workspaceOut(workspace, memberB.role),
      from_workspace: workspaceOut(fromWs, memberA.role),
    });
    return;
  }

  // POST /api/workspaces/:id/archive and /restore — owner/admin. Archive needs the
  // typed workspace slug and revokes pending invites in the same transaction;
  // restore clears archived_at (revoked invites stay revoked). Reads remain
  // allowed while archived; every other mutation returns 409 workspace_archived.
  if (seg.length === 4 && seg[1] === 'workspaces'
      && (seg[3] === 'archive' || seg[3] === 'restore')) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(member.role)) {
      throw new HttpError(
        403,
        'Only workspace owners or admins can archive or restore a workspace',
        undefined,
        'forbidden',
      );
    }
    if (seg[3] === 'archive') {
      if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      rejectWorkspaceMismatch(body, workspace);
      normalizeArchiveConfirm(body, workspace);
      const result = await store.archiveWorkspace(workspace.id, {
        actor,
        now: nowIso(),
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      sendJson(res, 200, {
        workspace: workspaceOut(result.workspace, member.role),
        invites_revoked: result.invites_revoked,
        changed: true,
      });
      return;
    }
    if (String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
      const body = await readJsonBody(req);
      rejectWorkspaceMismatch(body, workspace);
    }
    const result = await store.restoreWorkspace(workspace.id, {
      actor,
      now: nowIso(),
      ip: meta.ip,
      requestId: meta.requestId,
      auditId: newId('aud'),
    });
    sendJson(res, 200, {
      workspace: workspaceOut(result.workspace, member.role),
      changed: Boolean(result.changed),
    });
    return;
  }

  // GET /api/workspaces/:id/services — service-usage registry. Member-readable,
  // counts only (no names/emails/rows), 404 for a non-member or another workspace.
  if (seg.length === 4 && seg[1] === 'workspaces' && seg[3] === 'services') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    const services = await loadServiceCardsForWorkspace(workspace);
    sendJson(res, 200, {
      workspace_id: workspace.id,
      workspace_slug: workspace.slug,
      generated_at: nowIso(),
      services,
    });
    return;
  }

  // GET /api/workspaces/:id/members — any member (legacy manager/viewer read as
  // member; unknown roles never reach here because loadMembership returns null).
  if (seg.length === 4 && seg[1] === 'workspaces' && seg[3] === 'members') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    const rows = await store.listMembers(workspace.id);
    const rank = { owner: 0, admin: 1, member: 2 };
    const members = rows
      .map((row) => memberOut(row, { email: row.email ?? null, name: row.name ?? null }))
      .sort((a, b) => {
        const ra = a.role === null ? 9 : rank[a.role];
        const rb = b.role === null ? 9 : rank[b.role];
        if (ra !== rb) return ra - rb;
        return String(a.email || a.user_id).localeCompare(String(b.email || b.user_id));
      });
    sendJson(res, 200, { workspace_id: workspace.id, role: member.role, members });
    return;
  }

  // PATCH / DELETE /api/workspaces/:id/members/:uid — owner/admin only; the
  // last-owner and owner-grant checks run inside the store transaction.
  if (seg.length === 5 && seg[1] === 'workspaces' && seg[3] === 'members') {
    if (method !== 'PATCH' && method !== 'DELETE') throw new HttpError(405, 'Method not allowed');
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(member.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can manage members', undefined, 'forbidden');
    }
    if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    const targetUserId = seg[4];
    if (method === 'PATCH') {
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      rejectWorkspaceMismatch(body, workspace);
      const norm = normalizeMemberRoleUpdate(body);
      if (norm.role === 'owner' && !canGrantRole(member.role, 'owner')) {
        throw new HttpError(403, 'Only workspace owners can grant the owner role', undefined, 'forbidden');
      }
      const result = await store.setMemberRole(workspace.id, targetUserId, {
        role: norm.role,
        actorUserId: auth.user.id,
        actor,
        now: nowIso(),
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      const user = await store.getUser(targetUserId);
      sendJson(res, 200, {
        member: memberOut(result.member, user),
        changed: result.changed,
      });
      return;
    }
    const result = await store.removeMember(workspace.id, targetUserId, {
      actorUserId: auth.user.id,
      actor,
      now: nowIso(),
      ip: meta.ip,
      requestId: meta.requestId,
      auditId: newId('aud'),
    });
    sendJson(res, 200, {
      removed: true,
      user_id: targetUserId,
      sessions_revoked: result.sessions_revoked ?? 0,
      spaces_sessions_revoked: result.spaces_sessions_revoked ?? 0,
      tenon_sessions_revoked: result.tenon_sessions_revoked ?? 0,
      workforce_sessions_revoked: result.workforce_sessions_revoked ?? 0,
      api_keys_revoked: result.api_keys_revoked ?? 0,
      workforce_api_keys_revoked: result.workforce_api_keys_revoked ?? 0,
      workspace_keys_revoked: result.workspace_keys_revoked ?? 0,
    });
    return;
  }

  // Unified workspace keys (Keys M0.1): session + CSRF, owner/admin only,
  // 404 for non-members and other workspaces. Plaintext is returned once on
  // create/rotate (sendJson sets Cache-Control: no-store) and never stored,
  // logged, audited or put in a URL.
  if (seg.length >= 4 && seg[1] === 'workspaces' && seg[3] === 'keys') {
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(member.role)) {
      throw new HttpError(
        403,
        'Only workspace owners or admins can manage workspace keys',
        undefined,
        'forbidden',
      );
    }

    if (seg.length === 4) {
      if (method === 'GET' || method === 'HEAD') {
        const keys = (await store.listWorkspaceKeys(workspace.id)).map(workspaceKeyOut);
        sendJson(res, 200, { keys, count: keys.length });
        return;
      }
      if (method === 'POST') {
        if (isArchivedWorkspace(workspace)) {
          throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
        }
        requireJsonContentType(req);
        const body = await readJsonBody(req);
        rejectWorkspaceMismatch(body, workspace);
        const label = normalizeWorkspaceKeyLabel(body.label);
        const scopes = normalizeWorkspaceKeyScopes(body.scopes);
        const created = await createWorkspaceKeyFor({
          workspace, actor, meta, label, scopes,
        });
        sendJson(res, 201, { key: created.key, workspace_key: workspaceKeyOut(created.workspaceKey) });
        return;
      }
      throw new HttpError(405, 'Method not allowed');
    }

    if (seg.length === 5) {
      if (method !== 'DELETE') throw new HttpError(405, 'Method not allowed');
      if (isArchivedWorkspace(workspace)) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      const result = await revokeWorkspaceKeyFor({ workspace, actor, meta, keyId: seg[4] });
      sendJson(res, 200, {
        ok: true,
        already_revoked: result.already_revoked,
        workspace_key: workspaceKeyOut(result.key),
      });
      return;
    }

    if (seg.length === 6 && seg[5] === 'rotate') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      if (isArchivedWorkspace(workspace)) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      if (String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
        const body = await readJsonBody(req);
        rejectWorkspaceMismatch(body, workspace);
      }
      const rotated = await rotateWorkspaceKeyFor({ workspace, actor, meta, keyId: seg[4] });
      sendJson(res, 201, {
        key: rotated.key,
        workspace_key: workspaceKeyOut(rotated.result.new_key),
        rotated_from: rotated.result.old_key.id,
        previous_workspace_key: workspaceKeyOut(rotated.result.old_key),
      });
      return;
    }

    throw new HttpError(404, 'Not found');
  }

  // GET / POST /api/workspaces/:id/invites — owner/admin only (emails are PII).
  if (seg.length === 4 && seg[1] === 'workspaces' && seg[3] === 'invites') {
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(member.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can manage invites', undefined, 'forbidden');
    }
    if (method === 'GET' || method === 'HEAD') {
      const now = nowIso();
      const rows = await store.listInvites(workspace.id, { now });
      sendJson(res, 200, { invites: rows.map((row) => inviteOut(row, { now })) });
      return;
    }
    if (method === 'POST') {
      if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      rejectWorkspaceMismatch(body, workspace);
      const norm = normalizeInviteCreate(body);
      if (!canGrantRole(member.role, norm.role)) {
        throw new HttpError(403, 'Only workspace owners can grant the owner role', undefined, 'forbidden');
      }
      const inviteLimit = await store.hitRateLimit({
        key: `invite-create:user:${auth.user.id}`,
        windowMs: 60_000,
        max: 20,
        now: nowIso(),
      });
      if (!inviteLimit.allowed) {
        res.setHeader('retry-after', String(inviteLimit.retryAfter));
        throw new HttpError(429, 'Too many invites created', { retry_after: inviteLimit.retryAfter }, 'rate_limited');
      }
      const result = await store.createInvite({
        workspaceId: workspace.id,
        id: newId('inv'),
        email: norm.email,
        role: norm.role,
        invitedBy: auth.user.email || auth.user.id,
        now: nowIso(),
        actor,
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      await deliverInviteEmail({
        emailer: inviteEmailer,
        store,
        workspaceId: workspace.id,
        workspaceName: workspace.name || workspace.slug,
        invite: result.invite,
        inviteLink: `${PUBLIC_URL}/login?redirect_to=${encodeURIComponent(`/w/${workspace.slug}/members`)}`,
        actor,
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
        logger: console,
      });
      sendJson(res, 201, { invite: inviteOut(result.invite) });
      return;
    }
    // Convenience alias for DELETE /api/workspaces/:id/invites with {invite_id}
    // (the canonical form is DELETE .../invites/:inviteId below).
    if (method === 'DELETE') {
      if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      rejectWorkspaceMismatch(body, workspace);
      const inviteId = typeof body.invite_id === 'string' ? body.invite_id.trim() : '';
      if (!inviteId) throw new HttpError(400, 'invite_id is required', undefined, 'invalid_request');
      const result = await store.revokeInvite(workspace.id, inviteId, {
        now: nowIso(),
        actor,
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      sendJson(res, 200, {
        invite: inviteOut(result.invite),
        already_revoked: Boolean(result.already_revoked),
      });
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // DELETE /api/workspaces/:id/invites/:inviteId — scoped to :id; 404 cross-workspace.
  if (seg.length === 5 && seg[1] === 'workspaces' && seg[3] === 'invites') {
    if (method !== 'DELETE') throw new HttpError(405, 'Method not allowed');
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(member.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can manage invites', undefined, 'forbidden');
    }
    if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    const result = await store.revokeInvite(workspace.id, seg[4], {
      now: nowIso(),
      actor,
      ip: meta.ip,
      requestId: meta.requestId,
      auditId: newId('aud'),
    });
    sendJson(res, 200, {
      invite: inviteOut(result.invite),
      already_revoked: Boolean(result.already_revoked),
    });
    return;
  }

  if (seg.length === 2 && seg[1] === 'workspaces') {
    if (method === 'GET' || method === 'HEAD') {
      const includeArchived = isTruthyQuery(url.searchParams.get('include_archived'));
      const memberships = await listMembershipsForUser(auth.user.id, { includeArchived });
      sendJson(res, 200, { workspaces: memberships.map(workspaceListItemOut) });
      return;
    }
    if (method === 'POST') {
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      const norm = normalizeWorkspaceCreate(body);
      assertWorkspaceSlugAvailable(norm.slug);
      const created = await store.createWorkspace({
        id: newId('ws'),
        name: norm.name,
        slug: norm.slug,
        actor,
        ownerUserId: auth.user.id,
        auditId: newId('aud'),
        now: nowIso(),
        ip: meta.ip,
        requestId: meta.requestId,
      });
      res.activityWorkspaceId = created.workspace.id;
      sendJson(res, 201, { workspace: created.workspace });
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (seg.length === 3 && seg[1] === 'workspaces') {
    const workspace = await store.resolveWorkspace(seg[2]);
    if (!workspace) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    const member = await loadMembership(workspace.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');

    if (method === 'GET' || method === 'HEAD') {
      sendJson(res, 200, { workspace: workspaceOut(workspace, member.role) });
      return;
    }
    if (method === 'PATCH') {
      if (!isAdminRole(member.role)) {
        throw new HttpError(403, 'Only workspace owners or admins can change workspace settings', undefined, 'forbidden');
      }
      if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      const nextName = body.name !== undefined ? body.name : workspace.name;
      const nextSlug = body.slug !== undefined ? body.slug : workspace.slug;
      assertWorkspaceRenameAllowed(workspace, nextSlug);
      const updated = await store.renameWorkspace(workspace.id, {
        name: nextName,
        slug: nextSlug,
        actor,
        auditId: newId('aud'),
        now: nowIso(),
        ip: meta.ip,
        requestId: meta.requestId,
      });
      sendJson(res, 200, { workspace: workspaceOut(updated.workspace, member.role) });
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }

  throw new HttpError(404, 'Not found');
}

// --- UI handlers ------------------------------------------------------------

async function handleHome(req, res, url, auth) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  if (!auth) {
    sendRedirect(res, '/login', 303);
    return;
  }
  const includeArchived = isTruthyQuery(url.searchParams.get('include_archived'));
  const memberships = await listMembershipsForUser(auth.user.id, { includeArchived });
  const workspaces = memberships.map(workspaceListItemOut);
  const html = renderWorkspacesPage({
    ctx: pageCtx(auth),
    workspaces,
    flash: flashFrom(url),
  });
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end();
    return;
  }
  sendHtml(res, 200, html);
}

async function handleNew(req, res, url, auth) {
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, '/login?redirect_to=%2Fnew', 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: 'Sign in again to create a workspace.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const html = renderCreateWorkspacePage({ ctx: pageCtx(auth), flash: flashFrom(url) });
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendHtml(res, 200, html);
    return;
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  await rateLimitWrite(auth, res);
  const values = { name: String(form.name ?? ''), slug: String(form.slug ?? '') };
  const meta = requestMeta(req, res);
  let created;
  try {
    const norm = normalizeWorkspaceCreate(values);
    assertWorkspaceSlugAvailable(norm.slug);
    created = await store.createWorkspace({
      id: newId('ws'),
      name: norm.name,
      slug: norm.slug,
      actor: auth.user.email || auth.user.id,
      ownerUserId: auth.user.id,
      auditId: newId('aud'),
      now: nowIso(),
      ip: meta.ip,
      requestId: meta.requestId,
    });
  } catch (err) {
    if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      sendHtml(res, err.status, renderCreateWorkspacePage({
        ctx: pageCtx(auth),
        values,
        error: err.message,
        errorCode: err.code || null,
        status: err.status,
      }));
      return;
    }
    throw err;
  }
  res.activityWorkspaceId = created.workspace.id;
  sendRedirect(res, `/w/${encodeURIComponent(created.workspace.slug)}/settings?flash=created`, 303);
}

// --- Public crew preview + one-click import --------------------------------
//
// /w/public is readable by any signed-in user (read-only). Import copies the
// public workspace's crew into a workspace the caller administers, or creates
// a new workspace they own. The copy itself reuses the Workforce crew copy
// primitive (POST /api/org/transfer mode=copy); Workforce allows the public
// workspace as a read-only source without source membership.

async function resolvePublicWorkspace() {
  const workspace = await store.resolveWorkspace('public');
  if (!workspace) throw new HttpError(404, 'Public workspace not found', undefined, 'not_found');
  if (workspace.slug !== 'public') {
    throw new HttpError(404, 'Public workspace not found', undefined, 'not_found');
  }
  return workspace;
}

// PC-LIVE-02: a user doc can lose its email while the user_emails mapping still
// points at it. Resolve the address from the store before calling a service that
// requires an email actor; if it cannot be resolved, fail with a clean sign-in
// prompt instead of forwarding the user id and leaking a service-auth error.
async function resolveActorEmail(auth) {
  const direct = auth && auth.user && typeof auth.user.email === 'string'
    ? auth.user.email.trim().toLowerCase()
    : '';
  if (direct) return direct;
  const userId = auth && auth.user ? auth.user.id : null;
  if (!userId || typeof store.getUserEmail !== 'function') return '';
  try {
    const resolved = await store.getUserEmail(userId);
    if (resolved && String(resolved).includes('@')) return String(resolved).trim().toLowerCase();
  } catch { /* fall through to the sign-in error */ }
  return '';
}

async function requireActorEmail(auth) {
  const email = await resolveActorEmail(auth);
  if (!email) {
    throw new HttpError(401, 'Sign in again to continue', undefined, 'sign_in_again');
  }
  return email;
}

async function loadPublicCrew({ workspace, auth, requestId }) {
  const actorEmail = await requireActorEmail(auth);
  return callWorkforcePublicExport({
    workspaceId: workspace.id,
    actorUserId: auth.user.id,
    actorEmail,
    requestId,
  });
}

async function importPublicCrew({
  auth, targetRef = null, name = null, idempotencyKey, meta,
}) {
  const publicWs = await resolvePublicWorkspace();
  if (isPurgingWorkspace(publicWs)) {
    throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
  }
  if (isArchivedWorkspace(publicWs)) {
    throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
  }
  if (!idempotencyKey || !String(idempotencyKey).trim()) {
    throw new HttpError(400, 'idempotency_key is required', undefined, 'idempotency_key_required');
  }
  const key = String(idempotencyKey).trim();
  if (key.length > 200) {
    throw new HttpError(400, 'Idempotency key is too long', undefined, 'invalid_request');
  }
  const actor = await requireActorEmail(auth);

  let target = null;
  let created = false;
  if (targetRef) {
    target = await store.resolveWorkspace(targetRef);
    if (!target) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (target.id === publicWs.id) {
      throw new HttpError(400, 'Source and target workspaces must differ', undefined, 'same_workspace');
    }
    const member = await loadMembership(target.id, auth.user.id);
    if (!member) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(member.role)) {
      throw new HttpError(403, 'Only workspace owners or admins can import a crew', undefined, 'forbidden');
    }
    if (isPurgingWorkspace(target)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(target)) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
  } else {
    // Deterministic workspace id from (user, idempotency key) so a retried
    // one-click import reuses the same target instead of creating another one.
    const digest = crypto.createHash('sha256').update(`${auth.user.id}:${key}`).digest('hex');
    const wid = `ws_${digest.slice(0, 12)}`;
    target = await store.resolveWorkspace(wid);
    if (target) {
      const member = await loadMembership(target.id, auth.user.id);
      if (!member || !isAdminRole(member.role)) {
        throw new HttpError(409, 'Import target is not available', undefined, 'idempotency_conflict');
      }
    } else {
      const desiredName = typeof name === 'string' && name.trim() ? name.trim() : 'My Crew';
      const baseSlug = suggestSlug(desiredName) || 'crew';
      let slug = baseSlug;
      let n = 2;
      while (PROTECTED_WORKSPACE_SLUGS.has(slug) || await store.resolveWorkspace(slug)) {
        slug = `${baseSlug.slice(0, 55)}-${n}`;
        n += 1;
        if (n > 20) { slug = `${baseSlug.slice(0, 50)}-${digest.slice(0, 6)}`; break; }
      }
      try {
        const result = await store.createWorkspace({
          id: wid,
          name: desiredName,
          slug,
          actor,
          ownerUserId: auth.user.id,
          auditId: newId('aud'),
          now: nowIso(),
          ip: meta?.ip ?? null,
          requestId: meta?.requestId ?? null,
        });
        target = await store.resolveWorkspace(result.workspace.id) || result.workspace;
        created = true;
      } catch (err) {
        if (err instanceof HttpError && (err.code === 'workspace_exists' || err.code === 'slug_taken')) {
          target = await store.resolveWorkspace(wid);
        }
        if (!target) throw err;
      }
    }
  }

  const payload = {
    from_workspace_id: publicWs.id,
    to_workspace_id: target.id,
    mode: 'copy',
  };
  if (name && String(name).trim()) payload.name = String(name).trim();
  // In split-store local/test deployments the target workspace may not exist
  // in Workforce yet; Workforce creates its registry row from these fields.
  // In the shared Firestore tree the workspace already exists and this is a no-op.
  payload.target_workspace_name = target.name || 'My Crew';
  payload.target_workspace_slug = target.slug || target.id;
  const result = await callWorkforceTransfer({
    actorUserId: auth.user.id,
    actorEmail: actor,
    fromWorkspaceId: publicWs.id,
    toWorkspaceId: target.id,
    payload,
    idempotencyKey: key,
    requestId: meta?.requestId ?? null,
  });
  return { result, workspace: target, created, publicWorkspace: publicWs };
}

// Service endpoint used by the Tenon MCP `import_public_crew` tool. The MCP
// server has a workspace key, not a Spaces session; it signs a short-lived sp3
// token naming the acting user and target workspace. The copy itself runs the
// same importPublicCrew path as the UI: reserved-slug/same-workspace guard,
// owner/admin membership check, one crew per target (Workforce target_has_org),
// non-destructive copy and idempotent replay.
async function handleServicePublicCrewImport(req, res) {
  if ((req.method || 'GET') !== 'POST') throw new HttpError(405, 'Method not allowed');
  const token = parseBearerToken(req);
  const verified = verifyTenonToSpacesServiceToken(token, SSO_KEY);
  if (!verified.ok) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized service token', { reason: verified.error }, 'service_auth_failed');
  }
  requireJsonContentType(req);
  const claims = verified.claims;
  const body = await readJsonBody(req);
  const targetRef = typeof body.target_workspace_id === 'string' && body.target_workspace_id.trim()
    ? body.target_workspace_id.trim()
    : '';
  if (targetRef && targetRef !== claims.workspace_id) {
    throw new HttpError(400, 'Service token does not match the target workspace', undefined, 'workspace_mismatch');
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
    throw new HttpError(400, 'idempotency_key is required', undefined, 'idempotency_key_required');
  }
  const meta = requestMeta(req, res);
  const auth = { user: { id: claims.actor_user_id, email: claims.actor_email } };
  const imported = await importPublicCrew({
    auth,
    targetRef: claims.workspace_id,
    name: null,
    idempotencyKey,
    meta,
  });
  const status = imported.result.replayed ? 200 : 201;
  sendJson(res, status, {
    ...imported.result,
    workspace: publicWorkspaceOut(imported.workspace),
    created_workspace: imported.created,
    public_workspace: publicWorkspaceOut(imported.publicWorkspace),
  });
}

async function handlePublicOverview(req, res, url, seg, auth) {
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const workspace = await store.resolveWorkspace('public');
  if (!workspace || workspace.slug !== 'public') {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'The public crew workspace is not available.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (member) {
    // Members get the normal workspace overview.
    await handleOverview(req, res, url, seg, auth);
    return;
  }
  const meta = requestMeta(req, res);
  let crew;
  try {
    crew = await loadPublicCrew({ workspace, auth, requestId: meta.requestId });
  } catch (err) {
    sendHtml(res, err instanceof HttpError ? err.status : 502, messagePage({
      title: 'Public crew unavailable',
      message: err instanceof HttpError ? err.message : 'The public crew is unavailable right now.',
      ctx: pageCtx(auth),
      link: '/',
      linkLabel: 'Your workspaces',
    }));
    return;
  }
  const memberships = await listMembershipsForUser(auth.user.id, { includeArchived: false });
  const workspaces = memberships.map(workspaceListItemOut);
  const html = renderPublicCrewPage({
    ctx: pageCtx(auth),
    crew,
    workspaces,
    csrf: auth.session.csrf_token,
    idempotencyKey: newId('imp'),
    flash: flashFrom(url),
  });
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end();
    return;
  }
  sendHtml(res, 200, html);
}

async function handlePublicImport(req, res, url, seg, auth) {
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: 'Sign in again to import the public crew.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    sendRedirect(res, '/w/public', 303);
    return;
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  await rateLimitWrite(auth, res);
  const meta = requestMeta(req, res);
  const values = {
    target_workspace_id: String(form.target_workspace_id ?? '').trim(),
    name: String(form.name ?? ''),
  };
  const idempotencyKey = String(form._idempotency_key ?? '').trim();
  try {
    if (!idempotencyKey) {
      throw new HttpError(400, 'idempotency_key is required', undefined, 'idempotency_key_required');
    }
    const imported = await importPublicCrew({
      auth,
      targetRef: values.target_workspace_id || null,
      name: values.name,
      idempotencyKey,
      meta,
    });
    res.activityWorkspaceId = imported.workspace.id;
    // Land the user in the task queue, as the spec says, not the Spaces
    // overview. The queue renders the `crew_imported` flash confirmation.
    sendRedirect(
      res,
      `${TASKS_URL}/w/${encodeURIComponent(imported.workspace.slug)}?flash=crew_imported`,
      303
    );
    return;
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    let publicWs = null;
    try { publicWs = await store.resolveWorkspace('public'); } catch { publicWs = null; }
    let crew = { employees: [], teams: [], positions: [], reporting_edges: [] };
    if (publicWs) {
      try {
        crew = await loadPublicCrew({ workspace: publicWs, auth, requestId: meta.requestId });
      } catch { /* render with empty crew */ }
    }
    const memberships = await listMembershipsForUser(auth.user.id, { includeArchived: false });
    const html = renderPublicCrewPage({
      ctx: pageCtx(auth),
      crew,
      workspaces: memberships.map(workspaceListItemOut),
      csrf: auth.session.csrf_token,
      idempotencyKey: idempotencyKey || newId('imp'),
      values,
      error: err.message,
      errorCode: err.code || null,
      status: err.status,
    });
    setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
    sendHtml(res, err.status, html);
  }
}

async function handleOverview(req, res, url, seg, auth) {
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  if (workspace.slug !== seg[1]) {
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}${url.search || ''}`, 303);
    return;
  }
  const workspaceWithRole = { ...workspace, role: member.role };
  const [services, memberCount] = await Promise.all([
    loadServiceCardsForWorkspace(workspace),
    countWorkspaceMembers(workspace.id),
  ]);
  const html = renderWorkspaceOverviewPage({
    ctx: pageCtx(auth),
    workspace: workspaceWithRole,
    services,
    memberCount,
    flash: flashFrom(url),
  });
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end();
    return;
  }
  sendHtml(res, 200, html);
}

async function handleServicesPage(req, res, url, seg, auth) {
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    throw new HttpError(405, 'Method not allowed');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  if (workspace.slug !== seg[1]) {
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/services${url.search || ''}`, 303);
    return;
  }
  const workspaceWithRole = { ...workspace, role: member.role };
  const services = await loadServiceCardsForWorkspace(workspace);
  const html = renderServicesPage({
    ctx: pageCtx(auth),
    workspace: workspaceWithRole,
    services,
    flash: flashFrom(url),
  });
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end();
    return;
  }
  sendHtml(res, 200, html);
}

async function handleWorkspaceLifecycle(req, res, url, seg, auth) {
  const action = seg[2];
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: 'Sign in again to change workspace settings.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const workspaceWithRole = { ...workspace, role: member.role };
  if (!isAdminRole(member.role)) {
    sendHtml(res, 403, messagePage({
      title: 'Forbidden',
      message: 'Only workspace owners or admins can archive or restore a workspace.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  await rateLimitWrite(auth, res);
  const meta = requestMeta(req, res);
  if (action === 'archive') {
    if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
      setRequestErrorCode(res, 'workspace_archived');
      sendHtml(res, 409, renderSettingsPage({
        ctx: pageCtx(auth),
        workspace: workspaceWithRole,
        error: 'Workspace is archived',
        errorCode: 'workspace_archived',
        status: 409,
      }));
      return;
    }
    try {
      normalizeArchiveConfirm({ confirm_slug: form.confirm_slug }, workspace);
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) {
        setRequestErrorCode(res, err.code || 'form_invalid');
        sendHtml(res, 400, renderSettingsPage({
          ctx: pageCtx(auth),
          workspace: workspaceWithRole,
          values: {
            name: workspace.name,
            slug: workspace.slug,
            confirm_slug: String(form.confirm_slug ?? ''),
          },
          error: err.message,
          errorCode: err.code || null,
          status: 400,
        }));
        return;
      }
      throw err;
    }
    await store.archiveWorkspace(workspace.id, {
      actor: auth.user.email || auth.user.id,
      now: nowIso(),
      ip: meta.ip,
      requestId: meta.requestId,
      auditId: newId('aud'),
    });
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/settings?flash=archived`, 303);
    return;
  }
  await store.restoreWorkspace(workspace.id, {
    actor: auth.user.email || auth.user.id,
    now: nowIso(),
    ip: meta.ip,
    requestId: meta.requestId,
    auditId: newId('aud'),
  });
  sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/settings?flash=restored`, 303);
}

async function handleSettings(req, res, url, seg, auth) {
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: 'Sign in again to change workspace settings.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const workspaceWithRole = { ...workspace, role: member.role };
  if (!isAdminRole(member.role)) {
    if (req.method === 'HEAD') {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendHtml(res, 403, messagePage({
      title: 'Forbidden',
      message: 'Only workspace owners or admins can view workspace settings.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && workspace.slug !== seg[1]) {
    const qs = url.search || '';
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/settings${qs}`, 303);
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const html = renderSettingsPage({
      ctx: pageCtx(auth),
      workspace: workspaceWithRole,
      flash: flashFrom(url),
    });
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendHtml(res, 200, html);
    return;
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  await rateLimitWrite(auth, res);
  const values = { name: String(form.name ?? ''), slug: String(form.slug ?? '') };
  if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
    setRequestErrorCode(res, 'workspace_archived');
    sendHtml(res, 409, renderSettingsPage({
      ctx: pageCtx(auth),
      workspace: workspaceWithRole,
      values,
      error: 'Workspace is archived',
      errorCode: 'workspace_archived',
      status: 409,
    }));
    return;
  }
  const meta = requestMeta(req, res);
  let updated;
  try {
    const norm = normalizeWorkspaceRename(values);
    assertWorkspaceRenameAllowed(workspace, norm.slug);
    updated = await store.renameWorkspace(workspace.id, {
      name: norm.name,
      slug: norm.slug,
      actor: auth.user.email || auth.user.id,
      auditId: newId('aud'),
      now: nowIso(),
      ip: meta.ip,
      requestId: meta.requestId,
    });
  } catch (err) {
    if (err instanceof HttpError && (err.status === 400 || err.status === 409)) {
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      sendHtml(res, err.status, renderSettingsPage({
        ctx: pageCtx(auth),
        workspace: workspaceWithRole,
        values,
        error: err.message,
        errorCode: err.code || null,
        status: err.status,
      }));
      return;
    }
    throw err;
  }
  sendRedirect(res, `/w/${encodeURIComponent(updated.workspace.slug)}/settings?flash=renamed`, 303);
}

async function membersPageData(workspace, member) {
  const now = nowIso();
  const rows = await store.listMembers(workspace.id);
  const rank = { owner: 0, admin: 1, member: 2 };
  const members = rows
    .map((row) => memberOut(row, { email: row.email ?? null, name: row.name ?? null }))
    .sort((a, b) => {
      const ra = a.role === null ? 9 : rank[a.role];
      const rb = b.role === null ? 9 : rank[b.role];
      if (ra !== rb) return ra - rb;
      return String(a.email || a.user_id).localeCompare(String(b.email || b.user_id));
    });
  let invites = [];
  if (isAdminRole(member.role)) {
    const inviteRows = await store.listInvites(workspace.id, { now });
    invites = inviteRows.map((row) => inviteOut(row, { now }));
  }
  return { members, invites };
}

async function renderMembersHtml({
  auth,
  workspace,
  member,
  flash = '',
  values = null,
  error = null,
  errorCode = null,
  status = null,
  fieldErrors = {},
}) {
  const data = await membersPageData(workspace, member);
  const inviteLink = `${PUBLIC_URL}/login?redirect_to=${encodeURIComponent(`/w/${workspace.slug}/members`)}`;
  return renderMembersPage({
    ctx: pageCtx(auth),
    workspace: { ...workspace, role: member.role },
    viewerRole: member.role,
    members: data.members,
    invites: data.invites,
    inviteLink,
    inviteEmailEnabled: INVITE_EMAIL_ENABLED,
    values,
    error,
    errorCode,
    status,
    fieldErrors,
    flash,
  });
}

// --- Crew copy / move HTML pages (M0.2 / M0.5) ------------------------------

async function crewPageWorkspaces(auth) {
  const memberships = await listMembershipsForUser(auth.user.id, { includeArchived: true });
  return memberships.map(workspaceListItemOut);
}

async function handleCrewTransferPage(req, res, url, seg, auth) {
  const mode = seg[3] === 'move' ? 'move' : 'copy';
  const verb = mode === 'move' ? 'move' : 'copy';
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: `Sign in again to ${verb} a crew.`,
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  if (!['GET', 'HEAD', 'POST'].includes(req.method || 'GET')) {
    throw new HttpError(405, 'Method not allowed');
  }
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const source = { ...workspace, role: member.role };
  if ((req.method === 'GET' || req.method === 'HEAD') && workspace.slug !== seg[1]) {
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/crew/${mode}${url.search || ''}`, 303);
    return;
  }
  const ctx = pageCtx(auth);
  const workspaces = await crewPageWorkspaces(auth);
  const renderPage = (opts = {}) => {
    const args = {
      ctx,
      workspace: source,
      workspaces,
      flash: flashFrom(url),
      ...opts,
    };
    return mode === 'move' ? renderCrewMovePage(args) : renderCrewCopyPage(args);
  };
  if (!isAdminRole(member.role)) {
    sendHtml(res, 403, messagePage({
      title: 'Forbidden',
      message: `Only workspace owners or admins can ${verb} a crew.`,
      ctx,
      link: `/w/${encodeURIComponent(workspace.slug)}`,
      linkLabel: 'Back to workspace',
    }));
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
      const html = renderPage({
        error: `Archived workspaces can't ${verb} or receive a crew.`,
        errorCode: 'workspace_archived',
        status: 409,
      });
      setRequestErrorCode(res, 'workspace_archived');
      sendHtml(res, 409, html);
      return;
    }
    const html = renderPage();
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendHtml(res, 200, html);
    return;
  }

  // POST — CSRF, archived guard, then preview (dry_run=1) or real transfer.
  checkSameOrigin(req);
  const form = await readFormBody(req);
  const values = {
    target_workspace_id: String(form.target_workspace_id ?? '').trim(),
    name: String(form.name ?? ''),
    confirm_slug: String(form.confirm_slug ?? ''),
  };
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    const html = renderPage({
      values,
      error: 'Invalid CSRF token',
      errorCode: 'csrf',
      status: 403,
    });
    sendHtml(res, 403, html);
    return;
  }
  await rateLimitWrite(auth, res);
  if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
    const html = renderPage({
      values,
      error: `Archived workspaces can't ${verb} or receive a crew.`,
      errorCode: 'workspace_archived',
      status: 409,
    });
    setRequestErrorCode(res, 'workspace_archived');
    sendHtml(res, 409, html);
    return;
  }
  const meta = requestMeta(req, res);
  try {
    const targetRef = values.target_workspace_id;
    if (!targetRef) {
      throw new HttpError(400, 'Choose a target workspace', undefined, 'invalid_request');
    }
    const target = await store.resolveWorkspace(targetRef);
    if (!target) throw new HttpError(404, 'Workspace not found', undefined, 'not_found');
    if (target.id === workspace.id) {
      throw new HttpError(400, 'Source and target workspaces must differ', undefined, 'same_workspace');
    }
    const targetMember = await loadMembership(target.id, auth.user.id);
    if (!targetMember) throw new HttpError(404, 'Not found', undefined, 'not_found');
    if (!isAdminRole(targetMember.role)) {
      throw new HttpError(
        403,
        `Only workspace owners or admins can ${verb} a crew`,
        undefined,
        'forbidden',
      );
    }
    if (isPurgingWorkspace(target)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(target)) {
      throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
    }
    const dryRun = form.dry_run === '1' || form.dry_run === 'true';
    if (mode === 'move' && !dryRun) {
      const raw = values.confirm_slug;
      if (!raw.trim()) {
        throw new HttpError(400, 'Type the source workspace slug to confirm', undefined, 'confirm_slug_required');
      }
      if (raw.trim().toLowerCase() !== workspace.slug) {
        throw new HttpError(400, 'Typed slug does not match the source workspace', undefined, 'slug_mismatch');
      }
    }
    const payload = {
      from_workspace_id: workspace.id,
      to_workspace_id: target.id,
      mode,
      dry_run: dryRun,
    };
    if (mode === 'copy' && values.name.trim()) payload.name = values.name.trim();
    const result = await callWorkforceTransfer({
      actorUserId: auth.user.id,
      actorEmail: auth.user.email,
      fromWorkspaceId: workspace.id,
      toWorkspaceId: target.id,
      mode,
      payload,
      idempotencyKey: dryRun ? null : newId('idem'),
      requestId: meta.requestId,
    });
    if (dryRun) {
      res.activitySuppressed = true;
      sendHtml(res, 200, renderPage({ preview: result, values }));
      return;
    }
    const targetWithRole = { ...target, role: targetMember.role };
    const enriched = {
      ...result,
      workspace: workspaceOut(target, targetMember.role),
      from_workspace: workspaceOut(workspace, member.role),
    };
    const html = mode === 'move'
      ? renderCrewMoveResult({
          ctx,
          workspace: source,
          result: enriched,
          target: targetWithRole,
          workspaces,
          flash: flashFrom(url),
        })
      : renderCrewCopyResult({
          ctx,
          workspace: source,
          result: enriched,
          target: targetWithRole,
          workspaces,
          flash: flashFrom(url),
        });
    sendHtml(res, 200, html);
  } catch (err) {
    if (err instanceof HttpError && [400, 403, 404, 409, 429, 502, 503].includes(err.status)) {
      const extra = mode === 'move'
        ? { details: err.details, blockers: err.details && err.details.blockers }
        : {};
      const html = renderPage({
        values,
        error: err.message,
        errorCode: err.code || null,
        status: err.status,
        ...extra,
      });
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      sendHtml(res, err.status, html);
      return;
    }
    throw err;
  }
}

async function handleMembers(req, res, url, seg, auth) {
  if (!auth) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: 'Sign in again to manage workspace members.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  if ((req.method === 'GET' || req.method === 'HEAD') && workspace.slug !== seg[1]) {
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/members${url.search || ''}`, 303);
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    const html = await renderMembersHtml({ auth, workspace, member, flash: flashFrom(url) });
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    sendHtml(res, 200, html);
    return;
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    throw new HttpError(403, 'Invalid CSRF token', undefined, 'csrf');
  }
  await rateLimitWrite(auth, res);
  if (!isAdminRole(member.role)) {
    sendHtml(res, 403, messagePage({
      title: 'Forbidden',
      message: 'Only workspace owners or admins can manage members and invites.',
      ctx: pageCtx(auth),
      link: `/w/${encodeURIComponent(workspace.slug)}/members`,
      linkLabel: 'Back to members',
    }));
    return;
  }
  if (isPurgingWorkspace(workspace)) {
      throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
    }
    if (isArchivedWorkspace(workspace)) {
    const html = await renderMembersHtml({
      auth,
      workspace,
      member,
      error: 'This workspace is archived. Restore it before making changes.',
      errorCode: 'workspace_archived',
      status: 409,
    });
    setRequestErrorCode(res, 'workspace_archived');
    sendHtml(res, 409, html);
    return;
  }
  const meta = requestMeta(req, res);
  const actor = auth.user.email || auth.user.id;
  const slug = workspace.slug;
  const inviteValues = { email: String(form.email ?? ''), role: String(form.role ?? 'member') };
  const renderError = async (err, { values = null } = {}) => {
    if (!(err instanceof HttpError)) return false;
    if (err.status === 404) {
      sendHtml(res, 404, messagePage({
        title: 'Not found',
        message: 'That member or invite does not exist.',
        ctx: pageCtx(auth),
        link: `/w/${encodeURIComponent(slug)}/members`,
        linkLabel: 'Back to members',
      }));
      return true;
    }
    if ([400, 403, 409, 429].includes(err.status)) {
      const html = await renderMembersHtml({
        auth,
        workspace,
        member,
        values,
        error: err.message,
        errorCode: err.code || null,
        status: err.status,
      });
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      sendHtml(res, err.status, html);
      return true;
    }
    return false;
  };
  try {
    if (seg.length === 4 && seg[2] === 'members' && seg[3] === 'invites') {
      const norm = normalizeInviteCreate(inviteValues);
      if (!canGrantRole(member.role, norm.role)) {
        throw new HttpError(403, 'Only workspace owners can grant the owner role', undefined, 'forbidden');
      }
      const inviteLimit = await store.hitRateLimit({
        key: `invite-create:user:${auth.user.id}`,
        windowMs: 60_000,
        max: 20,
        now: nowIso(),
      });
      if (!inviteLimit.allowed) {
        res.setHeader('retry-after', String(inviteLimit.retryAfter));
        throw new HttpError(429, 'Too many invites created', { retry_after: inviteLimit.retryAfter }, 'rate_limited');
      }
      const created = await store.createInvite({
        workspaceId: workspace.id,
        id: newId('inv'),
        email: norm.email,
        role: norm.role,
        invitedBy: actor,
        now: nowIso(),
        actor,
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      await deliverInviteEmail({
        emailer: inviteEmailer,
        store,
        workspaceId: workspace.id,
        workspaceName: workspace.name || slug,
        invite: created.invite,
        inviteLink: `${PUBLIC_URL}/login?redirect_to=${encodeURIComponent(`/w/${slug}/members`)}`,
        actor,
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
        logger: console,
      });
      sendRedirect(res, `/w/${encodeURIComponent(slug)}/members?flash=invite_created`, 303);
      return;
    }
    if (seg.length === 6 && seg[2] === 'members' && seg[3] === 'invites' && seg[5] === 'revoke') {
      await store.revokeInvite(workspace.id, seg[4], {
        now: nowIso(),
        actor,
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      sendRedirect(res, `/w/${encodeURIComponent(slug)}/members?flash=invite_revoked`, 303);
      return;
    }
    if (seg.length === 5 && seg[2] === 'members' && seg[4] === 'role') {
      const norm = normalizeMemberRoleUpdate({ role: form.role });
      if (norm.role === 'owner' && !canGrantRole(member.role, 'owner')) {
        throw new HttpError(403, 'Only workspace owners can grant the owner role', undefined, 'forbidden');
      }
      await store.setMemberRole(workspace.id, seg[3], {
        role: norm.role,
        actorUserId: auth.user.id,
        actor,
        now: nowIso(),
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      sendRedirect(res, `/w/${encodeURIComponent(slug)}/members?flash=role_updated`, 303);
      return;
    }
    if (seg.length === 5 && seg[2] === 'members' && seg[4] === 'remove') {
      await store.removeMember(workspace.id, seg[3], {
        actorUserId: auth.user.id,
        actor,
        now: nowIso(),
        ip: meta.ip,
        requestId: meta.requestId,
        auditId: newId('aud'),
      });
      sendRedirect(res, `/w/${encodeURIComponent(slug)}/members?flash=member_removed`, 303);
      return;
    }
    throw new HttpError(404, 'Not found');
  } catch (err) {
    const isInviteCreate = seg.length === 4 && seg[2] === 'members' && seg[3] === 'invites';
    if (await renderError(err, { values: isInviteCreate ? inviteValues : null })) return;
    throw err;
  }
}

// --- M0.6: workspace API keys (owner/admin; tenon stays the key owner) ------
//
// Spaces renders the page but never stores keys. Every read/write is a sp2
// `op=keys` service call to tenon, which re-checks the actor's membership from
// the shared members collection and rejects purging/archived workspaces.
async function handleKeys(req, res, url, seg, auth) {
  const method = req.method || 'GET';
  if (!auth) {
    if (method === 'GET' || method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: 'Sign in again to manage workspace API keys.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  if ((method === 'GET' || method === 'HEAD') && workspace.slug !== seg[1]) {
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/settings/keys${url.search || ''}`, 303);
    return;
  }
  const ctx = { ...pageCtx(auth), base: `/w/${encodeURIComponent(workspace.slug)}` };
  const wsOut = { ...workspace, role: member.role };
  const renderPage = ({
    keys = [], createdKey = null, prefillLabel = '', error = null, flash = flashFrom(url),
  } = {}) => renderKeysPage({
    ctx,
    workspace: wsOut,
    keys,
    createdKey,
    prefillLabel,
    error,
    flash,
  });
  if (!isAdminRole(member.role)) {
    sendHtml(res, 403, messagePage({
      title: 'Forbidden',
      message: 'Only workspace owners or admins can manage API keys.',
      ctx: pageCtx(auth),
      link: `/w/${encodeURIComponent(workspace.slug)}`,
      linkLabel: 'Back to workspace',
    }));
    return;
  }
  const meta = requestMeta(req, res);
  const actor = auth.user.email || auth.user.id;
  const serviceArgs = {
    op: 'keys',
    workspaceId: workspace.id,
    actorUserId: auth.user.id,
    actorEmail: actor,
    requestId: meta.requestId,
  };
  const renderServiceError = (err, extra = {}) => {
    if (!(err instanceof HttpError)) return false;
    if (![400, 403, 404, 409, 429, 502, 503].includes(err.status)) return false;
    const html = renderPage({ ...extra, error: err.message });
    setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
    sendHtml(res, err.status, html);
    return true;
  };

  if (method === 'GET' || method === 'HEAD') {
    try {
      const data = await callTenonService({ ...serviceArgs, method: 'GET' });
      const html = renderPage({ keys: Array.isArray(data.keys) ? data.keys : [] });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      sendHtml(res, 200, html);
    } catch (err) {
      if (renderServiceError(err)) return;
      throw err;
    }
    return;
  }
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
  if (isPurgingWorkspace(workspace)) {
    throw new HttpError(409, 'Workspace is being purged', undefined, 'workspace_purging');
  }
  if (isArchivedWorkspace(workspace)) {
    throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
  }
  checkSameOrigin(req);
  const form = await readFormBody(req);
  if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
    const html = renderPage({ error: 'Invalid CSRF token' });
    setRequestErrorCode(res, 'csrf');
    sendHtml(res, 403, html);
    return;
  }
  await rateLimitWrite(auth, res);

  if (seg.length === 4) {
    const label = String(form.label || '').trim();
    if (!label) {
      setRequestErrorCode(res, 'label_required');
      sendHtml(res, 400, renderPage({ error: 'label is required' }));
      return;
    }
    if (label.length > 100) {
      setRequestErrorCode(res, 'label_too_long');
      sendHtml(res, 400, renderPage({ error: 'label is too long (max 100 chars)', prefillLabel: label.slice(0, 100) }));
      return;
    }
    try {
      const created = await callTenonService({
        ...serviceArgs, method: 'POST', body: { label },
      });
      const listed = await callTenonService({ ...serviceArgs, method: 'GET' });
      sendHtml(res, 201, renderPage({
        keys: Array.isArray(listed.keys) ? listed.keys : [],
        createdKey: created.key || null,
        prefillLabel: '',
      }));
    } catch (err) {
      if (renderServiceError(err, { prefillLabel: label })) return;
      throw err;
    }
    return;
  }
  if (seg.length === 6 && seg[4] && seg[5] === 'revoke') {
    try {
      await callTenonService({
        ...serviceArgs,
        method: 'POST',
        subpath: `${encodeURIComponent(seg[4])}/revoke`,
      });
      sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/settings/keys`, 303);
    } catch (err) {
      if (renderServiceError(err)) return;
      throw err;
    }
    return;
  }
  throw new HttpError(404, 'Not found');
}

// --- Keys M0: unified workspace keys page (/w/:slug/keys) -------------------
// Owner/admin only (member gets the 403 page). Create, revoke and rotate call
// the same store helpers as the JSON API, so audit rows and validation match.
// The plaintext is rendered once on the POST response (never in a URL) and the
// list is metadata only. Reads the unified workspace_keys store; the legacy
// tenon/Workforce key pages keep their own revoke.
async function handleWorkspaceKeys(req, res, url, seg, auth) {
  const method = req.method || 'GET';
  if (!auth) {
    if (method === 'GET' || method === 'HEAD') {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
      return;
    }
    sendHtml(res, 401, messagePage({
      title: 'Session expired',
      message: 'Sign in again to manage workspace keys.',
      link: '/login',
      linkLabel: 'Sign in',
    }));
    return;
  }
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const member = await loadMembership(workspace.id, auth.user.id);
  if (!member) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That page does not exist.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  if ((method === 'GET' || method === 'HEAD') && workspace.slug !== seg[1]) {
    sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/keys${url.search || ''}`, 303);
    return;
  }
  if (!isAdminRole(member.role)) {
    sendHtml(res, 403, messagePage({
      title: 'Forbidden',
      message: 'Only workspace owners or admins can manage workspace keys.',
      ctx: pageCtx(auth),
      link: `/w/${encodeURIComponent(workspace.slug)}`,
      linkLabel: 'Back to workspace',
    }));
    return;
  }
  const ctx = { ...pageCtx(auth) };
  const wsOut = { ...workspace, role: member.role };
  const meta = requestMeta(req, res);
  const actor = auth.user.email || auth.user.id;
  const listKeys = async () => (await store.listWorkspaceKeys(workspace.id)).map(workspaceKeyOut);
  const renderPage = async (extra = {}) => renderWorkspaceKeysPage({
    ctx,
    workspace: wsOut,
    keys: await listKeys(),
    flash: flashFrom(url),
    ...extra,
  });
  const sendPage = async (status, html, errorCode = null) => {
    if (errorCode) setRequestErrorCode(res, errorCode);
    sendHtml(res, status, html);
  };

  // GET / HEAD: the keys list + create form.
  if (seg.length === 3) {
    if (method === 'GET' || method === 'HEAD') {
      const html = await renderPage();
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      sendHtml(res, 200, html);
      return;
    }
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      await sendPage(403, await renderPage({ error: 'Invalid CSRF token' }), 'csrf');
      return;
    }
    await rateLimitWrite(auth, res);
    const rawScopes = form.scopes === undefined
      ? []
      : (Array.isArray(form.scopes) ? form.scopes : [form.scopes]);
    const values = { label: String(form.label ?? ''), scopes: rawScopes.map(String) };
    if (isPurgingWorkspace(workspace)) {
      await sendPage(409, await renderPage({ values, errorCode: 'workspace_purging' }), 'workspace_purging');
      return;
    }
    if (isArchivedWorkspace(workspace)) {
      await sendPage(409, await renderPage({ values, errorCode: 'workspace_archived' }), 'workspace_archived');
      return;
    }
    let label;
    let scopes;
    try {
      label = normalizeWorkspaceKeyLabel(form.label);
      scopes = normalizeWorkspaceKeyScopes(rawScopes);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      const fieldErrors = {};
      if (err.code === 'invalid_label') fieldErrors.label = err.message;
      else fieldErrors.scopes = err.message;
      await sendPage(err.status, await renderPage({
        values, error: err.message, errorCode: err.code || null, status: err.status, fieldErrors,
      }), err.code || defaultErrorCode(err.status));
      return;
    }
    const created = await createWorkspaceKeyFor({ workspace, actor, meta, label, scopes });
    await sendPage(201, await renderPage({ createdKey: created.key }), null);
    return;
  }

  // /w/:slug/keys/:keyId/revoke|rotate — GET renders a confirmation page, POST acts.
  const action = seg[4];
  if (seg.length === 5 && (action === 'revoke' || action === 'rotate')) {
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      throw new HttpError(405, 'Method not allowed');
    }
    const key = await store.getWorkspaceKey(workspace.id, seg[3]);
    if (!key) {
      sendHtml(res, 404, messagePage({
        title: 'Not found',
        message: 'That workspace key does not exist.',
        ctx: pageCtx(auth),
        link: `/w/${encodeURIComponent(workspace.slug)}/keys`,
        linkLabel: 'Back to keys',
      }));
      return;
    }
    const keyOut = workspaceKeyOut(key);
    const renderConfirm = (extra = {}) => renderKeyConfirmPage({
      ctx,
      workspace: wsOut,
      key: keyOut,
      action,
      ...extra,
    });
    if (method === 'GET' || method === 'HEAD') {
      if (keyOut.revoked_at) {
        sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/keys`, 303);
        return;
      }
      const html = renderConfirm();
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end();
        return;
      }
      sendHtml(res, 200, html);
      return;
    }
    checkSameOrigin(req);
    const form = await readFormBody(req);
    if (!csrfMatches(auth.session.csrf_token, form._csrf)) {
      await sendPage(403, renderConfirm({ error: 'Invalid CSRF token' }), 'csrf');
      return;
    }
    await rateLimitWrite(auth, res);
    if (isPurgingWorkspace(workspace)) {
      await sendPage(409, renderConfirm({ errorCode: 'workspace_purging' }), 'workspace_purging');
      return;
    }
    if (isArchivedWorkspace(workspace)) {
      await sendPage(409, renderConfirm({ errorCode: 'workspace_archived' }), 'workspace_archived');
      return;
    }
    if (action === 'revoke') {
      try {
        await revokeWorkspaceKeyFor({ workspace, actor, meta, keyId: keyOut.id });
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        await sendPage(err.status, renderConfirm({
          error: err.message, errorCode: err.code || null, status: err.status,
        }), err.code || defaultErrorCode(err.status));
        return;
      }
      sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/keys?flash=key_revoked`, 303);
      return;
    }
    let rotated;
    try {
      rotated = await rotateWorkspaceKeyFor({ workspace, actor, meta, keyId: keyOut.id });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      await sendPage(err.status, renderConfirm({
        error: err.message, errorCode: err.code || null, status: err.status,
      }), err.code || defaultErrorCode(err.status));
      return;
    }
    await sendPage(201, await renderPage({ createdKey: rotated.key }), null);
    return;
  }

  throw new HttpError(404, 'Not found');
}

// Keys M0: the old Spaces /w/:slug/settings/keys page (M0.6 proxy to tenon's
// legacy keys) is retired. Reads redirect to the unified Keys page; POSTs do
// not act and point at the new page.
async function handleLegacyKeysRedirect(req, res, url, seg, auth) {
  const method = req.method || 'GET';
  const workspace = await store.resolveWorkspace(seg[1]);
  if (!workspace) {
    sendHtml(res, 404, messagePage({
      title: 'Not found',
      message: 'That workspace does not exist.',
      ctx: auth ? pageCtx(auth) : {},
    }));
    return;
  }
  const target = `/w/${encodeURIComponent(workspace.slug)}/keys`;
  if (method === 'GET' || method === 'HEAD') {
    if (!auth) {
      sendRedirect(res, `/login?redirect_to=${encodeURIComponent(target)}`, 303);
      return;
    }
    sendRedirect(res, target, 303);
    return;
  }
  res.setHeader('location', target);
  sendHtml(res, 409, messagePage({
    title: 'API keys moved',
    message: 'Workspace keys are managed on the Keys page.',
    ctx: auth ? pageCtx(auth) : {},
    link: target,
    linkLabel: 'Open Keys',
  }));
}

// --- Static assets ----------------------------------------------------------


const ASSETS = {
  'logo.svg': { file: 'logo.svg', type: 'image/svg+xml; charset=utf-8' },
  'favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml; charset=utf-8' },
  'favicon.ico': { file: 'favicon.ico', type: 'image/x-icon' },
  'apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png' },
};

function loadAsset(file) {
  try {
    return fs.readFileSync(new URL(`../assets/${file}`, import.meta.url));
  } catch {
    return null;
  }
}

const loadedAssets = new Map();
for (const [name, def] of Object.entries(ASSETS)) {
  const buf = loadAsset(def.file);
  if (buf) loadedAssets.set(name, { buf, type: def.type });
}

function serveAsset(req, res, name) {
  const asset = loadedAssets.get(name);
  if (!asset) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  res.writeHead(200, {
    'content-type': asset.type,
    'cache-control': 'public, max-age=86400',
    'content-length': asset.buf.length,
  });
  res.end(req.method === 'HEAD' ? undefined : asset.buf);
  return true;
}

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

    // Public consent banner script: same-origin, no auth, available on every surface.
    if (seg.length === 2 && seg[0] === 'assets' && seg[1] === 'consent.js') {
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'content-length': Buffer.byteLength(CONSENT_JS),
      });
      res.end(method === 'HEAD' ? undefined : CONSENT_JS);
      return;
    }

    if (seg.length === 1 && loadedAssets.has(seg[0])) {
      serveAsset(req, res, seg[0]);
      return;
    }

    if (seg.length === 1 && seg[0] === 'health') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      sendJson(res, 200, { ok: true });
      return;
    }

    if (seg.length === 1 && seg[0] === 'login') {
      await handleLogin(req, res, url);
      return;
    }
    if (seg.length === 2 && seg[0] === 'auth' && seg[1] === 'sso') {
      await handleSso(req, res, url);
      return;
    }
    if (seg.length === 2 && seg[0] === 'auth' && seg[1] === 'reauth') {
      await handleReauth(req, res, url);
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
    if (seg.length === 1 && seg[0] === 'logout') {
      await handleLogout(req, res);
      return;
    }
    if (seg.length === 2 && seg[0] === 'api' && seg[1] === 'invite-claims') {
      await handleInviteClaims(req, res);
      return;
    }
    if (seg.length === 3 && seg[0] === 'api' && seg[1] === 'webhooks' && seg[2] === 'resend') {
      await handleResendWebhook(req, res, method);
      return;
    }
    if (seg.length === 4 && seg[0] === 'api' && seg[1] === 'service'
        && seg[2] === 'public-crew' && seg[3] === 'import') {
      await handleServicePublicCrewImport(req, res);
      return;
    }
    if (seg[0] === 'api') {
      await handleApi(req, res, url, seg, method);
      return;
    }

    const auth = await loadSessionAuth(req);
    const uiWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

    await (async () => {
    if (seg.length === 0) {
      await handleHome(req, res, url, auth);
      return;
    }
    if (seg.length === 1 && seg[0] === 'new') {
      await handleNew(req, res, url, auth);
      return;
    }
    if (seg.length === 4 && seg[0] === 'w' && seg[2] === 'crew'
        && (seg[3] === 'copy' || seg[3] === 'move')) {
      await handleCrewTransferPage(req, res, url, seg, auth);
      return;
    }
    if (seg.length >= 4 && seg[0] === 'w' && seg[2] === 'settings' && seg[3] === 'keys') {
      await handleLegacyKeysRedirect(req, res, url, seg, auth);
      return;
    }
    if (seg.length >= 3 && seg[0] === 'w' && seg[2] === 'keys') {
      await handleWorkspaceKeys(req, res, url, seg, auth);
      return;
    }
    if (seg.length === 3 && seg[0] === 'w' && seg[2] === 'settings') {
      await handleSettings(req, res, url, seg, auth);
      return;
    }
    if (seg.length >= 3 && seg[0] === 'w' && seg[2] === 'members') {
      await handleMembers(req, res, url, seg, auth);
      return;
    }
    if (seg.length === 3 && seg[0] === 'w' && seg[2] === 'services') {
      await handleServicesPage(req, res, url, seg, auth);
      return;
    }
    if (seg.length === 3 && seg[0] === 'w' && (seg[2] === 'archive' || seg[2] === 'restore')) {
      await handleWorkspaceLifecycle(req, res, url, seg, auth);
      return;
    }
    if (seg.length === 3 && seg[0] === 'w' && seg[1] === 'public' && seg[2] === 'import') {
      await handlePublicImport(req, res, url, seg, auth);
      return;
    }
    if (seg.length === 2 && seg[0] === 'w' && seg[1] === 'public') {
      await handlePublicOverview(req, res, url, seg, auth);
      return;
    }
    if (seg.length === 2 && seg[0] === 'w') {
      await handleOverview(req, res, url, seg, auth);
      return;
    }

    throw new HttpError(404, 'Not found');
    })();

    if (uiWrite && auth && res.statusCode < 400 && !res.activitySuppressed) {
      let workspaceId = res.activityWorkspaceId || null;
      if (!workspaceId && seg[0] === 'w' && seg[1] && seg[1] !== 'public') {
        try {
          const ws = await store.resolveWorkspace(seg[1]);
          if (ws) workspaceId = ws.id;
        } catch { /* best effort */ }
      }
      void emitSpacesActivity(auth.user.id, workspaceId);
    }
  } catch (err) {
    if (err instanceof HttpError) {
      setRequestErrorCode(res, err.code || defaultErrorCode(err.status));
      if (err.headers && typeof err.headers === 'object') {
        for (const [key, value] of Object.entries(err.headers)) res.setHeader(key, value);
      }
      const payload = { error: err.message };
      if (err.details !== undefined) payload.details = err.details;
      if (err.code !== undefined) payload.code = err.code;
      const path = String(req.url || '');
      if (acceptsHtml(req) && !path.startsWith('/api')) {
        sendHtml(res, err.status, messagePage({
          title: err.status === 404 ? 'Not found' : 'Error',
          message: err.message,
        }));
      } else {
        sendJson(res, err.status, payload);
      }
    } else {
      setRequestErrorCode(res, 'internal_error');
      console.error('[spaces-service] unhandled error:', err);
      sendJson(res, 500, { error: 'Internal server error' });
    }
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(
    `[spaces-service] listening on http://${HOST}:${actualPort} (store: ${STORE_KIND}, auth: ${AUTH_MODE}, service: ${SPACES_SERVICE}@${SPACES_VERSION})`
  );
});

export { server, store, INVITE_EMAIL_ENABLED as inviteEmailEnabled };

function shutdown(signal) {
  console.log(`[spaces-service] ${signal} received, shutting down`);
  server.close(async () => {
    try { await store.close(); } catch { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
