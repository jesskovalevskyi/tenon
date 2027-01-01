// Phase 1 auth suite on SQLite with an injected fake OIDC provider (no network).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE, hashApiKey, hashSessionId, buildSessionCookieValue, generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-auth-sqlite-'));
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

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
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
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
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
  if (!raw) return null;
  return raw.split(';')[0];
}

function csrfFrom(html) {
  const m = /name="_csrf" value="([^"]+)"/.exec(html);
  assert.ok(m, 'expected a hidden _csrf field in the page');
  return m[1];
}

function assertSecurityHeaders(res, label) {
  assert.match(res.headers.get('strict-transport-security') || '', /max-age=31536000/, `${label}: HSTS`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/, `${label}: CSP default-src`);
  assert.match(csp, /frame-ancestors 'none'/, `${label}: CSP frame-ancestors`);
  assert.match(csp, /script-src 'self' 'sha256-/, `${label}: CSP hashed refresh script`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY', `${label}: X-Frame-Options`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${label}: nosniff`);
  assert.equal(res.headers.get('referrer-policy'), 'same-origin', `${label}: Referrer-Policy`);
}

function assertCspMatchesInlineScript(res, label) {
  const csp = res.headers.get('content-security-policy') || '';
  const scripts = [...res.text.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length > 0, `${label}: expected an inline refresh script`);
  for (const match of scripts) {
    const expected = crypto.createHash('sha256').update(match[1], 'utf8').digest('base64');
    assert.ok(csp.includes(`'sha256-${expected}'`), `${label}: CSP must allow the script's text content hash`);
  }
  // Guard against hashing the <script> wrapper instead of its content.
  const wrapped = /<script>[\s\S]*?<\/script>/.exec(res.text)[0];
  const wrappedHash = crypto.createHash('sha256').update(wrapped, 'utf8').digest('base64');
  assert.ok(!csp.includes(`'sha256-${wrappedHash}'`), `${label}: CSP must not hash the script tags`);
}

async function startLogin(redirectTo = '/') {
  const res = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(redirectTo)}`);
  assert.equal(res.status, 302, res.text);
  const location = res.location;
  assert.ok(location.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
  const rawOidc = res.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  return { state: stateFromAuthUrl(location), location, oidcCookie: rawOidc.split(';')[0] };
}

async function completeLogin(state, claims, { oidcCookie = null } = {}) {
  fake.setClaimsForState(state, claims);
  return req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: oidcCookie ? { cookie: oidcCookie } : {},
  });
}

async function login(email, { sub, name, redirectTo = '/', emailVerified = true } = {}) {
  const { state, oidcCookie } = await startLogin(redirectTo);
  const res = await completeLogin(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: emailVerified,
    name: name || email.split('@')[0],
  }, { oidcCookie });
  return { res, state, oidcCookie };
}

function seedTaskAndItem(ws, { taskId, itemId, title = 'Seeded task' }) {
  const now = new Date().toISOString();
  ws.createTask({
    id: taskId,
    fields: {
      title, outcome: 'Outcome', acceptance: 'Acceptance', state: 'scheduled',
      project: null, goal_id: null, owner_agent: null, next_check_at: now,
      condition: null, timeout_at: null, needs_by: null, links: '[]',
      last_checked_at: null, created_by: 'seed',
    },
    actor: 'seed',
    now,
  });
  ws.createActionItem(taskId, {
    id: itemId,
    headline: 'Pick a path',
    question: 'Which path?',
    context: null,
    options: JSON.stringify([{ key: 'fast', label: 'Fast' }]),
    kind: 'decision',
    recommendation: null,
    needs_by: null,
    if_missed: null,
    amount: null,
    links: '[]',
    dedupeKey: null,
    queue_task_id: null,
    source: 'api',
    actor: 'seed',
    now,
  });
}

// --- Fixtures ---------------------------------------------------------------

await store.createWorkspace({
  id: 'ws_acme', name: 'Acme', slug: 'acme', ownerEmail: 'alice@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_beta', name: 'Beta', slug: 'beta', ownerEmail: 'alice@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});
await store.createWorkspace({
  id: 'ws_gamma', name: 'Gamma', slug: 'gamma', ownerEmail: 'bob@example.com',
  createdBy: 'cli', now: new Date().toISOString(),
});

let aliceCookie;
let bobCookie;
let aliceSessionCookieValue;

test('anonymous requests: hosted health, login page, redirects, API 401', async () => {
  const health = await req('GET', '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(health.json, { ok: true });

  const root = await req('GET', '/');
  assert.equal(root.status, 200);
  assert.match(root.headers.get('content-type'), /text\/html/);
  assert.match(root.text, /<h1>One queue for everything blocked on you\.<\/h1>/);
  assert.match(root.text, /Sign in with Google/);
  assertSecurityHeaders(root, 'landing /');

  const wsPage = await req('GET', '/w/acme/');
  assert.equal(wsPage.status, 303);
  assert.match(wsPage.location, /^\/login\?redirect_to=/);

  // Unknown slugs get the same login redirect as known ones (no slug oracle).
  const unknownWs = await req('GET', '/w/nosuch/');
  assert.equal(unknownWs.status, 303);
  assert.match(unknownWs.location, /^\/login\?redirect_to=/);
  const anonPost = await req('POST', '/w/nosuch/ui/action-items/x/answer', {
    form: { option: 'fast' },
  });
  assert.equal(anonPost.status, 401);
  assert.match(anonPost.text, /Session expired/i);

  const loginPage = await req('GET', '/login');
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.text, /\/auth\/google\/start/);
  assert.match(loginPage.text, /Open your workspace and your queue\./);
  assert.match(loginPage.text, /New to Tenon\? <a href="\/signup">Create a workspace<\/a>/);
  assert.match(loginPage.text, /Sign in with Google/);
  assert.doesNotMatch(loginPage.text, /invite-only/i);
  assertSecurityHeaders(loginPage, '/login');
  assertSecurityHeaders(health, '/health');

  const api = await req('GET', '/api/queue');
  assert.equal(api.status, 401);
  assert.equal(api.headers.get('www-authenticate'), 'Bearer');
  assertSecurityHeaders(api, '/api/queue 401');
  assert.ok(api.headers.get('x-request-id'), 'responses carry a request id');

  const badKey = await req('GET', '/api/queue', {
    headers: { authorization: 'Bearer tnn_AAAAAAAA_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' },
  });
  assert.equal(badKey.status, 401);
  assert.equal(badKey.headers.get('www-authenticate'), 'Bearer');

  const oldUi = await req('GET', '/goals/whatever');
  assert.equal(oldUi.status, 404);
});

test('unverified Google account gets 403 and is audited; OIDC state is single-use', async () => {
  const { state, oidcCookie } = await startLogin('/');
  const res = await completeLogin(state, {
    sub: 'sub_eve', email: 'eve@example.com', email_verified: false, name: 'Eve',
  }, { oidcCookie });
  assert.equal(res.status, 403, res.text);
  assert.match(res.text, /Not invited/i);
  assert.equal(cookiePairFrom(res), null);
  const denied = (await store.listAuditEvents(null, { limit: 50 }))
    .find((e) => e.action === 'auth.login_denied');
  assert.ok(denied, 'denied login is audited');
  assert.ok(!JSON.stringify(denied).includes('eve@example.com'), 'audit denial must not store the raw email');
  assert.match(denied.target, /^email:h:/);

  // Replaying the consumed state fails and does not create a session.
  fake.setClaimsForState(state, { sub: 'sub_eve', email: 'eve@example.com', email_verified: true, name: 'Eve' });
  const replay = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`);
  assert.equal(replay.status, 400);
  assert.equal(cookiePairFrom(replay), null);
});

