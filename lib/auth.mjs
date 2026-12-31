// Auth primitives for Tenon (spec v2 §3): session cookies, CSRF tokens, API keys,
// redirect allowlists, and in-memory rate limiters. Pure helpers; no store or HTTP here.

import crypto from 'node:crypto';
import { sha256Hex } from './core.mjs';
import { safeSpacesReturnPath } from './spaces-sso.mjs';

// Legacy host-only session cookie. Still read (so nobody is signed out on deploy)
// and cleared on logout; new sessions use the shared cookie below.
export const SESSION_COOKIE = '__Host-tenon_session';
// Shared across tenon.page hosts (tasks.tenon.page, flows.tenon.page, ...): the
// __Host- prefix forbids a Domain attribute, so the shared cookie is __Secure-.
export const SHARED_SESSION_COOKIE = '__Secure-tenon_session';
export const SHARED_COOKIE_DOMAIN = '.tenon.page';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_TOUCH_MS = 60 * 60 * 1000;
export const API_KEY_TOUCH_MS = 60 * 1000;
export const OIDC_COOKIE = '__Host-tenon_oidc';
export const OIDC_COOKIE_TTL_SECONDS = 10 * 60;

const ALPHANUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function randomChars(len) {
  let out = '';
  for (let i = 0; i < len; i += 1) out += ALPHANUM[crypto.randomInt(0, ALPHANUM.length)];
  return out;
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// --- Session cookie ---------------------------------------------------------

export function hashSessionId(id) {
  return sha256Hex(id);
}

export function signSessionId(id, secret) {
  return crypto.createHmac('sha256', secret).update(id).digest('base64url');
}

export function buildSessionCookieValue(id, secret) {
  return `${id}.${signSessionId(id, secret)}`;
}

export function parseCookieHeader(header) {
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && !Object.prototype.hasOwnProperty.call(out, name)) out[name] = value;
  }
  return out;
}

// Returns the random session id when the signature is valid, else null.
export function verifySessionCookieValue(value, secret) {
  if (typeof value !== 'string' || !value) return null;
  const idx = value.indexOf('.');
  if (idx <= 0) return null;
  const id = value.slice(0, idx);
  const sig = value.slice(idx + 1);
  if (!id || !sig) return null;
  const expected = signSessionId(id, secret);
  if (!safeEqual(sig, expected)) return null;
  return id;
}

export function sessionCookieHeader(id, secret, {
  secure = true, maxAgeSeconds = SESSION_TTL_MS / 1000, domain = null,
} = {}) {
  const name = domain ? SHARED_SESSION_COOKIE : SESSION_COOKIE;
  const parts = [
    `${name}=${buildSessionCookieValue(id, secret)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeSeconds)}`,
  ];
  if (secure) parts.push('Secure');
  if (domain) parts.push(`Domain=${domain}`);
  return parts.join('; ');
}

