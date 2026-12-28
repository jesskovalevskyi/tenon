// Security S3/S4 batch: OIDC binding helpers, trusted client IP, invite expiry,
// OIDC state prune, append-only audit trail, key identity docs, Dockerfile hygiene.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeFirestore } from './helpers/fake-firestore.mjs';
import { createFirestoreStore } from '../lib/store-firestore.mjs';
import { createSqliteStore } from '../lib/store-sqlite.mjs';
import {
  clientIp,
  TokenBucketLimiter,
  oidcCookieHeader,
  clearOidcCookieHeader,
  emailFingerprint,
  OIDC_COOKIE,
} from '../lib/auth.mjs';
import { inviteExpiresAt, inviteIsExpired, INVITE_TTL_MS } from '../lib/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('clientIp trusts only the rightmost X-Forwarded-For hop when proxy trust is on', () => {
  const req = {
    headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.1, 203.0.113.9' },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.equal(clientIp(req, { trustProxy: true }), '203.0.113.9');
  assert.equal(clientIp(req, { trustProxy: false }), '127.0.0.1');
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.4' }, socket: {} }, { trustProxy: true }), '203.0.113.4');
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '10.1.2.3' } }, { trustProxy: true }), '10.1.2.3');
});

test('OIDC binding cookie flags and non-reversible email fingerprint', () => {
  const header = oidcCookieHeader('binding-value');
  assert.match(header, new RegExp(`^${OIDC_COOKIE}=binding-value`));
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /Path=\//);
  assert.match(header, /Max-Age=600/);
  const cleared = clearOidcCookieHeader();
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /HttpOnly/);
  assert.match(cleared, /Secure/);

  const secret = 'test-session-secret-0123456789abcdef';
  const tag = emailFingerprint('Eve@Example.com', secret);
  assert.match(tag, /^h:[0-9a-f]{16}$/);
  assert.equal(tag, emailFingerprint(' eve@example.com ', secret));
  assert.notEqual(tag, emailFingerprint('eve@example.com', 'other-secret'));
  assert.ok(!tag.includes('eve@example.com'));
});

test('TokenBucketLimiter.peek does not consume tokens', () => {
  let now = 1_000_000;
  const limiter = new TokenBucketLimiter({ windowMs: 60_000, max: 2, now: () => now });
  assert.equal(limiter.peek('a').allowed, true);
  assert.equal(limiter.peek('a').allowed, true);
  assert.equal(limiter.hit('a').allowed, true);
  assert.equal(limiter.hit('a').allowed, true);
  assert.equal(limiter.peek('a').allowed, false);
  assert.equal(limiter.hit('a').allowed, false);
});

test('invite expiry helpers: 14-day default, missing/expired fail closed', () => {
  const t0 = '2026-01-01T00:00:00.000Z';
  const exp = inviteExpiresAt(t0);
  assert.equal(Date.parse(exp) - Date.parse(t0), INVITE_TTL_MS);
  assert.equal(inviteIsExpired({ expires_at: exp }, t0), false);
  assert.equal(inviteIsExpired({ expires_at: exp }, exp), true);
  assert.equal(inviteIsExpired({}, t0), true, 'legacy invite without expires_at is expired');
  assert.equal(inviteIsExpired({ expires_at: exp, expired_at: t0 }, t0), true);
});