test('invited user signs in, invite is claimed, cookie flags, chooser works', async () => {
  const { res } = await login('alice@example.com', {
    sub: 'sub_alice', name: 'Alice', redirectTo: '/w/acme/',
  });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/acme/');
  const rawCookie = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(rawCookie);
  assert.match(rawCookie, /HttpOnly/);
  assert.match(rawCookie, /Secure/);
  assert.match(rawCookie, /SameSite=Lax/);
  assert.match(rawCookie, /Path=\//);
  assert.match(rawCookie, /Max-Age=604800/);
  aliceCookie = cookiePairFrom(res);
  aliceSessionCookieValue = aliceCookie.slice(`${SESSION_COOKIE}=`.length);

  const alice = await store.getUserByEmail('alice@example.com');
  assert.ok(alice);
  assert.equal(alice.google_sub, 'sub_alice');
  assert.equal(alice.email, 'alice@example.com');
  assert.ok(!('access_token' in alice) && !('refresh_token' in alice));
  assert.equal(alice.id, `usr_${(await import('../lib/core.mjs')).sha256Hex('sub_alice').slice(0, 12)}`);

  const acmeInvites = await store.listInvites('ws_acme');
  assert.equal(acmeInvites.length, 1);
  assert.ok(acmeInvites[0].accepted_at);
  const members = await store.listMembers('ws_acme');
  assert.ok(members.some((m) => m.user_id === alice.id && m.role === 'owner'));

  // Two memberships -> chooser.
  const root = await req('GET', '/', { cookie: aliceCookie });
  assert.equal(root.status, 200, root.text);
  assert.match(root.text, /\/w\/acme\//);
  assert.match(root.text, /\/w\/beta\//);
  assert.match(root.text, /alice@example\.com/);

  // Chooser rows are real links with a whole-row tap target; the goal-card
  // stretched-link overlay must stay scoped to .goal-card so it cannot cover
  // other rows.
  assert.match(root.text, /<a class="chooser-link" href="\/w\/acme\/">/);
  assert.match(root.text, /<a class="chooser-link" href="\/w\/beta\/">/);
  assert.doesNotMatch(root.text, /<a class="goal-title"[^>]*href="\/w\//);
  const chooserOverlaySelectors = (root.text.match(/[^{}]*\.goal-title::after\s*\{/g) || [])
    .map((s) => s.trim());
  assert.ok(chooserOverlaySelectors.length > 0, 'expected scoped overlay rule');
  for (const selector of chooserOverlaySelectors) {
    assert.match(selector, /^\.goal-card \.goal-title::after\s*\{$/);
  }
  assert.match(root.text, /\.chooser-row \{ position: relative;/);
  assert.match(root.text, /\.chooser-link \{ display: block;/);

  const acmePage = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(acmePage.status, 200);
  assert.match(acmePage.text, /Goals/);
  assertSecurityHeaders(acmePage, '/w/acme/');
  assertCspMatchesInlineScript(acmePage, '/w/acme/');
  assert.match(acmePage.text, /name="_csrf"/);
  assert.match(acmePage.text, /action="\/logout"/);

  const betaPage = await req('GET', '/w/beta/', { cookie: aliceCookie });
  assert.equal(betaPage.status, 200);

  // Session cookie is never accepted on /api/*.
  const apiWithCookie = await req('GET', '/api/queue', { cookie: aliceCookie });
  assert.equal(apiWithCookie.status, 401);
});

test('OIDC callback is bound to the browser cookie (login CSRF)', async () => {
  const claims = { sub: 'sub_alice', email: 'alice@example.com', email_verified: true, name: 'Alice' };

  // Start a login, then hit the callback from a browser without the binding cookie.
  const first = await startLogin('/');
  assert.match(first.oidcCookie, new RegExp(`^${OIDC_COOKIE}=`));
  assert.match(first.location, /^https:\/\/accounts\.google\.com/);
  fake.setClaimsForState(first.state, claims);
  const noCookie = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(first.state)}`);
  assert.equal(noCookie.status, 400, noCookie.text);
  assert.equal(cookiePairFrom(noCookie), null, 'no session on binding failure');

  // A wrong binding cookie is rejected too.
  const second = await startLogin('/');
  fake.setClaimsForState(second.state, claims);
  const wrong = await completeLogin(second.state, claims, { oidcCookie: `${OIDC_COOKIE}=wrong-binding` });
  assert.equal(wrong.status, 400, wrong.text);
  assert.equal(cookiePairFrom(wrong), null);

  // Correct binding succeeds and clears the OIDC cookie.
  const third = await startLogin('/');
  const ok = await completeLogin(third.state, claims, { oidcCookie: third.oidcCookie });
  assert.equal(ok.status, 303, ok.text);
  assert.ok(cookiePairFrom(ok), 'session cookie set with valid binding');
  const cleared = ok.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=;`));
  assert.ok(cleared, 'OIDC binding cookie is cleared');
  assert.match(cleared, /Max-Age=0/);
});

test('public agent onboarding doc is unauthenticated; hosted UI links docs and feedback', async () => {
  const doc = await req('GET', '/agents.md');
  assert.equal(doc.status, 200);
  assert.match(doc.headers.get('content-type'), /text\/markdown/);
  assert.match(doc.headers.get('cache-control'), /public/);
  assert.match(doc.text, /https:\/\/api\.tenon\.page/);
  assert.match(doc.text, /https:\/\/tenon\.page/);
  assert.match(doc.text, /https:\/\/spaces\.tenon\.page\/w\/<slug>\/keys/);
  assert.match(doc.text, /Authorization: Bearer/);
  assert.match(doc.text, /X-Tenon-Workspace/);
  assert.match(doc.text, /workspace_mismatch/);
  assert.match(doc.text, /401/);
  assert.match(doc.text, /429/);
  assert.match(doc.text, /Retry-After/);
  assert.match(doc.text, /600 API requests\/minute/);
  assert.match(doc.text, /60 API writes\/minute/);
  assert.match(doc.text, /\/api\/heartbeat/);
  assert.match(doc.text, /cron/i);
  assert.match(doc.text, /https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues/);
  assert.doesNotMatch(doc.text, /TENON_AUTH=off/);

  const head = await req('HEAD', '/agents.md');
  assert.equal(head.status, 200);
  const post = await req('POST', '/agents.md', { json: {} });
  assert.equal(post.status, 405);

  const page = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /href="\/agents\.md"/);
  assert.match(page.text, /href="https:\/\/github\.com\/jesskovalevskyi\/tenon\/issues"/);

  const keysPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  assert.equal(keysPage.status, 200);
  assert.match(keysPage.text, /href="\/agents\.md"/);
});

test('public skill doc is unauthenticated and linked from landing and agents doc', async () => {
  const doc = await req('GET', '/skill.md');
  assert.equal(doc.status, 200);
  assert.match(doc.headers.get('content-type'), /text\/markdown/);
  assert.match(doc.headers.get('cache-control'), /public/);
  assert.match(doc.text, /^---\nname: tenon\n/);
  assert.match(doc.text, /https:\/\/tenon-api-154943889340\.us-west1\.run\.app/);
  assert.match(doc.text, /api\.tenon\.page/);

  const head = await req('HEAD', '/skill.md');
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /text\/markdown/);
  const post = await req('POST', '/skill.md', { json: {} });
  assert.equal(post.status, 405);

  const landing = await req('GET', '/');
  assert.equal(landing.status, 200);
  assert.match(landing.text, /<a href="\/agents\.md">Agent docs<\/a>\s*<a href="\/skill\.md">Agent skill<\/a>/);

  const agents = await req('GET', '/agents.md');
  assert.equal(agents.status, 200);
  assert.match(agents.text, /\/skill\.md/);
});

test('public privacy page is unauthenticated; workspace links it', async () => {
  const page = await req('GET', '/privacy');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.text, /<title>Privacy Policy — Tenon<\/title>/);
  assert.match(page.text, /<h1>Privacy Policy<\/h1>/);
  assert.match(page.text, /27 December 2026/);
  assert.match(page.text, /viacheslav@kovalevskyi\.com/);
  assert.match(page.text, /<li><code>__Host-tenon_session<\/code> — your signed-in session\.<\/li>/);
  assert.match(page.text, /<p><strong>Invites\.<\/strong> When a workspace owner invites someone/);
  assert.match(page.text, /SHA-256 hash/);
  assert.match(page.text, /Google Tag Manager \(container <code>GTM-53TVQKXN<\/code>\)/);
  assert.match(page.text, /<code>_ga<\/code>/);
  assert.match(page.text, /<code>_ga_&lt;GA4 measurement ID&gt;<\/code>/);
  assert.match(page.text, /Where required, we set analytics cookies only with your consent; before you consent, Google Analytics runs without analytics cookies\./);
  assert.match(page.text, /approximate location derived from a shortened IP address/);
  assert.match(page.text, /cookie banner/);
  assert.match(page.text, /Cookie settings link/);
  assert.match(page.text, /Analytics opt-out browser add-on/);
  assert.match(page.text, /Google Analytics 4/);
  assert.match(page.text, /Standard Contractual Clauses/);
  assert.match(page.text, /within 30 days/);
  assert.match(page.text, /California residents/);
  assert.match(page.text, /post a notice on this page/);

  const head = await req('HEAD', '/privacy');
  assert.equal(head.status, 200);
  const post = await req('POST', '/privacy', { json: {} });
  assert.equal(post.status, 405);

  const md = await req('GET', '/privacy.md');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  assert.match(md.text, /# Privacy Policy/);
  assert.match(md.text, /27 December 2026/);
  const mdHead = await req('HEAD', '/privacy.md');
  assert.equal(mdHead.status, 200);
  const mdPost = await req('POST', '/privacy.md', { json: {} });
  assert.equal(mdPost.status, 405);

  const workspacePage = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(workspacePage.status, 200);
  assert.match(workspacePage.text, /<a href="\/privacy">Privacy<\/a>/);
});

test('public terms page is unauthenticated; workspace links it', async () => {
  const page = await req('GET', '/terms');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.text, /<title>Terms of Service — Tenon<\/title>/);
  assert.match(page.text, /<h1>Terms of Service<\/h1>/);
  assert.match(page.text, /27 December 2026/);
  assert.match(page.text, /viacheslav@kovalevskyi\.com/);
  assert.match(page.text, /<a href="\/privacy">Privacy Policy<\/a>/);
  assert.match(page.text, /<li>break the law or help someone else do so;<\/li>/);
  assert.match(page.text, /maliciously probe/);
  assert.match(page.text, /Where practicable/);
  assert.match(page.text, /San Francisco County/);
  assert.match(page.text, /<h3>General<\/h3>/);
  assert.match(page.text, /willful misconduct/);
  assert.match(page.text, /post a notice on this page/);

  const head = await req('HEAD', '/terms');
  assert.equal(head.status, 200);
  const post = await req('POST', '/terms', { json: {} });
  assert.equal(post.status, 405);
  const put = await req('PUT', '/terms', { json: {} });
  assert.equal(put.status, 405);

  const md = await req('GET', '/terms.md');
  assert.equal(md.status, 200);
  assert.match(md.headers.get('content-type'), /text\/markdown/);
  assert.match(md.text, /# Terms of Service/);
  assert.match(md.text, /27 December 2026/);
  const mdHead = await req('HEAD', '/terms.md');
  assert.equal(mdHead.status, 200);
  const mdPost = await req('POST', '/terms.md', { json: {} });
  assert.equal(mdPost.status, 405);
  const mdPut = await req('PUT', '/terms.md', { json: {} });
  assert.equal(mdPut.status, 405);

  const workspacePage = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(workspacePage.status, 200);
  assert.match(workspacePage.text, /<a href="\/terms">Terms<\/a>/);
});

test('login shows sign-in acceptance line linking Terms and Privacy', async () => {
  const loginPage = await req('GET', '/login');
  assert.equal(loginPage.status, 200);
  assert.match(loginPage.text, /<a href="\/privacy">Privacy<\/a>/);
  assert.match(loginPage.text, /<a href="\/terms">Terms<\/a>/);
  assert.match(
    loginPage.text,
    /<p class="fine">By signing in, you agree to the <a href="\/terms">Terms of Service<\/a> and <a href="\/privacy">Privacy Policy<\/a>\.<\/p>/,
  );
  const buttonAt = loginPage.text.indexOf('Sign in with Google');
  const acceptanceAt = loginPage.text.indexOf('By signing in, you agree to the');
  assert.ok(buttonAt >= 0 && acceptanceAt > buttonAt, 'acceptance line follows the sign-in button');
});

test('single-workspace user redirects from /; non-member gets 404', async () => {
  const { res } = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob', redirectTo: '/' });
  assert.equal(res.status, 303, res.text);
  bobCookie = cookiePairFrom(res);
  assert.ok(bobCookie);

  const root = await req('GET', '/', { cookie: bobCookie });
  assert.equal(root.status, 303);
  assert.equal(root.location, '/w/gamma/');

  const gamma = await req('GET', '/w/gamma/', { cookie: bobCookie });
  assert.equal(gamma.status, 200);

  const acme = await req('GET', '/w/acme/', { cookie: bobCookie });
  assert.equal(acme.status, 404);
  const acmeGoal = await req('GET', '/w/acme/goals/g1', { cookie: bobCookie });
  assert.equal(acmeGoal.status, 404);

  // Bob's session cannot be used on the API either.
  const apiWithCookie = await req('GET', '/api/queue', { cookie: bobCookie });
  assert.equal(apiWithCookie.status, 401);
});

test('SQLite auth: keys are workspace-scoped (cross-workspace 404, queue/export isolated)', async () => {
  const acme = store.forWorkspace('ws_acme');
  const gamma = store.forWorkspace('ws_gamma');
  seedTaskAndItem(acme, { taskId: 'tsk_secret', itemId: 'act_secret', title: 'Acme secret task' });
  seedTaskAndItem(gamma, { taskId: 'tsk_gamma', itemId: 'act_gamma', title: 'Gamma task' });

  const keysPage = await req('GET', '/w/gamma/settings/keys', { cookie: bobCookie });
  assert.equal(keysPage.status, 200, keysPage.text);
  const csrf = csrfFrom(keysPage.text);
  const created = await req('POST', '/w/gamma/settings/keys', {
    cookie: bobCookie,
    form: { label: 'gamma-agent', _csrf: csrf },
  });
  assert.equal(created.status, 201, created.text);
  const gammaKey = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(created.text)[0];
  const auth = { authorization: `Bearer ${gammaKey}` };

  const get = await req('GET', '/api/tasks/tsk_secret', { headers: auth });
  assert.equal(get.status, 404, get.text);
  const patch = await req('PATCH', '/api/tasks/tsk_secret', {
    headers: auth,
    json: { title: 'overwritten by gamma key' },
  });
  assert.equal(patch.status, 404, patch.text);
  const answer = await req('POST', '/api/action-items/act_secret/answer', {
    headers: auth,
    json: { option: 'fast' },
  });
  assert.equal(answer.status, 404, answer.text);
  assert.equal(acme.getTaskRow('tsk_secret').title, 'Acme secret task');
  assert.equal(acme.getActionItemRow('act_secret').status, 'open');

  const queue = await req('GET', '/api/queue', { headers: auth });
  assert.equal(queue.status, 200, queue.text);
  assert.ok(queue.json.items.every((it) => it.task_id !== 'tsk_secret'));
  assert.ok(queue.json.items.some((it) => it.task_id === 'tsk_gamma'));

  const exp = await req('GET', '/api/export', { headers: auth });
  assert.equal(exp.status, 200);
  assert.ok(exp.json.tasks.every((t) => t.id !== 'tsk_secret'));
  assert.ok(exp.json.tasks.some((t) => t.id === 'tsk_gamma'));
  assert.ok(exp.json.action_items.every((it) => it.id !== 'act_secret'));

  const own = await req('GET', '/api/tasks/tsk_gamma', { headers: auth });
  assert.equal(own.status, 200, own.text);
});

test('CSRF on UI forms; answer attributes actor from session email', async () => {
  const ws = store.forWorkspace('ws_acme');
  seedTaskAndItem(ws, { taskId: 'tsk_csrf', itemId: 'act_csrf' });

  const page = await req('GET', '/w/acme/decisions', { cookie: aliceCookie });
  assert.equal(page.status, 200);
  const csrf = csrfFrom(page.text);
  assert.match(page.text, /action="\/w\/acme\/ui\/action-items\/act_csrf\/answer"/);

  const noToken = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: aliceCookie,
    form: { option: 'fast', return: '/w/acme/decisions' },
  });
  assert.equal(noToken.status, 403);

  const badToken = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: aliceCookie,
    form: { option: 'fast', return: '/w/acme/decisions', _csrf: 'wrong' },
  });
  assert.equal(badToken.status, 403);

  const ok = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: aliceCookie,
    form: { option: 'fast', return: '/w/acme/decisions', _csrf: csrf },
  });
  assert.equal(ok.status, 303, ok.text);
  assert.match(ok.location, /^\/w\/acme\/decisions\?flash=answered&item=act_csrf$/);

  const item = await ws.getActionItemRow('act_csrf');
  assert.equal(item.status, 'answered');
  assert.equal(item.answered_by, 'alice@example.com');
  assert.equal(item.answer_option, 'fast');
});

