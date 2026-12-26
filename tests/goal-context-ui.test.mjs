// Hosted UI: goal page Context4 context block (show / link / edit / clear).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goal-context-ui-'));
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

async function req(method, pathname, { cookie, headers = {}, form } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (form !== undefined) {
    h['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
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
  assert.ok(m, 'expected hidden _csrf field');
  return m[1];
}

async function login(email, { sub, name } = {}) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, {
    sub: sub || `sub_${email}`,
    email,
    email_verified: true,
    name: name || email.split('@')[0],
  });
  const cb = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    headers: { cookie: rawOidc.split(';')[0] },
  });
  assert.equal(cb.status, 303, cb.text);
  const cookie = cookiePairFrom(cb);
  assert.ok(cookie, `login cookie for ${email}`);
  return cookie;
}

const now = new Date().toISOString();
await store.createWorkspace({
  id: 'ws_ctx', name: 'Context Co', slug: 'ctx', ownerEmail: 'alice@example.com', createdBy: 'cli', now,
});
await store.createWorkspace({
  id: 'ws_ctx_other', name: 'Other', slug: 'ctxother', ownerEmail: 'carol@example.com', createdBy: 'cli', now,
});
await store.createInvite('ws_ctx', {
  id: 'inv_bob_ctx', email: 'bob@example.com', role: 'member', invitedBy: 'alice@example.com', now,
});

const ws = store.forWorkspace('ws_ctx');
await ws.createGoal({
  id: 'goal_absent', title: 'Absent context goal', outcome: 'No context yet',
  status_note: null, next_steps: null, context_ref: null, state: 'active',
  owner_agent: 'agent', target_date: null, actor: 'seed', now,
});
await ws.createGoal({
  id: 'goal_set', title: 'Set context goal', outcome: 'Has a context link',
  status_note: null, next_steps: null, context_ref: 'slava/tenon-onboarding', state: 'active',
  owner_agent: 'agent', target_date: null, actor: 'seed', now,
});
await ws.createGoal({
  id: 'goal_bad', title: 'Unparseable context goal', outcome: 'Old imported data',
  status_note: null, next_steps: null, context_ref: 'not-a-ref', state: 'active',
  owner_agent: 'agent', target_date: null, actor: 'seed', now,
});

const aliceCookie = await login('alice@example.com', { sub: 'sub_alice', name: 'Alice' });
const bobCookie = await login('bob@example.com', { sub: 'sub_bob', name: 'Bob' });
const carolCookie = await login('carol@example.com', { sub: 'sub_carol', name: 'Carol' });

test('goal page absent state: Not linked, no badge, Link a context form with hint', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_absent', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /Context4 context/);
  assert.match(page.text, /class="ctx-none">Not linked</);
  assert.doesNotMatch(page.text, /Not verified/);
  assert.doesNotMatch(page.text, /Open in Context4/);
  assert.match(page.text, /Optional\. Paste a Context4 pack link so agents load the same background before working this goal\./);
  assert.match(page.text, /<details class="ctx-edit"><summary>Link a context<\/summary>/);
  assert.match(page.text, /<form class="ctx-form" method="post" action="\/w\/ctx\/goals\/goal_absent">/);
  assert.match(page.text, /<label class="field">Context4 link/);
  assert.match(page.text, /name="context_ref" id="ctx-ref-input" maxlength="200" placeholder="login\/context-id"/);
  assert.match(page.text, /Context4 ids are case-sensitive\./);
  assert.match(page.text, />Save context</);
  assert.match(page.text, />Remove link</);
});

test('goal page set state: ref, neutral Not verified badge, viewer link, set helper, Edit', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_set', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<code class="ctx-ref">slava\/tenon-onboarding<\/code>/);
  assert.match(page.text, /<span class="badge ctx-badge">Not verified<\/span>/);
  assert.match(page.text, /href="https:\/\/context4\.tenon\.page\/view-context\?id=tenon-onboarding&amp;owner=slava"/);
  assert.match(page.text, /target="_blank" rel="noopener noreferrer">Open in Context4<span class="sr-only"> \(opens in new tab\)<\/span><\/a>/);
  assert.match(page.text, /Tenon stores this link but does not read Context4, so it cannot confirm the pack exists or that your agent can open it\. If it is missing or unreadable, agents continue without it\./);
  assert.match(page.text, /<details class="ctx-edit"><summary>Edit context link<\/summary>/);
  assert.match(page.text, /value="slava\/tenon-onboarding"/);
  assert.doesNotMatch(page.text, /role="alert"/);
});

test('goal index card shows a quiet Context4 line only when set', async () => {
  const page = await req('GET', '/w/ctx/', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<div class="ctx-line ctx-card-line"><span class="ctx-label">Context4<\/span><code class="ctx-ref">slava\/tenon-onboarding<\/code><span class="badge ctx-badge">Not verified<\/span><\/div>/);
  const cardFor = (id) => {
    const start = page.text.indexOf(`id="goal-${id}"`);
    assert.ok(start >= 0, `goal card ${id}`);
    const end = page.text.indexOf('<div class="card goal-card"', start + 1);
    return page.text.slice(start, end === -1 ? undefined : end);
  };
  assert.match(cardFor('goal_set'), /class="ctx-line ctx-card-line"/);
  assert.match(cardFor('goal_bad'), /class="ctx-line ctx-card-line"/);
  assert.doesNotMatch(cardFor('goal_absent'), /ctx-card-line/);
  // No link or edit control on the index card (the card is one stretched link).
  assert.doesNotMatch(cardFor('goal_set'), /ctx-card-line[\s\S]{0,300}<a /);
});