async function assertStoreSecurityContract(label, store) {
  const now = '2026-01-01T00:00:00.000Z';
  const later = '2026-01-20T00:00:00.000Z';
  const muchLater = '2026-03-01T00:00:00.000Z';
  const wid = 'ws_sec';
  await store.createWorkspace({ id: wid, name: 'Sec', slug: 'sec', createdBy: 'cli', now });

  // Invite expiry.
  const inv = await store.createInvite(wid, {
    id: 'inv_exp', email: 'late@example.com', role: 'member', invitedBy: 'owner@example.com', now,
  });
  assert.equal(inv.expires_at, inviteExpiresAt(now), `${label}: invite expires_at`);
  assert.equal((await store.listPendingInvitesByEmail('late@example.com', { now })).length, 1, `${label}: pending at creation`);
  assert.equal((await store.listPendingInvitesByEmail('late@example.com', { now: later })).length, 0, `${label}: not pending after expiry`);
  await assert.rejects(
    async () => store.claimInvite(wid, 'inv_exp', { userId: 'usr_late', email: 'late@example.com', now: later }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'invite_expired');
      return true;
    },
    `${label}: expired claim rejected`
  );
  const fresh = await store.createInvite(wid, {
    id: 'inv_fresh', email: 'late@example.com', role: 'member', invitedBy: 'owner@example.com', now: later,
  });
  assert.equal(fresh.expires_at, inviteExpiresAt(later), `${label}: fresh invite after expiry`);
  const pruned = await store.pruneExpiredInvites({ now: muchLater });
  assert.ok(pruned.expired >= 1, `${label}: prune expired invites`);
  const invites = await store.listInvites(wid);
  const oldInv = invites.find((i) => i.id === 'inv_exp');
  const freshInv = invites.find((i) => i.id === 'inv_fresh');
  assert.ok(oldInv.expired_at, `${label}: old invite marked expired`);
  assert.ok(freshInv.expired_at, `${label}: fresh invite pruned later`);

  // OIDC state browser binding + prune.
  await store.createOidcState({
    stateHash: 'state_active', nonce: 'n1', codeVerifier: 'v1', redirectTo: '/',
    bindingHash: 'binding_hash_1', createdAt: now,
    expiresAt: new Date(Date.parse(now) + 10 * 60 * 1000).toISOString(),
  });
  const consumed = await store.consumeOidcState('state_active', { now });
  assert.ok(consumed, `${label}: state consumed once`);
  assert.equal(consumed.binding_hash, 'binding_hash_1', `${label}: binding hash returned`);
  assert.equal(await store.consumeOidcState('state_active', { now }), null, `${label}: state is single-use`);
  await store.createOidcState({
    stateHash: 'state_expired', nonce: 'n2', codeVerifier: 'v2', redirectTo: '/',
    bindingHash: 'binding_hash_2', createdAt: now, expiresAt: '2025-12-31T23:59:00.000Z',
  });
  assert.equal(await store.consumeOidcState('state_expired', { now }), null, `${label}: expired state rejected`);
  await store.createOidcState({
    stateHash: 'state_keep', nonce: 'n3', codeVerifier: 'v3', redirectTo: '/',
    bindingHash: 'binding_hash_3', createdAt: now,
    expiresAt: new Date(Date.parse(now) + 10 * 60 * 1000).toISOString(),
  });
  const oidcPruned = await store.pruneOidcStates({ now });
  assert.ok(oidcPruned.removed >= 1, `${label}: prunes expired states`);
  // The still-valid unused state survives until expiry/use.
  assert.ok(await store.consumeOidcState('state_keep', { now }), `${label}: live state kept`);

  // Append-only audit trail.
  const ev1 = await store.appendAuditEvent({
    workspaceId: wid, actor: 'owner@example.com', action: 'key.create', target: 'key_1',
    ip: '203.0.113.9', requestId: 'req_1', metadata: { prefix: 'tnn_abcdefgh' }, now,
  });
  await store.appendAuditEvent({
    workspaceId: null, actor: null, action: 'auth.login_denied', target: 'email:h:1234567890abcdef',
    ip: '203.0.113.10', requestId: 'req_2', metadata: { reason: 'not_invited' }, now,
  });
  assert.ok(ev1.id);
  const byWorkspace = await store.listAuditEvents(wid);
  assert.equal(byWorkspace.length, 1, `${label}: workspace audit filter`);
  assert.equal(byWorkspace[0].action, 'key.create');
  assert.deepEqual(byWorkspace[0].metadata, { prefix: 'tnn_abcdefgh' });
  const all = await store.listAuditEvents(null, { limit: 10 });
  assert.ok(all.some((e) => e.action === 'auth.login_denied'));
  assert.equal(store.updateAuditEvent, undefined, `${label}: no audit update API`);
  assert.equal(store.deleteAuditEvent, undefined, `${label}: no audit delete API`);
}

test('SQLite store: invite expiry, OIDC binding/prune, append-only audit', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-sec-'));
  const store = createSqliteStore({ dbPath: path.join(tmp, 'tasks.sqlite') });
  try {
    await store.init();
    await assertStoreSecurityContract('sqlite', store);
  } finally {
    await store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Firestore store (fake): invite expiry, OIDC binding/prune, append-only audit', async () => {
  const fake = new FakeFirestore();
  const store = await createFirestoreStore({ client: fake });
  try {
    await store.init();
    await assertStoreSecurityContract('firestore', store);
  } finally {
    await store.close();
  }
});

test('Dockerfile pins base digest, drops scripts, installs without lifecycle scripts', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /FROM node:24-alpine@sha256:[0-9a-f]{64}/);
  assert.doesNotMatch(dockerfile, /COPY\s+scripts/);
  assert.match(dockerfile, /npm ci --omit=dev --ignore-scripts/);
  const dockerignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  // scripts/ is excluded from the main image by omission from its Dockerfile, not by
  // .dockerignore: Dockerfile.workforce copies only the seed script for local seeding.
  assert.doesNotMatch(dockerignore, /^scripts\/?$/m);
  const workforceDockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile.workforce'), 'utf8');
  assert.match(workforceDockerfile, /^COPY\s+scripts\/seed-workforce\.mjs\s+\.\/scripts\/seed-workforce\.mjs\s*$/m);
  assert.doesNotMatch(workforceDockerfile, /^COPY\s+scripts\s+\.\/scripts\s*$/m);
  const securityDoc = fs.readFileSync(path.join(ROOT, 'docs/security.md'), 'utf8');
  assert.doesNotMatch(securityDoc, /excluded from the build context/i);
  assert.match(securityDoc, /scripts\/seed-workforce\.mjs/);
  assert.match(securityDoc, /npm audit --omit=dev/);
  assert.match(securityDoc, /0 known/);
  assert.match(securityDoc, /tenon-session-secret/);
  assert.match(securityDoc, /rotation/i);
  assert.match(securityDoc, /Referrer-Policy: same-origin/);
  assert.doesNotMatch(securityDoc, /no-referrer/i);
  assert.match(securityDoc, /Origin: null/);
  assert.match(securityDoc, /Sec-Fetch-Site: same-origin/);
  assert.match(securityDoc, /CSRF|_csrf/);
  const agentsDoc = fs.readFileSync(path.join(ROOT, 'docs/agents.md'), 'utf8');
  assert.match(agentsDoc, /key:<prefix>/);
  assert.doesNotMatch(agentsDoc, /label is recorded as the actor/i);
});