test('expired session POST returns 401 session-expired page; logout revokes session', async () => {
  const secret = process.env.TENON_SESSION_SECRET;
  const expiredId = 'expired-session-id';
  await store.createSession({
    idHash: (await import('../lib/auth.mjs')).hashSessionId(expiredId),
    userId: (await store.getUserByEmail('alice@example.com')).id,
    csrfToken: 'csrf-expired',
    createdAt: new Date(Date.now() - 7200_000).toISOString(),
    expiresAt: new Date(Date.now() - 3600_000).toISOString(),
  });
  const expiredCookie = `${SESSION_COOKIE}=${buildSessionCookieValue(expiredId, secret)}`;
  const expiredPost = await req('POST', '/w/acme/ui/action-items/act_csrf/answer', {
    cookie: expiredCookie,
    form: { option: 'fast', return: '/w/acme/', _csrf: 'csrf-expired' },
  });
  assert.equal(expiredPost.status, 401);
  assert.match(expiredPost.text, /Session expired/i);
  assert.match(expiredPost.text, /\/login/);

  const page = await req('GET', '/w/acme/', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const logout = await req('POST', '/logout', {
    cookie: aliceCookie,
    form: { _csrf: csrf },
  });
  assert.equal(logout.status, 303);
  assert.equal(logout.location, '/login');
  const cleared = logout.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(cleared);
  assert.match(cleared, /Max-Age=0/);

  const afterLogout = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(afterLogout.status, 303);
  assert.match(afterLogout.location, /^\/login/);

  // Sign in again for the remaining tests.
  const { res } = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice', redirectTo: '/' });
  assert.equal(res.status, 303);
  aliceCookie = cookiePairFrom(res);
});

test('API key mint (shown once), list, bearer auth, actor attribution, revoke', async () => {
  const keysPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  assert.equal(keysPage.status, 200);
  const csrf = csrfFrom(keysPage.text);

  const created = await req('POST', '/w/acme/settings/keys', {
    cookie: aliceCookie,
    form: { label: 'chief-of-staff', _csrf: csrf },
  });
  assert.equal(created.status, 201, created.text);
  const keyMatch = /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/.exec(created.text);
  assert.ok(keyMatch, 'new key must be shown once on creation');
  const apiKey = keyMatch[0];
  assert.match(created.text, /shown once/i);

  const listed = await store.listApiKeys('ws_acme');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].label, 'chief-of-staff');
  assert.equal(listed[0].prefix, apiKey.slice(0, 12));
  assert.equal(listed[0].key_hash, hashApiKey(apiKey));
  assert.ok(!JSON.stringify(listed).includes(apiKey), 'plaintext key must not be stored');
  assert.equal(listed[0].created_by, 'alice@example.com');

  const queue = await req('GET', '/api/queue', { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(queue.status, 200, queue.text);

  const taskRes = await req('POST', '/api/tasks', {
    headers: { authorization: `Bearer ${apiKey}` },
    json: { title: 'Key task', next_check_at: new Date().toISOString(), actor: 'spoofed' },
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const events = await req('GET', '/api/events?type=task_created', {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  assert.equal(events.status, 200);
  const createdEvent = events.json.events.find((e) => e.task_id === taskRes.json.task.id);
  assert.ok(createdEvent);
  assert.equal(createdEvent.actor, `key:${listed[0].prefix}`, 'stable key identity wins over label and body actor');

  // Per-key write rate limit: 60 writes/minute (token bucket), then 429 with Retry-After.
  let limitedWrite = null;
  for (let i = 0; i < 80; i += 1) {
    const res = await req('POST', '/api/heartbeat', {
      headers: { authorization: `Bearer ${apiKey}` },
      json: { tasks_checked: 0, transitions: 0, items_created: 0, errors: 0 },
    });
    if (res.status === 429) { limitedWrite = res; break; }
    assert.equal(res.status, 201, res.text);
  }
  assert.ok(limitedWrite, 'expected 429 after 60 writes on one key');
  assert.ok(Number(limitedWrite.headers.get('retry-after')) >= 1);

  const mismatch = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${apiKey}`, 'x-tenon-workspace': 'beta' },
  });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.json.error, 'workspace_mismatch');

  const match = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${apiKey}`, 'x-tenon-workspace': 'acme' },
  });
  assert.equal(match.status, 200);

  // Cross-workspace data isolation is covered by the dedicated test above (SQLite)
  // and by the Firestore emulator auth suite.

  // Revoke via UI; old key stops working.
  const listedPage = await req('GET', '/w/acme/settings/keys', { cookie: aliceCookie });
  const csrf2 = csrfFrom(listedPage.text);
  const revoke = await req('POST', `/w/acme/settings/keys/${listed[0].id}/revoke`, {
    cookie: aliceCookie,
    form: { _csrf: csrf2 },
  });
  assert.equal(revoke.status, 303);
  const afterRevoke = await req('GET', '/api/queue', { headers: { authorization: `Bearer ${apiKey}` } });
  assert.equal(afterRevoke.status, 401);
  assert.equal(afterRevoke.headers.get('www-authenticate'), 'Bearer');
});

test('SQLite auth: hosted export includes account, membership, invites created, and workspace content', async () => {
  const alice = await store.getUserByEmail('alice@example.com');
  const now = new Date().toISOString();

  // Seed content in Acme (caller's workspace) and Beta (must not leak).
  seedTaskAndItem(store.forWorkspace('ws_acme'), {
    taskId: 'tsk_export_acme', itemId: 'act_export_acme', title: 'Acme export task',
  });
  seedTaskAndItem(store.forWorkspace('ws_beta'), {
    taskId: 'tsk_export_beta', itemId: 'act_export_beta', title: 'Beta secret task',
  });

  // Alice creates an invite via the UI (invited_by = alice@example.com).
  const invitesPage = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  const csrf = csrfFrom(invitesPage.text);
  const created = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'export-invitee@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(created.status, 303, created.text);
  // An invite attributed to Alice's user id is also hers.
  await store.createInvite('ws_acme', {
    id: 'inv_export_by_id', email: 'export-by-id@example.com', role: 'member',
    invitedBy: alice.id, now,
  });
  // Another person's invite in Acme and Alice's invite in Beta are not hers in Acme.
  await store.createInvite('ws_acme', {
    id: 'inv_export_other', email: 'other-invitee@example.com', role: 'member',
    invitedBy: 'someone-else@example.com', now,
  });
  await store.createInvite('ws_beta', {
    id: 'inv_export_beta', email: 'beta-invitee@example.com', role: 'member',
    invitedBy: 'alice@example.com', now,
  });

  // Hosted UI exposes the Export link for members.
  const page = await req('GET', '/w/acme/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /href="\/w\/acme\/export"/);

  const exp = await req('GET', '/w/acme/export', { cookie: aliceCookie });
  assert.equal(exp.status, 200, exp.text);
  assert.match(exp.headers.get('content-type'), /application\/json/);
  assert.match(exp.headers.get('content-disposition') || '', /attachment; filename="tenon-export-acme\.json"/);
  assert.equal(exp.headers.get('cache-control'), 'no-store');
  assert.equal(exp.json.workspace.id, 'ws_acme');
  assert.equal(exp.json.workspace.name, 'Acme');
  assert.equal(exp.json.workspace.slug, 'acme');

  // Account fields.
  assert.equal(exp.json.account.id, alice.id);
  assert.equal(exp.json.account.email, 'alice@example.com');
  assert.equal(exp.json.account.name, 'Alice');
  assert.equal(exp.json.account.created_at, alice.created_at);
  assert.equal(exp.json.account.last_login_at, alice.last_login_at);

  // Membership: caller's own membership only.
  assert.equal(exp.json.membership.workspace_id, 'ws_acme');
  assert.equal(exp.json.membership.user_id, alice.id);
  assert.equal(exp.json.membership.role, 'owner');
  assert.ok(exp.json.membership.created_at);

  // Invites Alice created in this workspace, matched by email or user id.
  const inviteEmails = exp.json.invites_created.map((i) => i.email).sort();
  assert.deepEqual(inviteEmails, ['export-by-id@example.com', 'export-invitee@example.com']);
  for (const inv of exp.json.invites_created) {
    assert.ok(inv.invited_by === 'alice@example.com' || inv.invited_by === alice.id);
  }

  // Workspace content is present and workspace-scoped.
  assert.ok(exp.json.tasks.some((t) => t.id === 'tsk_export_acme'));
  assert.ok(exp.json.action_items.some((it) => it.id === 'act_export_acme'));
  assert.ok(exp.json.tasks.every((t) => t.id !== 'tsk_export_beta'));
  assert.ok(exp.json.action_items.every((it) => it.id !== 'act_export_beta'));
  assert.ok(Array.isArray(exp.json.goals) && Array.isArray(exp.json.goal_events));
  assert.ok(Array.isArray(exp.json.task_events) && Array.isArray(exp.json.heartbeats));

  // No secrets or cross-workspace data.
  const raw = JSON.stringify(exp.json);
  assert.doesNotMatch(raw, /key_hash|csrf_token/);
  assert.doesNotMatch(raw, /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/, 'full API key must never be exported');
  assert.ok(!raw.includes('sub_alice'), 'internal Google subject is not exported');
  assert.ok(!raw.includes('Beta secret task'));
  assert.ok(!raw.includes('beta-invitee@example.com'));
  assert.ok(!raw.includes('other-invitee@example.com'));

  // Anonymous gets the login redirect; a non-member gets 404; writes are rejected.
  const anon = await req('GET', '/w/acme/export');
  assert.equal(anon.status, 303);
  assert.match(anon.location, /^\/login\?redirect_to=/);
  const nonMember = await req('GET', '/w/acme/export', { cookie: bobCookie });
  assert.equal(nonMember.status, 404);
  assert.ok(!nonMember.text.includes('alice@example.com'));
  const post = await req('POST', '/w/acme/export', { cookie: aliceCookie, json: {} });
  assert.equal(post.status, 405);
  const head = await req('HEAD', '/w/acme/export', { cookie: aliceCookie });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('owner invites, member roles, non-owner 403, last-owner guard', async () => {
  const invitesPage = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  assert.equal(invitesPage.status, 200);
  const csrf = csrfFrom(invitesPage.text);

  const invite = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'carol@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(invite.status, 303, invite.text);
  const pending = (await store.listInvites('ws_acme')).find((i) => i.email === 'carol@example.com');
  assert.ok(pending && !pending.accepted_at && !pending.revoked_at);

  const duplicate = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'carol@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(duplicate.status, 409);

  const revokeInvite = await req('POST', `/w/acme/invites/${pending.id}/revoke`, {
    cookie: aliceCookie,
    form: { _csrf: csrf },
  });
  assert.equal(revokeInvite.status, 303);

  // Add bob (logged in on ws_gamma) as a member of Acme, then check role UI permissions.
  const bob = await store.getUserByEmail('bob@example.com');
  await store.createInvite('ws_acme', {
    id: 'inv_bob_acme', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com',
    now: new Date().toISOString(),
  });
  await store.claimInvite('ws_acme', 'inv_bob_acme', {
    userId: bob.id, email: 'bob@example.com', now: new Date().toISOString(),
  });

  const bobMembers = await req('GET', '/w/acme/settings/members', { cookie: bobCookie });
  assert.equal(bobMembers.status, 403);
  const bobInvites = await req('GET', '/w/acme/invites', { cookie: bobCookie });
  assert.equal(bobInvites.status, 403);

  const membersPage = await req('GET', '/w/acme/settings/members', { cookie: aliceCookie });
  assert.equal(membersPage.status, 200);
  const csrfMembers = csrfFrom(membersPage.text);
  assert.match(membersPage.text, /alice@example\.com/);
  assert.match(membersPage.text, /bob@example\.com/);

  // Promote bob to owner, then demote alice is allowed because bob is also an owner.
  const promote = await req('POST', `/w/acme/settings/members/${bob.id}/role`, {
    cookie: aliceCookie,
    form: { role: 'owner', _csrf: csrfMembers },
  });
  assert.equal(promote.status, 303, promote.text);
  assert.equal((await store.getMembership('ws_acme', bob.id)).role, 'owner');

  const demoteBob = await req('POST', `/w/acme/settings/members/${bob.id}/role`, {
    cookie: aliceCookie,
    form: { role: 'member', _csrf: csrfMembers },
  });
  assert.equal(demoteBob.status, 303, demoteBob.text);
  assert.equal((await store.getMembership('ws_acme', bob.id)).role, 'member');

  // Alice is the last owner: demote and remove must be rejected with 409.
  const alice = await store.getUserByEmail('alice@example.com');
  const demoteAlice = await req('POST', `/w/acme/settings/members/${alice.id}/role`, {
    cookie: aliceCookie,
    form: { role: 'member', _csrf: csrfMembers },
  });
  assert.equal(demoteAlice.status, 409);
  const removeAlice = await req('POST', `/w/acme/settings/members/${alice.id}/remove`, {
    cookie: aliceCookie,
    form: { _csrf: csrfMembers },
  });
  assert.equal(removeAlice.status, 409);

  // Members cannot see the legacy keys list (owner/admin only).
  const bobAcmeKeys = await req('GET', '/w/acme/settings/keys', { cookie: bobCookie });
  assert.equal(bobAcmeKeys.status, 403, bobAcmeKeys.text);
  // Seed a legacy key created by Bob, then Alice removes him: the key and his
  // session are revoked.
  const bobOffboardGen = generateApiKey();
  await store.createApiKey({
    id: 'key_bob_offboard',
    workspaceId: 'ws_acme',
    keyHash: bobOffboardGen.keyHash,
    prefix: bobOffboardGen.prefix,
    label: 'bob-offboard',
    scopes: null,
    createdBy: 'bob@example.com',
    now: new Date().toISOString(),
  });
  const bobOffboardKey = bobOffboardGen.key;
  const bobKeyBefore = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${bobOffboardKey}` },
  });
  assert.equal(bobKeyBefore.status, 200, bobKeyBefore.text);

  // Removing bob works.
  const removeBob = await req('POST', `/w/acme/settings/members/${bob.id}/remove`, {
    cookie: aliceCookie,
    form: { _csrf: csrfMembers },
  });
  assert.equal(removeBob.status, 303);
  assert.equal(await store.getMembership('ws_acme', bob.id), null);

  // Old cookie is dead: POST returns 401 session-expired, GET redirects to login.
  const oldCookiePost = await req('POST', '/w/acme/ui/action-items/x/answer', {
    cookie: bobCookie,
    form: { option: 'fast', _csrf: 'stale' },
  });
  assert.equal(oldCookiePost.status, 401);
  assert.match(oldCookiePost.text, /Session expired/i);
  const oldCookieGet = await req('GET', '/w/acme/', { cookie: bobCookie });
  assert.equal(oldCookieGet.status, 303);
  assert.match(oldCookieGet.location, /^\/login/);

  // Old key is dead.
  const oldKey = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${bobOffboardKey}` },
  });
  assert.equal(oldKey.status, 401);
  assert.equal(oldKey.headers.get('www-authenticate'), 'Bearer');

  // A key Bob created in another workspace (Gamma) is not affected by removal from Acme.
  const gammaOther = generateApiKey();
  await store.createApiKey({
    id: 'key_gamma_other', workspaceId: 'ws_gamma', keyHash: gammaOther.keyHash,
    prefix: gammaOther.prefix, label: 'gamma-other', createdBy: 'bob@example.com',
    now: new Date().toISOString(),
  });
  const gammaStill = await req('GET', '/api/queue', {
    headers: { authorization: `Bearer ${gammaOther.key}` },
  });
  assert.equal(gammaStill.status, 200, gammaStill.text);
});

test('SQLite auth: create-workspace --owner-user-id resolves on first login', async () => {
  const { sha256Hex } = await import('../lib/core.mjs');
  const ownerUid = `usr_${sha256Hex('sub_pending_owner').slice(0, 12)}`;
  await store.createWorkspace({
    id: 'ws_pending', name: 'Pending Co', slug: 'pending', ownerUserId: ownerUid,
    createdBy: 'cli', now: new Date().toISOString(),
  });
  const { res } = await login('pending@example.com', { sub: 'sub_pending_owner', name: 'Pending' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);
  const root = await req('GET', '/', { cookie });
  assert.equal(root.status, 303);
  assert.equal(root.location, '/w/pending/');
  const user = await store.getUserByGoogleSub('sub_pending_owner');
  assert.equal(user.id, ownerUid);
  const memberships = await store.listUserWorkspaces(user.id);
  assert.ok(memberships.some((m) => m.workspace_id === 'ws_pending' && m.role === 'owner'));
});

test('SQLite auth: expired invites are not pending, not auto-claimed, and can be pruned', async () => {
  const now = new Date().toISOString();
  const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const alice = await store.getUserByEmail('alice@example.com');
  await store.createWorkspace({
    id: 'ws_exp', name: 'Exp', slug: 'exp', ownerUserId: alice.id, createdBy: 'cli', now,
  });
  await store.createInvite('ws_exp', {
    id: 'inv_old_late', email: 'late@example.com', role: 'member', invitedBy: 'alice@example.com', now: old,
  });
  const oldInvite = (await store.listInvites('ws_exp')).find((i) => i.id === 'inv_old_late');
  assert.ok(oldInvite.expires_at, 'invite stores expires_at');
  assert.equal((await store.listPendingInvitesByEmail('late@example.com', { now })).length, 0);

  // Login must not auto-claim an expired invite; open signup gives a personal workspace.
  const { res: signup } = await login('late@example.com', { sub: 'sub_late' });
  assert.equal(signup.status, 303, signup.text);
  assert.equal(signup.location, '/w/late/');
  assert.equal((await store.listInvites('ws_exp')).find((i) => i.id === 'inv_old_late').accepted_at, null);

  // Cleanup marks it expired; a fresh invite to the same address is then allowed.
  const pruned = await store.pruneExpiredInvites({ now });
  assert.ok(pruned.expired >= 1);
  const expired = (await store.listInvites('ws_exp')).find((i) => i.id === 'inv_old_late');
  assert.ok(expired.expired_at);
  const fresh = await store.createInvite('ws_exp', {
    id: 'inv_new_late', email: 'late@example.com', role: 'member', invitedBy: 'alice@example.com', now,
  });
  assert.ok(fresh.expires_at);
  const { res: ok } = await login('late@example.com', { sub: 'sub_late' });
  assert.equal(ok.status, 303, ok.text);
  const claimed = (await store.listInvites('ws_exp')).find((i) => i.id === 'inv_new_late');
  assert.ok(claimed.accepted_at);

  // UI shows expiry state.
  const invitesPage = await req('GET', '/w/exp/invites', { cookie: aliceCookie });
  assert.equal(invitesPage.status, 200);
  assert.match(invitesPage.text, /Expires/);
  assert.match(invitesPage.text, /expired/);
});

test('SQLite auth: invites page shows no-email note, share link and mailto for pending invites', async () => {
  const invitesPage = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  assert.equal(invitesPage.status, 200, invitesPage.text);
  const csrf = csrfFrom(invitesPage.text);

  const created = await req('POST', '/w/acme/invites', {
    cookie: aliceCookie,
    form: { email: 'share-target@example.com', role: 'member', _csrf: csrf },
  });
  assert.equal(created.status, 303, created.text);
  assert.match(created.location, /^\/w\/acme\/invites\?created=/);

  const host = process.env.TENON_PUBLIC_URL.replace(/\/+$/, '');
  const shareUrl = `${host}/`;
  const afterCreate = await req('GET', created.location, { cookie: aliceCookie });
  assert.equal(afterCreate.status, 200, afterCreate.text);
  assert.match(afterCreate.text, /Invite created for share-target@example\.com/);
  assert.match(afterCreate.text, /No email is sent automatically\./);
  assert.ok(afterCreate.text.includes(`href="${shareUrl}"`), 'share link is rendered');
  assert.ok(afterCreate.text.includes(`>${shareUrl}<`), 'share link text is visible');
  assert.ok(afterCreate.text.includes('mailto:share-target@example.com?subject='), 'mailto link targets the invitee');
  assert.match(afterCreate.text, /subject=You%27re%20invited%20to%20Tenon/);
  assert.match(afterCreate.text, /body=You%27re%20invited%20to%20Tenon\.%20Open%20/);
  assert.match(afterCreate.text, /sign%20in%20with%20this%20Google%20account/);

  // The same note/link/mailto also appears next to each pending invite on the list.
  const listed = await req('GET', '/w/acme/invites', { cookie: aliceCookie });
  assert.equal(listed.status, 200, listed.text);
  assert.match(listed.text, /invite-share-row/);
  assert.ok(listed.text.includes('mailto:share-target@example.com?subject='));

  // Clean up so the pending invite does not leak into later assertions.
  const invite = (await store.listInvites('ws_acme')).find((i) => i.email === 'share-target@example.com');
  assert.ok(invite);
  const revoked = await req('POST', `/w/acme/invites/${invite.id}/revoke`, {
    cookie: aliceCookie,
    form: { _csrf: csrf },
  });
  assert.equal(revoked.status, 303, revoked.text);
});

test('SQLite auth: signed-in user claims a new pending invite on GET / without re-login', async () => {
  const now = new Date().toISOString();
  const user = await store.upsertUser({
    googleSub: 'sub_already_signed_in',
    email: 'already-signed-in@example.com',
    name: 'Already Signed In',
    now,
  });
  assert.ok(user);
  await store.createWorkspace({
    id: 'ws_already_signed_in',
    name: 'Already Signed In',
    slug: 'already-signed-in',
    ownerUserId: user.id,
    createdBy: 'cli',
    now,
  });
  const sessionId = 'already-signed-in-session';
  await store.createSession({
    idHash: hashSessionId(sessionId),
    userId: user.id,
    csrfToken: 'already-signed-in-csrf',
    createdAt: now,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const cookie = `${SESSION_COOKIE}=${buildSessionCookieValue(sessionId, process.env.TENON_SESSION_SECRET)}`;
  assert.equal((await store.listUserWorkspaces(user.id)).length, 1);
  assert.equal(await store.getMembership('ws_beta', user.id), null);

  const invite = await store.createInvite('ws_beta', {
    id: 'inv_already_signed_in_beta',
    email: 'already-signed-in@example.com',
    role: 'member',
    invitedBy: 'alice@example.com',
    now: new Date().toISOString(),
  });
  assert.ok(invite);

  // No re-login: landing on the root page claims the pending invite and shows the chooser.
  const root = await req('GET', '/', { cookie });
  assert.equal(root.status, 200, root.text);
  assert.match(root.text, /Your workspaces/);
  assert.match(root.text, /href="\/w\/already-signed-in\/"/);
  assert.match(root.text, /href="\/w\/beta\/"/);
  assert.match(root.text, /already-signed-in@example\.com/);

  const membership = await store.getMembership('ws_beta', user.id);
  assert.ok(membership);
  assert.equal(membership.role, 'member');
  const claimed = (await store.listInvites('ws_beta')).find((i) => i.id === 'inv_already_signed_in_beta');
  assert.ok(claimed?.accepted_at, 'pending invite is accepted');

  // The new workspace is immediately usable with the same session.
  const betaPage = await req('GET', '/w/beta/', { cookie });
  assert.equal(betaPage.status, 200, betaPage.text);
  assert.match(betaPage.text, /Beta/);

  // Idempotent: a second visit does not fail or duplicate the membership.
  const again = await req('GET', '/', { cookie });
  assert.equal(again.status, 200, again.text);
  assert.equal((await store.listMembers('ws_beta')).filter((m) => m.user_id === user.id).length, 1);
  assert.equal((await store.listInvites('ws_beta')).find((i) => i.id === 'inv_already_signed_in_beta').accepted_at, claimed.accepted_at);
});

test('login endpoints rate limit per IP with 429 and Retry-After', async () => {
  let limited = null;
  for (let i = 0; i < 40; i += 1) {
    const res = await req('GET', '/auth/google/start?redirect_to=/');
    if (res.status === 429) {
      limited = res;
      break;
    }
  }
  assert.ok(limited, 'expected a 429 after repeated login starts');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal(limited.json.error, 'Too many login attempts');
});

test('SQLite auth: workspace settings rename (owner-only, CSRF, validation, conflict, export)', async () => {
  const now = new Date().toISOString();
  const alice = await store.getUserByEmail('alice@example.com');
  const bob = await store.getUserByEmail('bob@example.com');
  // Bob's earlier session was revoked when he was removed from Acme; mint a fresh one.
  const bobSessionId = 'bob-rename-session';
  await store.createSession({
    idHash: hashSessionId(bobSessionId),
    userId: bob.id,
    csrfToken: 'bob-rename-csrf',
    createdAt: now,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  bobCookie = `${SESSION_COOKIE}=${buildSessionCookieValue(bobSessionId, process.env.TENON_SESSION_SECRET)}`;
  await store.createWorkspace({
    id: 'ws_rename', name: 'Old Name', slug: 'old-name', ownerUserId: alice.id,
    createdBy: 'cli', now,
  });
  await store.createInvite('ws_rename', {
    id: 'inv_rename_bob', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
  });
  await store.claimInvite('ws_rename', 'inv_rename_bob', {
    userId: bob.id, email: 'bob@example.com', now,
  });
  seedTaskAndItem(store.forWorkspace('ws_rename'), { taskId: 'tsk_rename', itemId: 'act_rename', title: 'Rename task' });

  // Owner sees the settings page and nav link; non-owner does not.
  // Workspace name/slug live in Spaces now; Tasks settings has no rename form.
  const page = await req('GET', '/w/old-name/settings', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.doesNotMatch(page.text, /action="\/w\/old-name\/settings"/);
  assert.doesNotMatch(page.text, /name="name"/);
  assert.doesNotMatch(page.text, /name="slug"/);
  assert.doesNotMatch(page.text, /Save changes/);
  assert.match(page.text, /Workspace name and slug are managed in Spaces\./);
  assert.match(page.text, /href="\/auth\/spaces\?redirect_to=%2Fw%2Fold-name%2Fsettings"/);
  const home = await req('GET', '/w/old-name/', { cookie: aliceCookie });
  assert.match(home.text, /href="\/w\/old-name\/settings"/);
  const csrf = csrfFrom(home.text);

  const bobHome = await req('GET', '/w/old-name/', { cookie: bobCookie });
  assert.equal(bobHome.status, 200, bobHome.text);
  assert.doesNotMatch(bobHome.text, /href="\/w\/old-name\/settings"/);
  const bobPage = await req('GET', '/w/old-name/settings', { cookie: bobCookie });
  assert.equal(bobPage.status, 403);
  const bobPost = await req('POST', '/w/old-name/settings', {
    cookie: bobCookie,
    form: { name: 'Hijacked', slug: 'hijacked', _csrf: csrfFrom(bobHome.text) },
  });
  assert.equal(bobPost.status, 403);

  // CSRF and same-origin checks.
  const noCsrf = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie, form: { name: 'New', slug: 'old-name' },
  });
  assert.equal(noCsrf.status, 403);
  const badCsrf = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie, form: { name: 'New', slug: 'old-name', _csrf: 'wrong' },
  });
  assert.equal(badCsrf.status, 403);
  const crossOrigin = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie,
    headers: { origin: 'https://evil.example' },
    form: { name: 'New', slug: 'old-name', _csrf: csrf },
  });
  assert.equal(crossOrigin.status, 403);

  // Validation errors leave the workspace unchanged.
  const emptyName = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie, form: { name: '   ', slug: 'old-name', _csrf: csrf },
  });
  assert.equal(emptyName.status, 400);
  assert.match(emptyName.text, /name is required/i);
  const longName = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie, form: { name: 'x'.repeat(101), slug: 'old-name', _csrf: csrf },
  });
  assert.equal(longName.status, 400);
  assert.match(longName.text, /too long/i);
  for (const badSlug of ['Bad Slug', 'UpperCase', '-leading', 'under_score', '']) {
    const res = await req('POST', '/w/old-name/settings', {
      cookie: aliceCookie, form: { name: 'Old Name', slug: badSlug, _csrf: csrf },
    });
    assert.equal(res.status, 400, `slug ${JSON.stringify(badSlug)} should be rejected`);
  }

  // Slug conflict is 409 and does not change anything.
  const conflict = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie, form: { name: 'Old Name', slug: 'beta', _csrf: csrf },
  });
  assert.equal(conflict.status, 409);
  assert.match(conflict.text, /already exists/i);
  assert.equal((await store.resolveWorkspace('old-name')).name, 'Old Name');

  // Name-only update trims the name and keeps the slug.
  const nameOnly = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie, form: { name: '  New Name  ', _csrf: csrf },
  });
  assert.equal(nameOnly.status, 303, nameOnly.text);
  assert.equal(nameOnly.location, '/w/old-name/');
  assert.equal((await store.resolveWorkspace('ws_rename')).name, 'New Name');

  // Rename slug + name: redirect to the new URL, old slug released.
  const renamed = await req('POST', '/w/old-name/settings', {
    cookie: aliceCookie, form: { name: 'Renamed Co', slug: 'renamed-co', _csrf: csrf },
  });
  assert.equal(renamed.status, 303, renamed.text);
  assert.equal(renamed.location, '/w/renamed-co/');
  const ws = await store.resolveWorkspace('renamed-co');
  assert.equal(ws.id, 'ws_rename');
  assert.equal(ws.name, 'Renamed Co');
  assert.equal(await store.resolveWorkspace('old-name'), null);
  assert.equal((await req('GET', '/w/old-name/', { cookie: aliceCookie })).status, 404);

  // Nav and chooser reflect the new name; export carries the new name/slug.
  const newHome = await req('GET', '/w/renamed-co/', { cookie: aliceCookie });
  assert.equal(newHome.status, 200);
  assert.match(newHome.text, /Renamed Co/);
  assert.match(newHome.text, /href="\/w\/renamed-co\/settings"/);
  const chooser = await req('GET', '/', { cookie: aliceCookie });
  assert.equal(chooser.status, 200);
  assert.match(chooser.text, /Renamed Co/);
  assert.match(chooser.text, /\/w\/renamed-co\//);

  const generated = generateApiKey();
  await store.createApiKey({
    id: 'key_rename', workspaceId: 'ws_rename', keyHash: generated.keyHash,
    prefix: generated.prefix, label: 'rename-export', createdBy: 'alice@example.com', now,
  });
  const exp = await req('GET', '/api/export', {
    headers: { authorization: `Bearer ${generated.key}` },
  });
  assert.equal(exp.status, 200, exp.text);
  assert.equal(exp.json.workspace.name, 'Renamed Co');
  assert.equal(exp.json.workspace.slug, 'renamed-co');
  assert.ok(exp.json.tasks.some((t) => t.id === 'tsk_rename'));

  // Rename does not break the last-owner guard.
  const lastOwner = await req('POST', `/w/renamed-co/settings/members/${alice.id}/role`, {
    cookie: aliceCookie, form: { role: 'member', _csrf: csrfFrom(newHome.text) },
  });
  assert.equal(lastOwner.status, 409);
  assert.equal((await store.getMembership('ws_rename', alice.id)).role, 'owner');
});

