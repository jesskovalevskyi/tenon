#!/usr/bin/env node
// Tenon Spaces M0.1 — workspace registry skeleton (spaces.tenon.page).
//
// Env:
//   PORT (default 18820), HOST (default 0.0.0.0),
//   SPACES_STORE=sqlite|firestore (default sqlite), SPACES_DB (default /data/spaces.sqlite),
//   SPACES_FIRESTORE_PROJECT, SPACES_FIRESTORE_DATABASE (must be (default)),
//   SPACES_AUTH=tenon-sso|google (default tenon-sso),
//   SPACES_PUBLIC_URL, SPACES_TENON_URL (default https://tenon.page),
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
  csrfMatches,
  safeEqual,
  clientIp,
} from '../lib/auth.mjs';
import { createOidcProvider, newPkce, newOidcState, newOidcNonce } from '../lib/oidc.mjs';
import { HttpError, nowIso, newId } from '../lib/core.mjs';
import {
  SPACES_SERVICE,
  SPACES_VERSION,
  isAdminRole,
  isArchivedWorkspace,
  normalizeMembershipRole,
  normalizeWorkspaceCreate,
  normalizeWorkspaceRename,
  workspaceOut,
  workspaceListItemOut,
} from '../lib/spaces-core.mjs';
import { verifySpacesServiceToken, safeSpacesReturnPath } from '../lib/spaces-sso.mjs';
import { signSpacesToWorkforceToken } from '../lib/workforce-sso.mjs';
import {
  FLASH_MESSAGES,
  SPACES_UI_SCRIPT_SHA256,
  renderWorkspacesPage,
  renderCreateWorkspacePage,
  renderSettingsPage,
  renderMessagePage,
} from '../spaces/ui.mjs';
import { createSqliteSpacesStore } from '../lib/spaces-store-sqlite.mjs';
import { createFirestoreSpacesStore } from '../lib/spaces-store-firestore.mjs';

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
const WORKFORCE_URL = (process.env.SPACES_WORKFORCE_URL || 'https://crew.tenon.page').replace(/\/+$/, '');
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

// --- Small HTTP helpers -----------------------------------------------------

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  `script-src 'sha256-${SPACES_UI_SCRIPT_SHA256}'`,
  "connect-src 'self'",
  "form-action 'self'",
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
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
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

async function listMembershipsForUser(userId) {
  const memberships = await store.listUserWorkspaces(userId);
  const out = [];
  for (const m of memberships) {
    const role = normalizeMembershipRole(m.role);
    if (!role) continue;
    out.push({ ...m, role });
  }
  return out;
}

function flashFrom(url) {
  const value = url.searchParams.get('flash');
  if (value && Object.prototype.hasOwnProperty.call(FLASH_MESSAGES, value)) return value;
  return '';
}

