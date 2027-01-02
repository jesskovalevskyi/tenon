// Flows showcase public page + import (tsk_2f3060417e2b): read-only public page,
// Import CTA/dialog, POST /public/flows/:id/import, editor import flash, list Public badge.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  SESSION_COOKIE, hashSessionId, buildSessionCookieValue,
} from '../lib/auth.mjs';
import { PUBLIC_FLOWS_CSS, renderFlowEditorBody } from '../lib/flows-ui.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-flows-showcase-public-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie, headers = {}, json } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let body;
  if (json !== undefined) {
    h['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + pathname, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, headers: res.headers, text, json: parsed, location: res.headers.get('location') };
}

const now = '2027-01-02T09:00:00.000Z';
const alice = await store.upsertUser({ googleSub: 'sub_alice', email: 'alice@example.com', name: 'Alice', now });
const bob = await store.upsertUser({ googleSub: 'sub_bob', email: 'bob@example.com', name: 'Bob', now });
await store.createWorkspace({ id: 'ws_acme', name: 'Acme Workspace', slug: 'acme', ownerUserId: alice.id, createdBy: 'cli', now });
await store.createWorkspace({ id: 'ws_beta', name: 'Beta Workspace', slug: 'beta', ownerUserId: bob.id, createdBy: 'cli', now });

const acme = store.forWorkspace('ws_acme');
await acme.createGoal({
  id: 'goal_acme', title: 'Weekly brief', outcome: 'A brief', status_note: null, next_steps: null,
  state: 'active', owner_agent: 'jess', target_date: null, actor: 'seed', now,
});
const beta = store.forWorkspace('ws_beta');
await beta.createGoal({
  id: 'goal_beta', title: 'Beta goal', outcome: 'x', status_note: null, next_steps: null,
  state: 'active', owner_agent: 'jess', target_date: null, actor: 'seed', now,
});

const publicDef = {
  steps: [
    { id: 'stp_research', kind: 'agent', name: 'Research', agent_handle: 'researcher', prompt: 'Research the last 24h of news on AI chips and summarize the top 5.\nSecond line.', timeout_hours: 24 },
    { id: 'stp_brief', kind: 'agent', name: 'Brief', agent_handle: 'jess', prompt: 'Write brief', timeout_hours: 24 },
    { id: 'stp_user', kind: 'user', name: 'User' },
  ],
  edges: [
    { from_step_id: 'stp_research', to_step_id: 'stp_brief' },
    { from_step_id: 'stp_brief', to_step_id: 'stp_user' },
  ],
  start_step_id: 'stp_research',
};
const publicFlow = await acme.createFlow({
  id: 'flw_pub1',
  name: 'Weekly news brief',
  goal_id: 'goal_acme',
  description: 'A daily 3-step brief: research the news, draft the brief, then send it to you.',
  runner_agent: 'researcher',
  definition: publicDef,
  metadata: {},
  is_public: true,
  published_at: now,
  created_by: 'seed',
  now,
});
assert.ok(publicFlow);

const privateFlow = await acme.createFlow({
  id: 'flw_priv1', name: 'Private flow', goal_id: 'goal_acme', runner_agent: 'jess',
  definition: { steps: [{ id: 'a', kind: 'agent', name: 'A', agent_handle: 'jess', prompt: 'p', timeout_hours: 24 }], edges: [], start_step_id: 'a' },
  metadata: {}, is_public: false, published_at: null, created_by: 'seed', now,
});
assert.ok(privateFlow);

const emptyPublicFlow = await acme.createFlow({
  id: 'flw_pub_empty', name: 'Empty public flow', goal_id: 'goal_acme', runner_agent: 'jess',
  definition: { steps: [], edges: [], start_step_id: null },
  metadata: {}, is_public: true, published_at: now, created_by: 'seed', now,
});
assert.ok(emptyPublicFlow);

// Sessions (auth is google; insert rows directly, no OIDC round trip).
const secret = process.env.TENON_SESSION_SECRET;
await store.createSession({
  idHash: hashSessionId('sess-alice'),
  userId: alice.id,
  csrfToken: 'csrf-alice',
  createdAt: now,
  expiresAt: '2099-01-01T00:00:00.000Z',
});
const aliceCookie = `${SESSION_COOKIE}=${buildSessionCookieValue('sess-alice', secret)}`;
await store.createSession({
  idHash: hashSessionId('sess-bob'),
  userId: bob.id,
  csrfToken: 'csrf-bob',
  createdAt: now,
  expiresAt: '2099-01-01T00:00:00.000Z',
});
const bobCookie = `${SESSION_COOKIE}=${buildSessionCookieValue('sess-bob', secret)}`;

test('anonymous public page: header block, read-only canvas, Steps list, Import link to login', async () => {
  const res = await req('GET', '/public/flows/flw_pub1');
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('cache-control'), /max-age=60/);
  const html = res.text;
  // Public Tenon header: Home / Agent docs / Skill, Sign in; footer; no workspace nav.
  assert.match(html, /<header class="site-header">/);
  assert.match(html, /<a href="\/">Home<\/a>\s*<a href="\/agents\.md">Agent docs<\/a>\s*<a href="\/skill\.md">Skill<\/a>/);
  assert.match(html, /<a class="flows-btn" href="\/login">Sign in<\/a>/);
  assert.match(html, /<footer class="flows-public-footer">/);
  assert.doesNotMatch(html, /data-flows-editor/);
  // Header block.
  assert.match(html, /<span class="flows-badge">Public flow<\/span> <span class="flows-public-version">v1<\/span>/);
  assert.match(html, /<h1>Weekly news brief<\/h1>/);
  assert.match(html, /A daily 3-step brief: research the news, draft the brief, then send it to you\./);
  assert.match(html, /Published by Acme Workspace · Updated Jan 2, 2027/);
  assert.match(html, /<a class="flows-btn primary" href="\/login\?redirect_to=%2Fpublic%2Fflows%2Fflw_pub1%3Fimport%3D1">Import flow<\/a>/);
  assert.match(html, /Copies into your workspace as a private flow\./);
  // Canvas: view bar + aria-hidden canvas with start/User cards, no ports/flag/tabindex.
  assert.match(html, /<div class="flows-public-bar"><span class="flows-public-bar-label">Flow<\/span><span class="flows-public-bar-mode">Read-only<\/span><\/div>/);
  assert.match(html, /<div class="flows-public-canvas" aria-hidden="true" style="width:\d+px;height:\d+px">/);
  assert.match(html, /<div class="flows-step-card is-start" data-step-id="stp_research"[^>]*data-start="1"[^>]*style="left:/);
  assert.match(html, /<div class="flows-step-card is-user" data-step-id="stp_user"[^>]*data-step-kind="user"/);
  assert.doesNotMatch(html, /class="flows-port/);
  assert.doesNotMatch(html, /data-set-start/);
  assert.doesNotMatch(html, /tabindex="0" aria-label="Step:/);
  // Steps list: count, start pill, user badge, full prompt pre-wrap text, From/To meta.
  assert.match(html, /<h2 id="flows-public-steps-title">Steps<\/h2><span class="flows-public-steps-count">3 steps<\/span>/);
  assert.match(html, /<span class="flows-start-pill flows-start-pill-static">START<\/span>/);
  assert.match(html, /<span class="flows-user-badge">Delivers to user<\/span>/);
  assert.match(html, /<p class="flows-public-step-prompt">Research the last 24h of news on AI chips and summarize the top 5\.\nSecond line\.<\/p>/);
  assert.match(html, /From: start · To: Brief/);
  assert.match(html, /From: Research · To: User/);
  assert.match(html, /From: Brief · End of flow/);
  // Never: editor/run/schedule controls, workspace id/slug, goal, runner, created_by.
  assert.doesNotMatch(html, /Save<\/button>|Delete flow|Ask agent to run|Schedule|data-save-flow|data-ask-run/);
  assert.doesNotMatch(html, /ws_acme|goal_acme|goal_beta|created_by|"runner_agent"|researcher · /);
  // No dialog for anonymous visitors.
  assert.doesNotMatch(html, /data-import-dialog/);
});

test('public page 404 and empty states, non-GET 405, API cache and no CORS wildcard', async () => {
  const priv = await req('GET', '/public/flows/flw_priv1');
  assert.equal(priv.status, 404, priv.text);
  assert.match(priv.text, /<h1>This flow isn't public\.<\/h1>/);
  assert.match(priv.text, /It may have been made private or removed\./);
  assert.match(priv.text, /<a href="\/">Open Tenon<\/a>/);
  assert.doesNotMatch(priv.text, /Private flow/, 'no flow details leaked');
  const missing = await req('GET', '/public/flows/flw_nope');
  assert.equal(missing.status, 404);

  const post = await req('POST', '/public/flows/flw_pub1');
  assert.equal(post.status, 405);

  const empty = await req('GET', '/public/flows/flw_pub_empty');
  assert.equal(empty.status, 200, empty.text);
  assert.match(empty.text, /This flow has no steps yet\./);
  assert.match(empty.text, /Import flow/);
  assert.doesNotMatch(empty.text, /<section class="flows-public-steps-wrap"/);

  const api = await req('GET', '/api/public/flows/flw_pub1');
  assert.equal(api.status, 200);
  assert.match(api.headers.get('cache-control'), /max-age=60/);
  assert.equal(api.headers.get('access-control-allow-origin'), null);
  assert.equal(api.json.definition.start_step_id, 'stp_research');
  assert.equal(api.json.definition.steps[2].kind, 'user');
  assert.deepEqual(api.json.layout, {}); // layout is top-level read data, never inside definition
  assert.equal(api.json.definition.layout, undefined);
  const apiPriv = await req('GET', '/api/public/flows/flw_priv1');
  assert.equal(apiPriv.status, 404);
});

test('signed-in public page: Open Tenon, Import button, dialog with workspaces, goals and CSRF', async () => {
  const res = await req('GET', '/public/flows/flw_pub1', { cookie: aliceCookie });
  assert.equal(res.status, 200, res.text);
  // The signed-in variant carries the CSRF token and private workspace/goal names:
  // it must not be publicly cacheable like the anonymous page.
  assert.match(res.headers.get('cache-control') || '', /private/);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  const html = res.text;
  assert.match(html, /<a class="flows-btn" href="\/">Open Tenon<\/a>/);
  assert.match(html, /<button type="button" class="flows-btn primary" data-open-import>Import flow<\/button>/);
  assert.match(html, /data-import-dialog role="dialog" aria-modal="true" aria-labelledby="flows-import-title" hidden data-public-flow-id="flw_pub1" data-csrf="csrf-alice" data-import-url="\/public\/flows\/flw_pub1\/import"/);
  assert.match(html, /<h2 id="flows-import-title">Import &quot;Weekly news brief&quot;<\/h2>/);
  assert.match(html, /This copies the flow into your workspace as a private flow\. Schedules and run history aren't copied\./);
  assert.match(html, /<label class="flows-field" for="flows-import-workspace">Workspace/);
  assert.match(html, /<label class="flows-field" for="flows-import-goal">Goal/);
  assert.match(html, /<small data-import-goal-help>The imported flow is saved under this goal\.<\/small>/);
  assert.match(html, /<option value="ws_acme" data-slug="acme" data-goals-url="\/w\/acme\/" data-goals="\[\{&quot;id&quot;:&quot;goal_acme&quot;,&quot;title&quot;:&quot;Weekly brief&quot;\}\]"/);
  assert.match(html, /data-import-error hidden>Couldn't import this flow\. Try again\.<\/div>/);
  assert.match(html, /data-import-confirm disabled>Import flow<\/button>/);
  // Only workspaces alice owns/administer (ws_acme), not bob's beta.
  assert.doesNotMatch(html, /value="ws_beta"/);
  // Bob owns only beta, so his dialog lists beta, not acme.
  const bobPage = await req('GET', '/public/flows/flw_pub1', { cookie: bobCookie });
  assert.match(bobPage.text, /<option value="ws_beta" data-slug="beta"/);
  assert.doesNotMatch(bobPage.text, /<option value="ws_acme"/);
});

test('import: session + CSRF + Idempotency-Key required; copies definition privately; replay returns same flow', async () => {
  const url = '/public/flows/flw_pub1/import';
  const body = { workspace_id: 'ws_acme', goal_id: 'goal_acme' };
  // No session.
  const anon = await req('POST', url, { json: body, headers: { origin: base, 'idempotency-key': 'k-anon' } });
  assert.equal(anon.status, 401, anon.text);
  // No CSRF.
  const noCsrf = await req('POST', url, { cookie: aliceCookie, json: body, headers: { origin: base, 'idempotency-key': 'k-nocsrf' } });
  assert.equal(noCsrf.status, 403, noCsrf.text);
  // No Idempotency-Key.
  const noKey = await req('POST', url, { cookie: aliceCookie, json: { ...body, _csrf: 'csrf-alice' }, headers: { origin: base } });
  assert.equal(noKey.status, 400, noKey.text);
  assert.equal(noKey.json.code, 'idempotency_key_required');
  // Not a member of the target workspace.
  const other = await req('POST', url, { cookie: aliceCookie, json: { workspace_id: 'ws_beta', goal_id: 'goal_beta', _csrf: 'csrf-alice' }, headers: { origin: base, 'idempotency-key': 'k-other' } });
  assert.equal(other.status, 404, other.text);

  const ok = await req('POST', url, {
    cookie: aliceCookie,
    json: { ...body, _csrf: 'csrf-alice' },
    headers: { origin: base, 'idempotency-key': 'k-1' },
  });
  assert.equal(ok.status, 201, ok.text);
  const out = ok.json;
  assert.equal(out.ok, true);
  assert.match(out.flow_id, /^flw_/);
  assert.equal(out.flow_url, `/w/acme/flows/${out.flow_id}?flash=imported`);

  const row = await acme.getFlowRow(out.flow_id);
  assert.equal(row.version, 1);
  assert.equal(row.is_public ? 1 : 0, 0, 'imported copy is private');
  assert.equal(row.goal_id, 'goal_acme');
  assert.equal(row.runner_agent, 'researcher');
  assert.equal(row.created_by, 'alice@example.com');
  assert.equal(row.desired_schedule, null);
  const def = JSON.parse(row.definition_json);
  assert.equal(def.start_step_id, 'stp_research');
  assert.equal(def.steps[2].kind, 'user');
  assert.equal(def.steps[0].prompt, publicDef.steps[0].prompt);
  assert.deepEqual(JSON.parse(row.layout_json || '{}'), {}, 'layout is not imported');
  // The source flow is untouched.
  const src = await acme.getFlowRow('flw_pub1');
  assert.equal(src.version, 1);

  // Replay with the same Idempotency-Key returns the same flow.
  const replay = await req('POST', url, {
    cookie: aliceCookie,
    json: { ...body, _csrf: 'csrf-alice' },
    headers: { origin: base, 'idempotency-key': 'k-1' },
  });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.flow_id, out.flow_id);
  assert.equal(replay.json.flow_url, out.flow_url);
});

test('import lands on the editor with the flash banner; list shows the Public badge only on public flows', async () => {
  const ok = await req('POST', '/public/flows/flw_pub1/import', {
    cookie: aliceCookie,
    json: { workspace_id: 'ws_acme', goal_id: 'goal_acme', _csrf: 'csrf-alice' },
    headers: { origin: base, 'idempotency-key': 'k-flash' },
  });
  assert.equal(ok.status, 201, ok.text);
  const page = await req('GET', ok.json.flow_url, { cookie: aliceCookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<div class="flows-banner ok" role="status" data-import-flash>Flow imported\. It's private until you publish it\.<\/div>/);
  assert.match(page.text, /class="flows-btn flows-visibility-btn" data-visibility-toggle>/);
  assert.match(page.text, /Private<\/button>/);

  const list = await req('GET', '/w/acme/flows', { cookie: aliceCookie });
  assert.equal(list.status, 200, list.text);
  const pubRow = list.text.slice(list.text.indexOf('data-flow-id="flw_pub1"'), list.text.indexOf('data-flow-id="flw_pub1"') + 900);
  assert.match(pubRow, /<span class="flows-badge">Public<\/span>/);
  const privRow = list.text.slice(list.text.indexOf('data-flow-id="flw_priv1"'), list.text.indexOf('data-flow-id="flw_priv1"') + 900);
  assert.doesNotMatch(privRow, /<span class="flows-badge">Public<\/span>/);
  const importedRow = list.text.slice(list.text.indexOf(`data-flow-id="${ok.json.flow_id}"`), list.text.indexOf(`data-flow-id="${ok.json.flow_id}"`) + 900);
  assert.doesNotMatch(importedRow, /<span class="flows-badge">Public<\/span>/);
});

test('non-owner visibility control is disabled with the owner/admin title', () => {
  const html = renderFlowEditorBody({
    ctx: { base: '' },
    flow: { id: 'flw_x', name: 'X', goal_id: 'g', runner_agent: 'jess', definition_json: publicDef, is_public: false },
    agents: [],
    canPublish: false,
    publicUrl: 'https://tenon.page/public/flows/flw_x',
  });
  assert.match(html, /<button type="button" class="flows-btn flows-visibility-btn" data-visibility-toggle disabled title="Only workspace owners and admins can publish\.">/);
});

test('public page JS and CSS carry the import dialog and responsive rules', async () => {
  const js = await req('GET', '/assets/flows-public.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.doesNotThrow(() => new vm.Script(js.text));
  assert.match(js.text, /data-import-dialog/);
  assert.match(js.text, /Idempotency-Key/);
  assert.match(js.text, /Choose a goal…/);
  assert.match(js.text, /Create a goal first to import this flow\./);
  assert.match(js.text, /The imported flow is saved under this goal\./);
  assert.match(js.text, /Importing…/);
  assert.match(js.text, /import=1/);
  // Design CSS: read-only cards, start/user, mobile hides the canvas and shows Steps.
  assert.match(PUBLIC_FLOWS_CSS, /\.flows-public h1 \{ margin: 0 0 8px; font-size: 1\.65rem; line-height: 1\.2;/);
  assert.match(PUBLIC_FLOWS_CSS, /\.flows-step-card\.is-start \{ border-color: #F5A524;/);
  assert.match(PUBLIC_FLOWS_CSS, /\.flows-step-card\.is-user \{ border: 2px solid #0D9488; background: #F0FDFA; padding: 11px; \}/);
  assert.match(PUBLIC_FLOWS_CSS, /\.flows-public-step-prompt \{[^}]*white-space: pre-wrap;/);
  assert.match(PUBLIC_FLOWS_CSS, /@media \(max-width: 767px\) \{[\s\S]*?\.flows-public-headmain \{ flex: 0 0 auto; \}[\s\S]*?\.flows-public-canvas-wrap \{ display: none; \}/);
  assert.match(PUBLIC_FLOWS_CSS, /@media \(max-width: 767px\) \{[\s\S]*?\.flows-public-cta \.flows-btn \{ width: 100%; \}/);
  assert.match(PUBLIC_FLOWS_CSS, /\.flows-public-cta \.flows-btn \{ min-width: 170px; \}/);
  assert.match(PUBLIC_FLOWS_CSS, /\.flows-modal-card \{ width: 100%; max-width: 480px;/);
});

// U2 S4: /public/flows/:id/import is POST-only. Other methods must be 405 with
// Allow: POST before any same-origin/session/body/CSRF work, in both routers.
test('import: non-POST methods get 405 Allow: POST and import nothing', async () => {
  const url = '/public/flows/flw_pub1/import';
  const countBefore = (await acme.listFlows()).length;
  const payload = { workspace_id: 'ws_acme', goal_id: 'goal_acme', _csrf: 'csrf-alice' };
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const res = await req(method, url, {
      cookie: aliceCookie,
      json: payload,
      headers: { origin: base, 'idempotency-key': `k-method-${method}` },
    });
    assert.equal(res.status, 405, `${method}: ${res.status} ${res.text}`);
    assert.equal(res.headers.get('allow'), 'POST', `${method} Allow`);
    assert.equal(res.json && res.json.code, 'method_not_allowed', `${method} body: ${res.text}`);
  }
  const get = await req('GET', url, { cookie: aliceCookie });
  assert.equal(get.status, 405, get.text);
  assert.equal(get.headers.get('allow'), 'POST');
  // Method check comes before auth: an anonymous PUT is 405, not 401.
  const anonPut = await req('PUT', url, { json: payload, headers: { origin: base } });
  assert.equal(anonPut.status, 405, anonPut.text);
  assert.equal((await acme.listFlows()).length, countBefore, 'no flow was imported');
  // POST is unchanged (no session -> 401).
  const post = await req('POST', url, { json: payload, headers: { origin: base, 'idempotency-key': 'k-method-post' } });
  assert.equal(post.status, 401, post.text);
});
