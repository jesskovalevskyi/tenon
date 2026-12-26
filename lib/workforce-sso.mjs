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
