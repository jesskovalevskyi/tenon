// Short-lived service token from tenon.page to crew.tenon.page (PRD §10, M0 skeleton).
// Format: wf1.<base64url(json payload)>.<base64url(HMAC-SHA256("wf1.<payload>", key))>
// Claims: iss=tenon.page, aud=workforce, sub, email, name, workspace_id, workspace_slug,
// workspace_name, role, exp (unix seconds). Host-only cookie is created after verification.

import crypto from 'node:crypto';
import { safeEqual } from './auth.mjs';
import { MEMBER_ROLE_SET } from './workforce-core.mjs';

const PREFIX = 'wf1';
export const MAX_SERVICE_TOKEN_TTL_SECONDS = 300;

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sign(prefixAndPayload, key) {
  return crypto.createHmac('sha256', String(key)).update(prefixAndPayload).digest('base64url');
}

export function signWorkforceServiceToken(claims, key) {
  if (!key) throw new Error('WORKFORCE_SERVICE_TOKEN_KEY is required to sign a service token');
  const payload = { iss: 'tenon.page', aud: 'workforce', ...claims };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.iat !== 'number') {
    payload.iat = nowSeconds;
  }
  if (typeof payload.exp !== 'number') {
    payload.exp = nowSeconds + 120;
  }
  const body = `${PREFIX}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(body, key)}`;
}

export function verifyWorkforceServiceToken(token, key, { now = Date.now() } = {}) {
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
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'malformed_payload' };
  if (payload.iss !== 'tenon.page') return { ok: false, error: 'bad_issuer' };
  if (payload.aud !== 'workforce') return { ok: false, error: 'bad_audience' };
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return { ok: false, error: 'expired' };
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return { ok: false, error: 'missing_iat' };
  if (payload.iat * 1000 > now + 60_000) return { ok: false, error: 'iat_in_future' };
  if (payload.exp <= payload.iat) return { ok: false, error: 'bad_expiry' };
  if (payload.exp - payload.iat > MAX_SERVICE_TOKEN_TTL_SECONDS) return { ok: false, error: 'token_lifetime_too_long' };
  if (typeof payload.sub !== 'string' || !payload.sub) return { ok: false, error: 'missing_sub' };
  if (typeof payload.email !== 'string' || !payload.email.includes('@')) return { ok: false, error: 'missing_email' };
  if (typeof payload.workspace_id !== 'string' || !payload.workspace_id) return { ok: false, error: 'missing_workspace_id' };
  if (typeof payload.workspace_slug !== 'string' || !payload.workspace_slug) return { ok: false, error: 'missing_workspace_slug' };
  if (!MEMBER_ROLE_SET.has(payload.role)) return { ok: false, error: 'bad_role' };
  return { ok: true, claims: payload };
}

// --- Spaces -> Workforce service token (M0.2 crew transfer) ------------------
//
// Spaces authenticates its service call to POST /api/org/transfer with a short-lived
// HMAC token signed by SPACES_WORKFORCE_SERVICE_KEY (the Workforce side reads the same
// value as WORKFORCE_SPACES_SERVICE_KEY). It is separate from the tenon.page -> Workforce
// `wf1` key and from the Spaces-only `sp1` SSO key.
//
// Claims: iss=spaces, aud=workforce, actor_user_id, actor_email, from_workspace_id,
// to_workspace_id, mode (copy|move), iat, exp (<=120s). Workforce still re-reads the
// actor's membership and role from the shared members collection; the token proves the
// caller is Spaces, not that the actor is an admin.
const SPACES_SERVICE_PREFIX = 'svc1';
export const MAX_SPACES_TO_WORKFORCE_TTL_SECONDS = 120;

export function signSpacesToWorkforceToken(claims, key) {
  if (!key) throw new Error('SPACES_WORKFORCE_SERVICE_KEY is required to sign a service token');
  const payload = { iss: 'spaces', aud: 'workforce', ...claims };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.iat !== 'number') payload.iat = nowSeconds;
  if (typeof payload.exp !== 'number') payload.exp = nowSeconds + 120;
  const body = `${SPACES_SERVICE_PREFIX}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(body, key)}`;
}

