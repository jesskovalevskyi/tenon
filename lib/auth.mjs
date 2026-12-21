// Auth primitives for Tenon (spec v2 §3): session cookies, CSRF tokens, API keys,
// redirect allowlists, and in-memory rate limiters. Pure helpers; no store or HTTP here.

import crypto from 'node:crypto';
import { sha256Hex } from './core.mjs';

export const SESSION_COOKIE = '__Host-tenon_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_TOUCH_MS = 60 * 60 * 1000;
export const API_KEY_TOUCH_MS = 60 * 1000;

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

export function sessionCookieHeader(id, secret, { secure = true, maxAgeSeconds = SESSION_TTL_MS / 1000 } = {}) {
  const parts = [
    `${SESSION_COOKIE}=${buildSessionCookieValue(id, secret)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeSeconds)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookieHeader({ secure = true } = {}) {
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

export function validateRedirectTo(value) {
  if (typeof value !== 'string') return '/';
  if (value === '/') return '/';
  if (value.includes('\\') || value.includes('..') || value.startsWith('//')) return '/';
  if (!/^\/w\/[a-z0-9-]+(?:\/[A-Za-z0-9_-]+)*\/?$/.test(value)) return '/';
  return value;
}

export function safeHostedReturnPath(value, fallback) {
  if (typeof value === 'string') {
    if (/^\/w\/[a-z0-9-]+\/?$/.test(value)) return value;
    if (/^\/w\/[a-z0-9-]+\/goals\/[A-Za-z0-9_-]+$/.test(value)) return value;
  }
  return fallback;
}

// --- Client IP / rate limiting ----------------------------------------------

export function clientIp(req, { trustProxy = false } = {}) {
  if (trustProxy) {
    const raw = req.headers?.['x-forwarded-for'];
    if (typeof raw === 'string' && raw.trim()) {
      // Google's front end sets the first entry; ignore anything after it.
      return raw.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || 'unknown';
}

export class FixedWindowLimiter {
  constructor({ windowMs, max, now = () => Date.now() }) {
    this.windowMs = windowMs;
    this.max = max;
    this.now = now;
    this.entries = new Map();
  }

  hit(key) {
    const t = this.now();
    let entry = this.entries.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + this.windowMs };
      this.entries.set(key, entry);
    }
    entry.count += 1;
    if (this.entries.size > 10000) {
      for (const [k, v] of this.entries) {
        if (v.resetAt <= t) this.entries.delete(k);
      }
    }
    if (entry.count > this.max) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - t) / 1000)) };
    }
    return { allowed: true, retryAfter: 0 };
  }
}
