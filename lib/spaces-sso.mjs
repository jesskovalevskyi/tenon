// Short-lived service token from tenon.page to spaces.tenon.page (outline §6, M0.1).
// Format: sp1.<base64url(json payload)>.<base64url(HMAC-SHA256("sp1.<payload>", key))>
// Claims: iss=tenon.page, aud=spaces, sub, email, name, jti, iat, exp (unix seconds).
// Deliberately no workspace_id / role / slug: Spaces resolves membership itself from
// the shared workspace tree. tenon.page and Spaces share a Spaces-only key
// (SPACES_SSO_KEY); WORKFORCE_SERVICE_TOKEN_KEY must never be reused and a wf1 token
// fails the prefix/audience checks.
//
// jti is single-use: Spaces consumes it atomically in its store before creating a
// session, so a captured URL cannot be replayed.

import crypto from 'node:crypto';

const PREFIX = 'sp1';

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
export const MAX_SPACES_TOKEN_TTL_SECONDS = 120;

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sign(prefixAndPayload, key) {
  return crypto.createHmac('sha256', String(key)).update(prefixAndPayload).digest('base64url');
}

export function generateSpacesSsoKey() {
  return crypto.randomBytes(32).toString('base64url');
}

export function signSpacesServiceToken(claims, key) {
  if (!key) throw new Error('SPACES_SSO_KEY is required to sign a Spaces service token');
  const payload = { iss: 'tenon.page', aud: 'spaces', ...claims };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.iat !== 'number') payload.iat = nowSeconds;
  if (typeof payload.exp !== 'number') payload.exp = nowSeconds + MAX_SPACES_TOKEN_TTL_SECONDS;
  if (typeof payload.jti !== 'string' || !payload.jti) payload.jti = crypto.randomBytes(16).toString('base64url');
  const body = `${PREFIX}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(body, key)}`;
}

export function verifySpacesServiceToken(token, key, { now = Date.now() } = {}) {
  if (!key) return { ok: false, error: 'sso_not_configured' };
  if (typeof token !== 'string' || !token) return { ok: false, error: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, error: 'malformed_token' };
  const [, payloadB64, sig] = parts;
  const expected = sign(`${PREFIX}.${payloadB64}`, key);
  if (!safeEqual(sig, expected)) return { ok: false, error: 'bad_signature' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'malformed_payload' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'malformed_payload' };
  }
  if (payload.iss !== 'tenon.page') return { ok: false, error: 'bad_issuer' };
  if (payload.aud !== 'spaces') return { ok: false, error: 'bad_audience' };
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return { ok: false, error: 'expired' };
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return { ok: false, error: 'missing_iat' };
  if (payload.iat * 1000 > now + 60_000) return { ok: false, error: 'iat_in_future' };
  if (payload.exp <= payload.iat) return { ok: false, error: 'bad_expiry' };
  if (payload.exp - payload.iat > MAX_SPACES_TOKEN_TTL_SECONDS) {
    return { ok: false, error: 'token_lifetime_too_long' };
  }
  const allowed = new Set(['iss', 'aud', 'sub', 'email', 'name', 'jti', 'iat', 'exp']);
  for (const keyName of Object.keys(payload)) {
    if (!allowed.has(keyName)) return { ok: false, error: 'unexpected_claims' };
  }
  if (typeof payload.sub !== 'string' || !payload.sub) return { ok: false, error: 'missing_sub' };
  if (typeof payload.email !== 'string' || !payload.email.includes('@')) {
    return { ok: false, error: 'missing_email' };
  }
  if (payload.name !== null && payload.name !== undefined && typeof payload.name !== 'string') {
    return { ok: false, error: 'bad_name' };
  }
  if (typeof payload.jti !== 'string' || !payload.jti || payload.jti.length > 200) {
    return { ok: false, error: 'missing_jti' };
  }
  return {
    ok: true,
    claims: {
      sub: payload.sub,
      email: payload.email.trim().toLowerCase(),
      name: payload.name ?? null,
      jti: payload.jti,
      exp: payload.exp,
    },
  };
}