export function clearSessionCookieHeader({ secure = true, domain = null } = {}) {
  const parts = [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  if (domain) {
    const shared = [
      `${SHARED_SESSION_COOKIE}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ];
    if (secure) shared.push('Secure');
    shared.push(`Domain=${domain}`);
    return [parts.join('; '), shared.join('; ')];
  }
  return parts.join('; ');
}

// --- OIDC browser binding cookie -------------------------------------------

export function oidcCookieHeader(binding, { secure = true, maxAgeSeconds = OIDC_COOKIE_TTL_SECONDS } = {}) {
  const parts = [
    `${OIDC_COOKIE}=${binding}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeSeconds)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearOidcCookieHeader({ secure = true } = {}) {
  const parts = [
    `${OIDC_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// Non-reversible log/audit tag for an email address (keyed when a secret is available).
export function emailFingerprint(email, secret = null) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized) return 'none';
  if (secret) {
    return `h:${crypto.createHmac('sha256', String(secret)).update(normalized).digest('hex').slice(0, 16)}`;
  }
  return `h:${sha256Hex(normalized).slice(0, 16)}`;
}

// --- CSRF -------------------------------------------------------------------

export function generateCsrfToken() {
  return randomToken(32);
}

export function csrfMatches(expected, supplied) {
  return safeEqual(String(expected ?? ''), String(supplied ?? ''));
}

// --- API keys ---------------------------------------------------------------

// Format: tnn_<8 random>_<32 random>. The prefix is the lookup key; only the SHA-256
// of the full key is stored.
export function generateApiKey() {
  const short = randomChars(8);
  const long = randomChars(32);
  const prefix = `tnn_${short}`;
  const key = `${prefix}_${long}`;
  return { key, prefix, keyHash: sha256Hex(key) };
}

export function hashApiKey(key) {
  return sha256Hex(key);
}

export function parseBearerToken(req) {
  const raw = req.headers?.authorization;
  if (typeof raw !== 'string') return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(raw);
  if (!m) return null;
  return m[1];
}

// --- Redirect / return allowlists -------------------------------------------

// Absolute return targets are allowed only on Tenon's own hosts, https only
// (flows.tenon.page signs in through tasks.tenon.page).
function safeAbsoluteTenonUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'tenon.page' && !host.endsWith('.tenon.page')) return null;
  if (!parsed.pathname.startsWith('/') || parsed.pathname.includes('..')) return null;
  return `${parsed.origin}${parsed.pathname}${parsed.search}`;
}

export function validateRedirectTo(value) {
  if (typeof value !== 'string') return '/';
  if (value === '/') return '/';
  if (value.includes('\\') || value.includes('..') || value.startsWith('//')) return '/';
  if (/^https:\/\//i.test(value)) return safeAbsoluteTenonUrl(value) || '/';
  if (value === '/auth/spaces') return value;
  if (value.startsWith('/auth/spaces?')) {
    let parsed;
    try { parsed = new URL(value, 'http://localhost'); } catch { return '/'; }
    if (parsed.pathname !== '/auth/spaces') return '/';
    const returnTo = safeSpacesReturnPath(parsed.searchParams.get('redirect_to'), null);
    return returnTo ? `/auth/spaces?redirect_to=${encodeURIComponent(returnTo)}` : '/auth/spaces';
  }
  if (!/^\/w\/[a-z0-9-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(value)) return '/';
  return value;
}

export function safeHostedReturnPath(value, fallback) {
  if (typeof value === 'string') {
    if (/^\/w\/[a-z0-9-]+\/?$/.test(value)) return value;
    if (/^\/w\/[a-z0-9-]+\/decisions$/.test(value)) return value;
    if (/^\/w\/[a-z0-9-]+\/goals\/[A-Za-z0-9_-]+$/.test(value)) return value;
  }
  return fallback;
}

// --- Client IP / rate limiting ----------------------------------------------

export function clientIp(req, { trustProxy = false } = {}) {
  if (trustProxy) {
    const raw = req.headers?.['x-forwarded-for'];
    if (typeof raw === 'string' && raw.trim()) {
      // Cloud Run appends the real client IP as the rightmost entry. Anything to the
      // left is client-supplied and spoofable, so only trust the last hop.
      const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

// In-memory token bucket (spec §3.5): capacity = max tokens, refilled continuously at
// max tokens per windowMs. No fixed-window boundary burst. Per process only; with Cloud
// Run max 2 instances the effective limit is ~2x nominal (pilot ops caveat).
export class TokenBucketLimiter {
  constructor({ windowMs, max, now = () => Date.now() }) {
    this.windowMs = windowMs;
    this.max = max;
    this.refillPerMs = max / windowMs;
    this.now = now;
    this.entries = new Map();
  }

  peek(key) {
    const t = this.now();
    let entry = this.entries.get(key);
    if (!entry) {
      return { allowed: true, retryAfter: 0 };
    }
    const elapsed = Math.max(0, t - entry.updatedAt);
    const tokens = Math.min(this.max, entry.tokens + elapsed * this.refillPerMs);
    if (tokens >= 1) return { allowed: true, retryAfter: 0 };
    const neededMs = (1 - tokens) / this.refillPerMs;
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(neededMs / 1000)) };
  }

  hit(key) {
    const t = this.now();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { tokens: this.max, updatedAt: t };
      this.entries.set(key, entry);
    } else {
      const elapsed = Math.max(0, t - entry.updatedAt);
      entry.tokens = Math.min(this.max, entry.tokens + elapsed * this.refillPerMs);
      entry.updatedAt = t;
    }
    if (this.entries.size > 10000) {
      const staleBefore = t - this.windowMs;
      for (const [k, v] of this.entries) {
        if (v.updatedAt < staleBefore) this.entries.delete(k);
      }
    }
    if (entry.tokens >= 1) {
      entry.tokens -= 1;
      return { allowed: true, retryAfter: 0 };
    }
    const neededMs = (1 - entry.tokens) / this.refillPerMs;
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(neededMs / 1000)) };
  }
}