test('stored-but-unparseable ref renders raw text, badge, no outbound link, edit available', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_bad', { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<code class="ctx-ref">not-a-ref<\/code>/);
  assert.match(page.text, /<span class="badge ctx-badge">Not verified<\/span>/);
  assert.doesNotMatch(page.text, /Open in Context4/);
  assert.match(page.text, /<details class="ctx-edit"><summary>Edit context link<\/summary>/);
});

test('saving a viewer URL normalizes it and flashes saved', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_absent', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const post = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: aliceCookie,
    form: {
      _csrf: csrf,
      action: 'save',
      context_ref: 'https://context4.ai/view-context?id=tenon-onboarding&owner=slava',
    },
  });
  assert.equal(post.status, 303, post.text);
  assert.equal(post.location, '/w/ctx/goals/goal_absent?flash=context_saved');
  const row = await ws.getGoalRow('goal_absent');
  assert.equal(row.context_ref, 'slava/tenon-onboarding');

  const afterSave = await req('GET', post.location, { cookie: aliceCookie });
  assert.equal(afterSave.status, 200, afterSave.text);
  assert.match(afterSave.text, /Context4 context saved\./);
  assert.match(afterSave.text, /<code class="ctx-ref">slava\/tenon-onboarding<\/code>/);
});

test('clear and blank save both remove the ref and flash removed', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_set', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const clear = await req('POST', '/w/ctx/goals/goal_set', {
    cookie: aliceCookie,
    form: { _csrf: csrf, action: 'clear', context_ref: 'slava/tenon-onboarding' },
  });
  assert.equal(clear.status, 303, clear.text);
  assert.equal(clear.location, '/w/ctx/goals/goal_set?flash=context_removed');
  assert.equal((await ws.getGoalRow('goal_set')).context_ref, null);
  const afterClear = await req('GET', clear.location, { cookie: aliceCookie });
  assert.match(afterClear.text, /Context4 context removed\./);
  assert.match(afterClear.text, /class="ctx-none">Not linked</);

  // Blank save also clears.
  const setPage = await req('GET', '/w/ctx/goals/goal_absent', { cookie: aliceCookie });
  const csrf2 = csrfFrom(setPage.text);
  const set = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: aliceCookie,
    form: { _csrf: csrf2, action: 'save', context_ref: 'slava/tenon-onboarding' },
  });
  assert.equal(set.status, 303, set.text);
  const blank = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: aliceCookie,
    form: { _csrf: csrf2, action: 'save', context_ref: '   ' },
  });
  assert.equal(blank.status, 303, blank.text);
  assert.equal(blank.location, '/w/ctx/goals/goal_absent?flash=context_removed');
  assert.equal((await ws.getGoalRow('goal_absent')).context_ref, null);
});

test('invalid input returns 400 with inline error, preserved value, aria-invalid, autofocus, open details', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_absent', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const bad = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: aliceCookie,
    form: { _csrf: csrf, action: 'save', context_ref: 'https://example.com/not-context4' },
  });
  assert.equal(bad.status, 400, bad.text);
  assert.match(bad.text, /<details class="ctx-edit" open>/);
  assert.match(bad.text, /value="https:\/\/example\.com\/not-context4"/);
  assert.match(bad.text, /aria-invalid="true" autofocus/);
  assert.match(bad.text, /aria-describedby="ctx-ref-hint ctx-ref-error"/);
  assert.match(bad.text, /<p class="ctx-error" id="ctx-ref-error" role="alert">That does not look like a Context4 link\. Use login\/context-id or paste the pack&#39;s context4\.ai link\.<\/p>/);
  assert.equal((await ws.getGoalRow('goal_absent')).context_ref, null);
});

test('CSRF, same-origin, anonymous and non-member POSTs are rejected', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_absent', { cookie: aliceCookie });
  const csrf = csrfFrom(page.text);
  const form = { _csrf: csrf, action: 'save', context_ref: 'slava/tenon-onboarding' };

  const anon = await req('POST', '/w/ctx/goals/goal_absent', { form });
  assert.equal(anon.status, 401);

  const outsider = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: carolCookie, form: { ...form, _csrf: 'anything' },
  });
  assert.equal(outsider.status, 404);

  const noToken = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: aliceCookie, form: { action: 'save', context_ref: 'slava/tenon-onboarding' },
  });
  assert.equal(noToken.status, 403);
  const badToken = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: aliceCookie, form: { ...form, _csrf: 'wrong' },
  });
  assert.equal(badToken.status, 403);
  const crossOrigin = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: aliceCookie, headers: { origin: 'http://evil.example' }, form,
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await ws.getGoalRow('goal_absent')).context_ref, null);
});

test('any signed-in member can edit the context link', async () => {
  const page = await req('GET', '/w/ctx/goals/goal_absent', { cookie: bobCookie });
  assert.equal(page.status, 200, page.text);
  const csrf = csrfFrom(page.text);
  const saved = await req('POST', '/w/ctx/goals/goal_absent', {
    cookie: bobCookie,
    form: { _csrf: csrf, action: 'save', context_ref: 'slava/tenon-onboarding' },
  });
  assert.equal(saved.status, 303, saved.text);
  assert.equal((await ws.getGoalRow('goal_absent')).context_ref, 'slava/tenon-onboarding');
});