function messagePage({ title, message, link = '/', linkLabel = 'Your workspaces', ctx = {} }) {
  return renderMessagePage({ ctx, title, message, link, linkLabel });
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

async function handleSso(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  // The token travels in the query string; never cache this response, never
  // leak it through Referer, and never log the URL (Cipher F1).
  res.setHeader('cache-control', 'no-store');
  res.setHeader('pragma', 'no-cache');
  res.setHeader('referrer-policy', 'no-referrer');
  await rateLimitLogin(req);
  const token = url.searchParams.get('token') || '';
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
  const sessionId = await createSessionForUser(user.id);
  appendSetCookie(res, sessionCookieHeader(sessionId));
  const target = safeSpacesReturnPath(url.searchParams.get('redirect_to'), '/');
  sendRedirect(res, target, 303);
}

async function handleGoogleStart(req, res, url) {
  if ((req.method || 'GET') !== 'GET') throw new HttpError(405, 'Method not allowed');
  await rateLimitLogin(req);
  try { await store.pruneOidcStates({ now: nowIso() }); } catch { /* best effort */ }
  const provider = await getOidcProvider();
  const state = await newOidcState();
  const nonce = await newOidcNonce();
  const { codeVerifier, codeChallenge } = await newPkce();
  const redirectTo = safeSpacesReturnPath(
    url.searchParams.get('redirect_to') || url.searchParams.get('next'),
    '/',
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

async function handleApi(req, res, url, seg, method) {
  const auth = await loadSessionAuth(req);
  if (!auth) {
    res.setHeader('www-authenticate', 'Bearer');
    throw new HttpError(401, 'Unauthorized', undefined, 'unauthorized');
  }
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

  if (seg.length === 2 && seg[1] === 'session') {
    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    sendJson(res, 200, {
      auth: 'session',
      user: { id: auth.user.id, email: auth.user.email, name: auth.user.name || null },
      csrf_token: auth.session.csrf_token,
    });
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
    if (isArchivedWorkspace(fromWs)) {
      throw new HttpError(409, 'Source workspace is archived', undefined, 'workspace_archived');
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
    if (isArchivedWorkspace(fromWs)) {
      throw new HttpError(409, 'Source workspace is archived', undefined, 'workspace_archived');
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

  if (seg.length === 2 && seg[1] === 'workspaces') {
    if (method === 'GET' || method === 'HEAD') {
      const memberships = await listMembershipsForUser(auth.user.id);
      sendJson(res, 200, { workspaces: memberships.map(workspaceListItemOut) });
      return;
    }
    if (method === 'POST') {
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      const norm = normalizeWorkspaceCreate(body);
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
      if (isArchivedWorkspace(workspace)) {
        throw new HttpError(409, 'Workspace is archived', undefined, 'workspace_archived');
      }
      requireJsonContentType(req);
      const body = await readJsonBody(req);
      const nextName = body.name !== undefined ? body.name : workspace.name;
      const nextSlug = body.slug !== undefined ? body.slug : workspace.slug;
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
  const memberships = await listMembershipsForUser(auth.user.id);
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
  const values = { name: String(form.name ?? ''), slug: String(form.slug ?? '') };
  const meta = requestMeta(req, res);
  let created;
  try {
    const norm = normalizeWorkspaceCreate(values);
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
  sendRedirect(res, `/w/${encodeURIComponent(created.workspace.slug)}/settings?flash=created`, 303);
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
  if (!isAdminRole(member.role)) {
    sendHtml(res, 403, messagePage({
      title: 'Forbidden',
      message: 'Only workspace owners or admins can change workspace settings.',
      ctx: pageCtx(auth),
    }));
    return;
  }
  const values = { name: String(form.name ?? ''), slug: String(form.slug ?? '') };
  if (isArchivedWorkspace(workspace)) {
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
  try {
    const url = new URL(req.url, 'http://localhost');
    let seg;
    try {
      seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    } catch {
      throw new HttpError(400, 'Invalid URL encoding');
    }
    const method = req.method || 'GET';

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
    if (seg[0] === 'api') {
      await handleApi(req, res, url, seg, method);
      return;
    }

    const auth = await loadSessionAuth(req);

    if (seg.length === 0) {
      await handleHome(req, res, url, auth);
      return;
    }
    if (seg.length === 1 && seg[0] === 'new') {
      await handleNew(req, res, url, auth);
      return;
    }
    if (seg.length === 3 && seg[0] === 'w' && seg[2] === 'settings') {
      await handleSettings(req, res, url, seg, auth);
      return;
    }
    if (seg.length === 2 && seg[0] === 'w') {
      if (!auth) {
        sendRedirect(res, `/login?redirect_to=${encodeURIComponent(url.pathname)}`, 303);
        return;
      }
      const workspace = await store.resolveWorkspace(seg[1]);
      const member = workspace ? await loadMembership(workspace.id, auth.user.id) : null;
      if (!workspace || !member) {
        sendHtml(res, 404, messagePage({
          title: 'Not found',
          message: 'That workspace does not exist.',
          ctx: pageCtx(auth),
        }));
        return;
      }
      sendRedirect(res, `/w/${encodeURIComponent(workspace.slug)}/settings`, 303);
      return;
    }

    throw new HttpError(404, 'Not found');
  } catch (err) {
    if (err instanceof HttpError) {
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

export { server, store };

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