// Spaces-local return paths only. No protocol-relative paths, backslashes, dot
// segments or arbitrary routes; used for both the tenon handoff and /login.
export function safeSpacesReturnPath(value, fallback = '/') {
  if (typeof value !== 'string' || !value) return fallback;
  if (value === '/') return '/';
  if (value.length > 512) return fallback;
  if (value.includes('\\') || value.includes('..') || value.includes('\0') || value.startsWith('//')) {
    return fallback;
  }
  if (!/^\/(?:new|w\/[a-z0-9-]+(?:\/[A-Za-z0-9_-]+)*)\/?$/.test(value)) return fallback;
  return value;
}

// --- Spaces -> tenon.page service token (M0.6 purge/export) -----------------
//
// Spaces calls tenon.page's service endpoints (purge, export) with a short-lived
// HMAC token signed by the existing tenon<->Spaces key (SPACES_SSO_KEY). It is a
// different prefix/audience from the tenon->Spaces sp1 handoff token, so a sp1
// token can never be replayed at tenon and vice versa.
//
// Claims: iss=spaces, aud=tenon, op=purge|export|keys, actor_user_id,
// actor_email, workspace_id, purge_id (purge only), iat, exp (<=120s).
const SPACES_TO_TENON_PREFIX = 'sp2';
export const MAX_SPACES_TO_TENON_TTL_SECONDS = 120;

export function signSpacesToTenonToken(claims, key) {
  if (!key) throw new Error('SPACES_SSO_KEY is required to sign a Spaces service token');
  const payload = { iss: 'spaces', aud: 'tenon', ...claims };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.iat !== 'number') payload.iat = nowSeconds;
  if (typeof payload.exp !== 'number') payload.exp = nowSeconds + 120;
  const body = `${SPACES_TO_TENON_PREFIX}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(body, key)}`;
}

export function verifySpacesToTenonToken(token, key, { now = Date.now() } = {}) {
  if (!key) return { ok: false, error: 'service_auth_not_configured' };
  if (typeof token !== 'string' || !token) return { ok: false, error: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== SPACES_TO_TENON_PREFIX) {
    return { ok: false, error: 'malformed_token' };
  }
  const [, payloadB64, sig] = parts;
  const expected = sign(`${SPACES_TO_TENON_PREFIX}.${payloadB64}`, key);
  if (!safeEqual(sig, expected)) return { ok: false, error: 'bad_signature' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'malformed_payload' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'malformed_payload' };
  }
  if (payload.iss !== 'spaces') return { ok: false, error: 'bad_issuer' };
  if (payload.aud !== 'tenon') return { ok: false, error: 'bad_audience' };
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return { ok: false, error: 'expired' };
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return { ok: false, error: 'missing_iat' };
  if (payload.iat * 1000 > now + 60_000) return { ok: false, error: 'iat_in_future' };
  if (payload.exp <= payload.iat) return { ok: false, error: 'bad_expiry' };
  if (payload.exp - payload.iat > MAX_SPACES_TO_TENON_TTL_SECONDS) {
    return { ok: false, error: 'token_lifetime_too_long' };
  }
  if (payload.op !== 'purge' && payload.op !== 'export' && payload.op !== 'keys') {
    return { ok: false, error: 'bad_op' };
  }
  if (typeof payload.actor_user_id !== 'string' || !payload.actor_user_id) {
    return { ok: false, error: 'missing_actor_user_id' };
  }
  if (typeof payload.actor_email !== 'string' || !payload.actor_email.includes('@')) {
    return { ok: false, error: 'missing_actor_email' };
  }
  if (typeof payload.workspace_id !== 'string' || !payload.workspace_id) {
    return { ok: false, error: 'missing_workspace_id' };
  }
  const allowed = new Set([
    'iss', 'aud', 'op', 'actor_user_id', 'actor_email', 'workspace_id', 'purge_id', 'iat', 'exp',
  ]);
  for (const keyName of Object.keys(payload)) {
    if (!allowed.has(keyName)) return { ok: false, error: 'unexpected_claims' };
  }
  if (payload.op === 'purge') {
    if (typeof payload.purge_id !== 'string' || !payload.purge_id) return { ok: false, error: 'missing_purge_id' };
  }
  return { ok: true, claims: payload };
}

