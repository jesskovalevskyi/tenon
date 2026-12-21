import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SESSION_COOKIE,
  buildSessionCookieValue,
  verifySessionCookieValue,
  sessionCookieHeader,
  clearSessionCookieHeader,
  parseCookieHeader,
  generateCsrfToken,
  csrfMatches,
  generateApiKey,
  hashApiKey,
  parseBearerToken,
  validateRedirectTo,
  safeHostedReturnPath,
  TokenBucketLimiter,
  hashSessionId,
} from '../lib/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('session cookie signing, verification, and flags', () => {
  const secret = 'test-secret-0123456789abcdef0123456789abcdef';
  const id = 'abc123';
  const value = buildSessionCookieValue(id, secret);
  assert.equal(verifySessionCookieValue(value, secret), id);
  assert.equal(verifySessionCookieValue(value, 'wrong-secret'), null);
  assert.equal(verifySessionCookieValue(`${value}x`, secret), null);
  assert.equal(verifySessionCookieValue('not-a-cookie', secret), null);

  const header = sessionCookieHeader(id, secret);
  assert.match(header, new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Path=\//);
  assert.match(header, /Max-Age=604800/);
  const parsed = parseCookieHeader(header.split(';').slice(0, 1).join(';'));
  assert.equal(verifySessionCookieValue(parsed[SESSION_COOKIE], secret), id);

  const cleared = clearSessionCookieHeader();
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /HttpOnly/);
  assert.match(cleared, /Secure/);
  assert.equal(hashSessionId(id).length, 64);
});

test('CSRF tokens compare in constant time and reject missing/wrong values', () => {
  const token = generateCsrfToken();
  assert.equal(csrfMatches(token, token), true);
  assert.equal(csrfMatches(token, `${token}x`), false);
  assert.equal(csrfMatches(token, ''), false);
  assert.equal(csrfMatches(token, undefined), false);
  assert.notEqual(generateCsrfToken(), token);
});

test('API keys use tnn_<8>_<32>, store only the hash, and parse bearer headers', () => {
  const { key, prefix, keyHash } = generateApiKey();
  assert.match(key, /^tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}$/);
  assert.equal(prefix, key.slice(0, 12));
  assert.equal(keyHash, hashApiKey(key));
  assert.equal(keyHash.length, 64);
  assert.notEqual(generateApiKey().key, key);
  assert.equal(parseBearerToken({ headers: { authorization: `Bearer ${key}` } }), key);
  assert.equal(parseBearerToken({ headers: { authorization: 'bearer abc' } }), 'abc');
  assert.equal(parseBearerToken({ headers: { authorization: 'Basic abc' } }), null);
  assert.equal(parseBearerToken({ headers: {} }), null);
});

test('redirect and hosted return allowlists reject external and traversal targets', () => {
  assert.equal(validateRedirectTo('/'), '/');
  assert.equal(validateRedirectTo('/w/acme/'), '/w/acme/');
  assert.equal(validateRedirectTo('/w/acme/goals/g1'), '/w/acme/goals/g1');
  assert.equal(validateRedirectTo('https://evil.example/'), '/');
  assert.equal(validateRedirectTo('//evil.example/w/acme/'), '/');
  assert.equal(validateRedirectTo('/w/acme/../../etc'), '/');
  assert.equal(validateRedirectTo('/w/ACME/'), '/');
  assert.equal(validateRedirectTo('/api/queue'), '/');
  assert.equal(validateRedirectTo(null), '/');

  assert.equal(safeHostedReturnPath('/w/acme/', '/w/acme/'), '/w/acme/');
  assert.equal(safeHostedReturnPath('/w/acme/goals/g_1', '/w/acme/'), '/w/acme/goals/g_1');
  assert.equal(safeHostedReturnPath('/goals/g1', '/w/acme/'), '/w/acme/');
  assert.equal(safeHostedReturnPath('https://evil.example/', '/w/acme/'), '/w/acme/');
  assert.equal(safeHostedReturnPath('/w/acme/settings/keys', '/w/acme/'), '/w/acme/');
});

test('token bucket limiter allows max burst, refills continuously, reports Retry-After', () => {
  let now = 1_000_000;
  const limiter = new TokenBucketLimiter({ windowMs: 60_000, max: 3, now: () => now });
  assert.equal(limiter.hit('a').allowed, true);
  assert.equal(limiter.hit('a').allowed, true);
  assert.equal(limiter.hit('a').allowed, true);
  const blocked = limiter.hit('a');
  assert.equal(blocked.allowed, false);
  // 3 tokens per 60s = one token every 20s.
  assert.ok(blocked.retryAfter >= 1 && blocked.retryAfter <= 20);
  assert.equal(limiter.hit('b').allowed, true);
  // Continuous refill: one token after 20s, not a full window reset.
  now += 20_000;
  assert.equal(limiter.hit('a').allowed, true);
  assert.equal(limiter.hit('a').allowed, false);
  now += 60_000;
  assert.equal(limiter.hit('a').allowed, true);
});

test('server refuses TENON_AUTH=google when required env is missing', () => {
  const env = { ...process.env, TENON_AUTH: 'google', TENON_STORE: 'sqlite', TASKS_DB: path.join(ROOT, '.tmp-never.sqlite') };
  for (const key of [
    'TENON_GOOGLE_CLIENT_ID', 'TENON_GOOGLE_CLIENT_SECRET', 'TENON_SESSION_SECRET', 'TENON_PUBLIC_URL',
  ]) delete env[key];
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server.mjs')"], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 15_000,
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /TENON_AUTH=google requires/);
  assert.match(res.stderr, /TENON_GOOGLE_CLIENT_ID/);
  assert.match(res.stderr, /TENON_SESSION_SECRET/);
});

test('admin CLI create-invite adds a pending invite to an existing workspace', async () => {
  const { createSqliteStore } = await import('../lib/store-sqlite.mjs');
  const { runCreateInvite, validateCreateInviteArgs } = await import('../scripts/admin.mjs');
  const tmp = path.join(ROOT, `.tmp-invite-${Date.now()}.sqlite`);
  const store = createSqliteStore({ dbPath: tmp });
  await store.init();
  try {
    const created = await store.createWorkspace({
      id: 'ws_cli', name: 'CLI Co', slug: 'cli-co', ownerEmail: 'owner@example.com',
      createdBy: 'cli', now: new Date().toISOString(),
    });
    assert.ok(created.invite);
    const result = await runCreateInvite(store, {
      workspace: 'cli-co', email: 'Member@Example.com', role: 'member',
    });
    assert.equal(result.workspace.id, 'ws_cli');
    assert.equal(result.invite.email, 'member@example.com');
    assert.equal(result.invite.role, 'member');
    assert.equal(result.invite.accepted_at, null);
    assert.throws(() => validateCreateInviteArgs({ workspace: 'cli-co', email: 'nope' }), /valid email/);
    assert.throws(() => validateCreateInviteArgs({ workspace: 'cli-co', email: 'a@b.co', role: 'admin' }), /owner or member/);
    assert.throws(() => validateCreateInviteArgs({ email: 'a@b.co' }), /--workspace is required/);
  } finally {
    await store.close();
    const fs = await import('node:fs');
    fs.rmSync(tmp, { force: true });
  }
});