test('SQLite auth: audit trail covers sensitive actions and contains no secrets', async () => {
  const events = await store.listAuditEvents(null, { limit: 1000 });
  const actions = new Set(events.map((e) => e.action));
  for (const expected of [
    'auth.login', 'auth.login_denied', 'session.revoke',
    'invite.create', 'invite.claim', 'invite.revoke',
    'key.create', 'key.revoke', 'member.role', 'member.remove', 'workspace.rename',
  ]) {
    assert.ok(actions.has(expected), `missing audit action ${expected}`);
  }
  const removal = events.find((e) => e.action === 'member.remove');
  assert.ok(removal, 'member.remove audit event present');
  assert.equal(typeof removal.metadata.revoked_sessions, 'number');
  assert.ok(removal.metadata.revoked_sessions >= 1, 'SQLite removeMember reports revoked sessions');
  for (const e of events) {
    assert.ok(e.id, 'audit event has id');
    assert.ok(e.created_at, 'audit event has timestamp');
    assert.ok(e.request_id, 'audit event has request id');
    assert.ok(e.ip, 'audit event has ip');
  }
  const serialized = JSON.stringify(events);
  assert.doesNotMatch(serialized, /tnn_[A-Za-z0-9]{8}_[A-Za-z0-9]{32}/, 'no plaintext API key');
  assert.doesNotMatch(serialized, /__Host-tenon_session=/, 'no session cookie');
  // Append-only surface: no mutation helpers for audit events.
  assert.equal(store.updateAuditEvent, undefined);
  assert.equal(store.deleteAuditEvent, undefined);
});