// --- tenon.page -> Spaces service token (public crew import) ----------------
//
// The Tenon MCP server imports the public crew by calling Spaces, which owns
// the public-crew copy flow and the Workforce service key. Signed by the same
// tenon<->Spaces key (SPACES_SSO_KEY) but a distinct prefix/audience/op so an
// sp1 login-handoff token or an sp2 purge/export token can never be replayed
// here. Spaces still re-checks the actor's owner/admin membership in the target
// workspace before copying.
//
// Claims: iss=tenon.page, aud=spaces, op=import_public_crew, actor_user_id,
// actor_email, workspace_id, iat, exp (<=120s).
const TENON_TO_SPACES_SERVICE_PREFIX = 'sp3';
export const MAX_TENON_TO_SPACES_SERVICE_TTL_SECONDS = 120;

export function signTenonToSpacesServiceToken(claims, key) {
  if (!key) throw new Error('SPACES_SSO_KEY is required to sign a Spaces service token');
  const payload = { iss: 'tenon.page', aud: 'spaces', ...claims };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.iat !== 'number') payload.iat = nowSeconds;
  if (typeof payload.exp !== 'number') payload.exp = nowSeconds + MAX_TENON_TO_SPACES_SERVICE_TTL_SECONDS;
  const body = `${TENON_TO_SPACES_SERVICE_PREFIX}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(body, key)}`;
}

export function verifyTenonToSpacesServiceToken(token, key, { now = Date.now() } = {}) {
  if (!key) return { ok: false, error: 'service_auth_not_configured' };
  if (typeof token !== 'string' || !token) return { ok: false, error: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TENON_TO_SPACES_SERVICE_PREFIX) {
    return { ok: false, error: 'malformed_token' };
  }
  const [, payloadB64, sig] = parts;
  const expected = sign(`${TENON_TO_SPACES_SERVICE_PREFIX}.${payloadB64}`, key);
  if (!safeEqual(sig, expected)) return { ok: false, error: 'bad_signature' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'malformed_payload' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'malformed_payload' };
  }
  if (payload.iss !== 'tenon.page') return { ok: false, error: 'bad_issuer' };
  if (payload.aud !== 'spaces') return { ok: false, error: 'bad_audience' };
  if (payload.op !== 'import_public_crew') return { ok: false, error: 'bad_op' };
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return { ok: false, error: 'expired' };
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return { ok: false, error: 'missing_iat' };
  if (payload.iat * 1000 > now + 60_000) return { ok: false, error: 'iat_in_future' };
  if (payload.exp <= payload.iat) return { ok: false, error: 'bad_expiry' };
  if (payload.exp - payload.iat > MAX_TENON_TO_SPACES_SERVICE_TTL_SECONDS) {
    return { ok: false, error: 'token_lifetime_too_long' };
  }
  if (typeof payload.actor_user_id !== 'string' || !payload.actor_user_id) {
    return { ok: false, error: 'missing_actor_user_id' };
  }
  if (typeof payload.actor_email !== 'string' || !payload.actor_email.includes('@')) {
    return { ok: false, error: 'missing_actor_email' };
  }
  if (typeof payload.workspace_id !== 'string' || !payload.workspace_id) {
    return { ok: false, error: 'missing_workspace_id' };
  }
  const allowed = new Set([
    'iss', 'aud', 'op', 'actor_user_id', 'actor_email', 'workspace_id', 'iat', 'exp',
  ]);
  for (const keyName of Object.keys(payload)) {
    if (!allowed.has(keyName)) return { ok: false, error: 'unexpected_claims' };
  }
  return { ok: true, claims: payload };
}
