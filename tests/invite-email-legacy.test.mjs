// Route test for the legacy tenon POST /w/:slug/invites path with a mocked
// Resend fetch (no network, no real key).
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'invite-email-legacy-'));
const fake = createFakeOidc();

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.RESEND_API_KEY = 're_legacy_test_key';
delete process.env.RESEND_FROM;
delete process.env.RESEND_WEBHOOK_SECRET;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const realFetch = globalThis.fetch.bind(globalThis);

let resendCalls = [];
let resendResponder = async () => new Response(JSON.stringify({ id: 're_legacy_1' }), {
  status: 200, headers: { 'content-type': 'application/json' },
});
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input?.url;
  if (url === 'https://api.resend.com/emails') {
    resendCalls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return resendResponder(input, init);
  }
  return realFetch(input, init);
};

after(async () => {
  globalThis.fetch = realFetch;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  resendCalls = [];
  resendResponder = async () => new Response(JSON.stringify({ id: 're_legacy_1' }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  process.env.RESEND_API_KEY = 're_legacy_test_key';
});

async function req(method, pathname, { cookie, headers = {}, form, json } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await realFetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: parsed,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected a hidden _csrf field in the page');
  return m[1];
}

async function login(email, { sub, name } = {}) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent('/')}`);
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'OIDC cookie must be set');
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const callback = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(callback.status, 303, callback.text);
  const cookie = cookiePairFrom(callback);
  assert.ok(cookie, 'session cookie must be set');
  return cookie;
}

await store.createWorkspace({
  id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});
const aliceCookie = await login('alice@example.com', { sub: 'sub_alice' });

test('legacy POST /w/:slug/invites sends email and audits invite.email_sent', async () => {
  const page = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  const csrf = csrfFrom(page.text);

  const created = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'legacy-invitee@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(created.status, 303, created.text);
  assert.match(created.location, /^\/w\/acme\/invites\?created=/);

  assert.equal(resendCalls.length, 1);
  const call = resendCalls[0];
  assert.equal(call.init.headers.authorization, 'Bearer re_legacy_test_key');
  assert.equal(call.body.from, 'Tenon <invites@tenon.page>');
  assert.deepEqual(call.body.to, ['legacy-invitee@example.com']);
  assert.equal(call.body.subject, "You're invited to Acme on Tenon");
  assert.ok(call.body.text.includes('http://tenon.test/'), 'uses SITE_URL sign-in link');

  const invite = (await store.listInvites('ws_acme')).find((i) => i.email === 'legacy-invitee@example.com');
  assert.ok(invite);
  const sent = (await store.listAuditEvents('ws_acme', { limit: 200 }))
    .find((r) => r.action === 'invite.email_sent' && r.target === invite.id);
  assert.ok(sent, 'invite.email_sent audit row exists');
  assert.equal(sent.metadata.provider, 'resend');
  assert.equal(sent.metadata.provider_id, 're_legacy_1');
  assert.equal(sent.metadata.invite_id, invite.id);
  assert.ok(!JSON.stringify(sent).includes('legacy-invitee@example.com'));

  // Copy-link fallback still present, and the note says the invitee was emailed.
  const after = await req('GET', created.location, { cookie: aliceCookie });
  assert.equal(after.status, 200, after.text);
  assert.match(after.text, /<strong>We emailed the invitee a sign-in link\.<\/strong>/);
  assert.doesNotMatch(after.text, /No email is sent automatically\./);
  assert.ok(after.text.includes('href="http://tenon.test/"'));
  assert.ok(after.text.includes('mailto:legacy-invitee@example.com?subject='), 'mailto fallback still present');
});

test('legacy send failure still creates invite and audits invite.email_failed', async () => {
  resendResponder = async () => new Response(JSON.stringify({ name: 'server_error', message: 'down' }), {
    status: 500, headers: { 'content-type': 'application/json' },
  });
  const page = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const created = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'legacy-fail@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(created.status, 303, created.text);
  const invite = (await store.listInvites('ws_acme')).find((i) => i.email === 'legacy-fail@example.com');
  assert.ok(invite, 'invite still created');
  const failed = (await store.listAuditEvents('ws_acme', { limit: 200 }))
    .find((r) => r.action === 'invite.email_failed' && r.target === invite.id);
  assert.ok(failed, 'invite.email_failed audit row exists');
  assert.equal(failed.metadata.status, 500);
  assert.equal(failed.metadata.code, 'server_error');
});

test('legacy invite without RESEND_API_KEY skips sending', async () => {
  delete process.env.RESEND_API_KEY;
  const page = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const created = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'legacy-nokey@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(created.status, 303, created.text);
  assert.equal(resendCalls.length, 0);
});

test('legacy POST /w/:slug/invites is rate limited at 20/min without calling Resend', async () => {
  await store.createWorkspace({
    id: 'ws_rate', name: 'Rate', slug: 'rate', ownerEmail: 'rate@example.com',
    createdBy: 'cli', now: new Date().toISOString(),
  });
  const rateCookie = await login('rate@example.com', { sub: 'sub_rate' });
  const page = await req('GET', '/w/rate/invites', { cookie: rateCookie });
  assert.equal(page.status, 200, page.text);
  const csrf = csrfFrom(page.text);

  for (let i = 1; i <= 20; i += 1) {
    const created = await req('POST', '/w/rate/invites', {
      cookie: rateCookie,
      form: { email: `rate-${i}@example.com`, role: 'member', _csrf: csrf },
    });
    assert.equal(created.status, 303, `create ${i}: ${created.text}`);
  }
  assert.equal(resendCalls.length, 20, 'first 20 invites each send one email');

  const rejected = await req('POST', '/w/rate/invites', {
    cookie: rateCookie,
    form: { email: 'rate-21@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(rejected.status, 429, rejected.text);
  assert.ok(Number(rejected.headers.get('retry-after')) > 0, 'retry-after header is set');
  assert.equal(rejected.json.code, 'rate_limited');
  assert.equal(resendCalls.length, 20, '21st invite must not call Resend');
  const invites = await store.listInvites('ws_rate');
  assert.equal(invites.some((i) => i.email === 'rate-21@example.com'), false, '21st invite not created');
});