test('SQLite auth: failed bearer auth is rate limited per IP before store lookup', async () => {
  let limited = null;
  for (let i = 0; i < 60; i += 1) {
    const res = await req('GET', '/api/queue', {
      headers: { authorization: 'Bearer tnn_AAAAAAAA_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' },
    });
    if (res.status === 429) { limited = res; break; }
    assert.equal(res.status, 401, res.text);
  }
  assert.ok(limited, 'expected 429 after repeated failed bearer attempts');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.match(limited.json.error, /failed authentication/i);
});

test('SQLite auth: /reports/:id requires a signed-in workspace member', async () => {
  const acmeWs = store.forWorkspace('ws_acme');
  await acmeWs.createReportRunIfAbsent({
    id: 'rr_auth_page',
    schedule_id: 'rs_auth',
    period_start: '2026-12-01T00:00:00.000Z',
    period_end: '2027-01-01T00:00:00.000Z',
    cadence: 'monthly',
    timezone: 'UTC',
    goal_scope: { mode: 'all', goal_ids: [] },
    channels: { mail: { enabled: true, to: ['alice@example.com'] }, chat: { enabled: false, target: null } },
    status: 'rendered',
    first_report: true,
    body_md: '# Tenon work log',
    body_html: '<h1>Tenon work log — Acme</h1><p>Auth page body</p>',
    created_at: '2027-01-01T09:00:00.000Z',
    updated_at: '2027-01-01T09:05:00.000Z',
  });

  const anon = await req('GET', '/reports/rr_auth_page');
  assert.equal(anon.status, 303);
  assert.match(anon.location, /^\/login\?redirect_to=/);

  const nonMember = await req('GET', '/reports/rr_auth_page', { cookie: bobCookie });
  assert.equal(nonMember.status, 404);
  assert.doesNotMatch(nonMember.text, /Auth page body/);

  const member = await req('GET', '/reports/rr_auth_page', { cookie: aliceCookie });
  assert.equal(member.status, 200, member.text);
  assert.match(member.text, /Auth page body/);
  assert.doesNotMatch(member.text, /<form[^>]+action="[^"]*reports/);

  const missing = await req('GET', '/reports/rr_missing', { cookie: aliceCookie });
  assert.equal(missing.status, 404);

  const settings = await req('GET', '/w/acme/settings', { cookie: aliceCookie });
  assert.equal(settings.status, 200, settings.text);
  assert.match(settings.text, /Work log reports/);
  assert.match(settings.text, /\/reports\/rr_auth_page/);
});
