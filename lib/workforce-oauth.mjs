// Tenon Workforce M1 — OAuth 2.1 helpers for the authenticated MCP endpoint.
// Mirrors the Context4 MCP OAuth provider (mcp/auth_provider.py, mcp/consent.py):
// DCR + PKCE + Google delegation, TTL collections and hashed tokens.
// Pure helpers only: no HTTP, no store access.

import crypto from 'node:crypto';
import { HttpError } from './core.mjs';

export const OAUTH_SCOPES = ['workforce:read', 'workforce:sync'];
export const OAUTH_SCOPE_SET = new Set(OAUTH_SCOPES);
export const OAUTH_DEFAULT_SCOPE = 'workforce:read';
export const OAUTH_WRITE_SCOPE = 'workforce:sync';

export const CLIENT_TTL_SECONDS = 30 * 24 * 3600;
export const CODE_TTL_SECONDS = 10 * 60;
export const ACCESS_TTL_SECONDS = 3600;
export const REFRESH_TTL_SECONDS = 30 * 24 * 3600;
export const SYNC_ACCESS_TTL_SECONDS = 15 * 60;
export const SYNC_REFRESH_TTL_SECONDS = 7 * 24 * 3600;
export const CONSENT_TTL_SECONDS = 10 * 60;
export const CONSENT_COOKIE = '__Host-wf_consent';

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

export function isExpired(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false;
  if (typeof expiresAt === 'number') return expiresAt * 1000 <= nowMs;
  const ms = Date.parse(String(expiresAt));
  return Number.isFinite(ms) ? ms <= nowMs : false;
}

export function ttlForScopes(scopes) {
  const list = Array.isArray(scopes) ? scopes : [];
  if (list.includes(OAUTH_WRITE_SCOPE)) {
    return { access: SYNC_ACCESS_TTL_SECONDS, refresh: SYNC_REFRESH_TTL_SECONDS };
  }
  return { access: ACCESS_TTL_SECONDS, refresh: REFRESH_TTL_SECONDS };
}

export function normalizeOAuthScopes(raw, { defaultScopes = [OAUTH_DEFAULT_SCOPE] } = {}) {
  let list;
  if (raw === undefined || raw === null || raw === '') {
    list = [...defaultScopes];
  } else if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    list = raw.trim() ? raw.trim().split(/\s+/) : [];
  } else {
    throw new HttpError(400, 'invalid_scope');
  }
  if (list.length === 0) list = [...defaultScopes];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) throw new HttpError(400, 'invalid_scope');
    const scope = item.trim();
    if (!OAUTH_SCOPE_SET.has(scope)) throw new HttpError(400, `invalid_scope: ${scope}`);
    if (!out.includes(scope)) out.push(scope);
  }
  if (out.includes(OAUTH_WRITE_SCOPE) && !out.includes(OAUTH_DEFAULT_SCOPE)) {
    out.unshift(OAUTH_DEFAULT_SCOPE);
  }
  return OAUTH_SCOPES.filter((s) => out.includes(s));
}

export function scopeString(scopes) {
  return (Array.isArray(scopes) ? scopes : []).join(' ');
}

export function tokenHasScope(token, scope) {
  const scopes = Array.isArray(token?.scopes) ? token.scopes : [];
  return scopes.includes(scope);
}

// DCR redirect allowlist: https:// or loopback only (Context4 E12).
export function validateRedirectUri(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpError(400, 'invalid_redirect_uri');
  }
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new HttpError(400, 'invalid_redirect_uri');
  }
  if (parsed.hash) throw new HttpError(400, 'invalid_redirect_uri');
  if (parsed.protocol === 'https:') return parsed.toString();
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return parsed.toString();
    }
  }
  throw new HttpError(400, 'invalid_redirect_uri: only https or loopback http is allowed');
}

export function redirectHost(uri) {
  try {
    return new URL(uri).host;
  } catch {
    return '';
  }
}

export function verifyPkce(codeVerifier, codeChallenge, method = 'S256') {
  if (typeof codeVerifier !== 'string' || !codeVerifier) return false;
  if (typeof codeChallenge !== 'string' || !codeChallenge) return false;
  if (method !== 'S256') return false;
  if (codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  const computed = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(codeChallenge, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function oauthClientOut(client) {
  if (!client) return null;
  return {
    client_id: client.client_id,
    client_name: client.client_name ?? client.client_id,
    redirect_uris: Array.isArray(client.redirect_uris) ? client.redirect_uris : [],
    grant_types: Array.isArray(client.grant_types) ? client.grant_types : ['authorization_code', 'refresh_token'],
    response_types: Array.isArray(client.response_types) ? client.response_types : ['code'],
    token_endpoint_auth_method: client.token_endpoint_auth_method || 'none',
    scope: client.scope || 'workforce:read workforce:sync',
    client_id_issued_at: client.client_id_issued_at ?? null,
  };
}

function b64url(raw) {
  return Buffer.from(raw, 'utf8').toString('base64url');
}

function unb64url(value) {
  return Buffer.from(value, 'base64url').toString('utf8');
}

export function consentSecret(env = process.env) {
  if (env.WORKFORCE_OAUTH_CONSENT_SECRET) return env.WORKFORCE_OAUTH_CONSENT_SECRET;
  const hosted = Boolean(env.K_SERVICE) || String(env.NODE_ENV || '').toLowerCase() === 'production';
  if (hosted) return null;
  return env.WORKFORCE_SESSION_SECRET || null;
}

export function makeConsentToken({ params, nonce, secret, now = nowSeconds(), ttl = CONSENT_TTL_SECONDS }) {
  if (!secret) throw new Error('consent signing secret is not configured');
  const payload = { p: params, n: nonce, iat: now, exp: now + ttl };
  const raw = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(raw).digest('base64url');
  return `${raw}.${sig}`;
}

export function verifyConsentToken({ token, secret, now = nowSeconds() }) {
  if (!secret || typeof token !== 'string') return null;
  const idx = token.lastIndexOf('.');
  if (idx <= 0) return null;
  const raw = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(unb64url(raw));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (!Number.isFinite(payload.exp) || payload.exp <= now) return null;
  return payload;
}

export function pkceChallengeFor(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function randomOpaque(bytes = 48) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