export function verifySpacesToWorkforceToken(token, key, { now = Date.now() } = {}) {
  if (!key) return { ok: false, error: 'service_auth_not_configured' };
  if (typeof token !== 'string' || !token) return { ok: false, error: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== SPACES_SERVICE_PREFIX) return { ok: false, error: 'malformed_token' };
  const [, payloadB64, sig] = parts;
  const expected = sign(`${SPACES_SERVICE_PREFIX}.${payloadB64}`, key);
  if (!safeEqual(sig, expected)) return { ok: false, error: 'bad_signature' };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'malformed_payload' };
  }
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'malformed_payload' };
  if (payload.iss !== 'spaces') return { ok: false, error: 'bad_issuer' };
  if (payload.aud !== 'workforce') return { ok: false, error: 'bad_audience' };
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return { ok: false, error: 'expired' };
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return { ok: false, error: 'missing_iat' };
  if (payload.iat * 1000 > now + 60_000) return { ok: false, error: 'iat_in_future' };
  if (payload.exp <= payload.iat) return { ok: false, error: 'bad_expiry' };
  if (payload.exp - payload.iat > MAX_SPACES_TO_WORKFORCE_TTL_SECONDS) {
    return { ok: false, error: 'token_lifetime_too_long' };
  }
  if (typeof payload.actor_user_id !== 'string' || !payload.actor_user_id) {
    return { ok: false, error: 'missing_actor_user_id' };
  }
  if (typeof payload.actor_email !== 'string' || !payload.actor_email.includes('@')) {
    return { ok: false, error: 'missing_actor_email' };
  }
  if (typeof payload.from_workspace_id !== 'string' || !payload.from_workspace_id) {
    return { ok: false, error: 'missing_from_workspace_id' };
  }
  if (typeof payload.to_workspace_id !== 'string' || !payload.to_workspace_id) {
    return { ok: false, error: 'missing_to_workspace_id' };
  }
  if (payload.from_workspace_id === payload.to_workspace_id) {
    return { ok: false, error: 'same_workspace' };
  }
  if (payload.mode !== 'copy' && payload.mode !== 'move') return { ok: false, error: 'bad_mode' };
  return { ok: true, claims: payload };
}

// --- Spaces -> Workforce service token for export/purge (M0.6) --------------
//
// Same key as the svc1 transfer token (SPACES_WORKFORCE_SERVICE_KEY /
// WORKFORCE_SPACES_SERVICE_KEY), different prefix and claim shape. Used for
// GET /api/org/export and POST /api/org/purge. The actor is still re-checked
// against the shared members collection by Workforce.
//
// Claims: iss=spaces, aud=workforce, op=export|purge|public_export, actor_user_id,
// actor_email, workspace_id, purge_id (purge only), iat, exp (<=120s).
const SPACES_OP_PREFIX = 'svc2';
export const MAX_SPACES_TO_WORKFORCE_OP_TTL_SECONDS = 120;

export function signSpacesToWorkforceOpToken(claims, key) {
  if (!key) throw new Error('SPACES_WORKFORCE_SERVICE_KEY is required to sign a service token');
  const payload = { iss: 'spaces', aud: 'workforce', ...claims };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.iat !== 'number') payload.iat = nowSeconds;
  if (typeof payload.exp !== 'number') payload.exp = nowSeconds + 120;
  const body = `${SPACES_OP_PREFIX}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(body, key)}`;
}

export function verifySpacesToWorkforceOpToken(token, key, { now = Date.now() } = {}) {
  if (!key) return { ok: false, error: 'service_auth_not_configured' };
  if (typeof token !== 'string' || !token) return { ok: false, error: 'missing_token' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== SPACES_OP_PREFIX) return { ok: false, error: 'malformed_token' };
  const [, payloadB64, sig] = parts;
  const expected = sign(`${SPACES_OP_PREFIX}.${payloadB64}`, key);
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
  if (payload.aud !== 'workforce') return { ok: false, error: 'bad_audience' };
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) return { ok: false, error: 'expired' };
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) return { ok: false, error: 'missing_iat' };
  if (payload.iat * 1000 > now + 60_000) return { ok: false, error: 'iat_in_future' };
  if (payload.exp <= payload.iat) return { ok: false, error: 'bad_expiry' };
  if (payload.exp - payload.iat > MAX_SPACES_TO_WORKFORCE_OP_TTL_SECONDS) {
    return { ok: false, error: 'token_lifetime_too_long' };
  }
  if (payload.op !== 'export' && payload.op !== 'purge' && payload.op !== 'public_export') {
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
