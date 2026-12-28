// Spaces M0.4 UI: overview, service cards, services detail and archive/restore
// controls. Pure renderer contract tests plus SQLite server route tests.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { buildServiceCards } from '../lib/spaces-core.mjs';
import {
  SPACES_CSS,
  renderWorkspaceOverviewPage,
  renderServicesPage,
  renderSettingsPage,
} from '../spaces/ui.mjs';

const ctx = {
  user: { email: 'kit@example.com', name: 'Kit' },
  csrf: 'csrf-test-token',
};

function assertSafeShell(html) {
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<img src="\/logo\.svg"/);
  assert.doesNotMatch(html, /<link[^>]+rel="stylesheet"/i);
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.match(html, /:focus-visible/);
  assert.match(html, /@media \(max-width: 640px\)/);
  assert.doesNotMatch(html, /\sstyle="/);
}

function fixtureServices() {
  return buildServiceCards({
    workspace: { id: 'ws_alpha', slug: 'alpha' },
    usage: {
      tasks: {
        counts: { tasks: 0, goals: 0, open_action_items: 0, queue: 0 },
        updated_at: '2026-12-27T10:00:00.000Z',
        heartbeat_at: '2026-12-27T10:30:00.000Z',
      },
      workforce: {
        counts: { employees: 14, teams: 6, positions: 14, reporting_edges: 20 },
        updated_at: '2026-12-27T11:00:00.000Z',
        last_sync_at: null,
      },
      context4: {
        goals: 1,
        employees: 2,
        total: 3,
        last_activity_at: '2026-12-27T11:45:00.000Z',
      },
    },
    urls: {
      tenon: 'https://tenon.page',
      workforce: 'https://crew.tenon.page',
      context4: 'https://context4.tenon.page',
    },
  });
}

// --- pure renderer contract ------------------------------------------------

test('overview: role, member count, five service cards, counts, links and not-used labels', () => {
  const html = renderWorkspaceOverviewPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner', archived_at: null },
    services: fixtureServices(),
    memberCount: 3,
  });
  assertSafeShell(html);
  assert.match(html, /<h1>Alpha<\/h1>/);
  assert.match(html, /Your role: <span class="badge role-owner">owner<\/span> · 3 members/);
  assert.match(html, /href="\/w\/alpha\/settings"[^>]*>Workspace settings<\/a>/);
  assert.match(html, /href="\/w\/alpha\/services"[^>]*>Service usage details<\/a>/);
  assert.match(html, /href="\/w\/alpha" aria-current="page">Overview<\/a>/);

  for (const service of ['tasks', 'workforce', 'context4', 'workflows', 'boxwith']) {
    assert.match(html, new RegExp(`data-service="${service}"`));
  }
  assert.match(html, /<h3 class="service-name">Tasks<\/h3>/);
  assert.match(html, /<dt>Tasks<\/dt><dd>0<\/dd>/);
  assert.match(html, /<h3 class="service-name">Workforce<\/h3>/);
  assert.match(html, /<dt>Employees<\/dt><dd>14<\/dd>/);
  assert.match(html, /<dt>Teams<\/dt><dd>6<\/dd>/);
  assert.match(html, /data-service="context4" data-status="referenced_only"/);
  assert.match(html, /class="service-state is-referenced_only">referenced only<\/span>/);
  assert.match(html, /<dt>Total pointers<\/dt><dd>3<\/dd>/);
  assert.match(html, /data-service="workflows" data-status="not_used"/);
  assert.match(html, /data-service="boxwith" data-status="not_used"/);
  assert.match(html, /class="service-state is-not_used">not used<\/span>/);

  assert.match(html, /href="https:\/\/tenon\.page\/w\/alpha\/" rel="noopener">Open Tasks<\/a>/);
  assert.match(html, /href="https:\/\/crew\.tenon\.page\/w\/alpha\/" rel="noopener">Open Workforce<\/a>/);
  assert.match(html, /href="https:\/\/context4\.tenon\.page" rel="noopener">Open Context4<\/a>/);
  assert.doesNotMatch(html, />Open Workflows<\/a>/);
  assert.doesNotMatch(html, />Open BoxWith<\/a>/);
});

test('overview: archived state is visible with badge and banner', () => {
  const html = renderWorkspaceOverviewPage({
    ctx,
    workspace: {
      id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner',
      archived_at: '2026-12-28T00:00:00.000Z',
    },
    services: fixtureServices(),
    memberCount: 3,
  });
  assert.match(html, /class="badge badge-archived">Archived<\/span>/);
  assert.match(html, /class="banner archived" role="status"/);
  assert.match(html, /This workspace is archived\./);
  assert.match(html, /Restore it from workspace settings\./);
});

test('services detail page: cards with counts, last activity, links and back link', () => {
  const html = renderServicesPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'member' },
    services: fixtureServices(),
  });
  assertSafeShell(html);
  assert.match(html, /<h1>Services<\/h1>/);
  assert.match(html, /href="\/w\/alpha">← Workspace overview<\/a>/);
  assert.match(html, /href="\/w\/alpha\/services" aria-current="page">Services<\/a>/);
  assert.match(html, /<dt>Employees<\/dt><dd>14<\/dd>/);
  assert.match(html, /Last activity: <time datetime="2026-12-27T10:30:00\.000Z">/);
  assert.match(html, /Last activity: <time datetime="2026-12-27T11:45:00\.000Z">/);
  assert.match(html, /class="service-state is-referenced_only">referenced only<\/span>/);
  assert.match(html, /Usage counts only/);
});

test('settings: owner/admin active sees typed-slug archive form and no restore', () => {
  for (const role of ['owner', 'admin']) {
    const html = renderSettingsPage({
      ctx,
      workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role },
    });
    assert.match(html, /id="archive-workspace-form"/);
    assert.match(html, /action="\/w\/alpha\/archive"/);
    assert.match(html, /<label for="archive-confirm-slug">Type the workspace slug to confirm<\/label>/);
    assert.match(html, /name="confirm_slug"/);
    assert.match(html, /<button type="submit" class="btn danger">Archive workspace<\/button>/);
    assert.match(html, /name="_csrf" value="csrf-test-token"/);
    assert.doesNotMatch(html, /id="restore-workspace-form"/);
    assert.doesNotMatch(html, /action="\/w\/alpha\/restore"/);
  }
});

test('settings: archived owner/admin sees restore form, badge and banner, no archive form', () => {
  const html = renderSettingsPage({
    ctx,
    workspace: {
      id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner',
      archived_at: '2026-12-28T00:00:00.000Z',
    },
  });
  assert.match(html, /id="restore-workspace-form"/);
  assert.match(html, /action="\/w\/alpha\/restore"/);
  assert.match(html, /<button type="submit" class="btn primary">Restore workspace<\/button>/);
  assert.doesNotMatch(html, /id="archive-workspace-form"/);
  assert.match(html, /class="badge badge-archived">Archived<\/span>/);
  assert.match(html, /class="banner archived" role="status"/);
});

test('settings: member sees no archive or restore controls in either state', () => {
  for (const workspace of [
    { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'member' },
    {
      id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'member',
      archived_at: '2026-12-28T00:00:00.000Z',
    },
  ]) {
    const html = renderSettingsPage({ ctx, workspace });
    assert.doesNotMatch(html, /id="archive-workspace-form"/);
    assert.doesNotMatch(html, /id="restore-workspace-form"/);
    assert.doesNotMatch(html, /action="\/w\/alpha\/archive"/);
    assert.doesNotMatch(html, /action="\/w\/alpha\/restore"/);
    assert.doesNotMatch(html, />Archive workspace<\/button>/);
    assert.doesNotMatch(html, />Restore workspace<\/button>/);
    assert.doesNotMatch(html, /id="workspace-settings-form"/);
    assert.doesNotMatch(html, />Save changes<\/button>/);
  }
});

test('settings: wrong typed slug shows a confirm_slug error and preserves the value', () => {
  const html = renderSettingsPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' },
    values: { name: 'Alpha', slug: 'alpha', confirm_slug: 'wrong' },
    error: 'Typed slug does not match this workspace',
    errorCode: 'slug_mismatch',
    status: 400,
  });
  assert.match(html, /id="archive-confirm-slug"[^>]*aria-invalid="true"/);
  assert.match(html, /data-error-for="confirm_slug" role="alert">That does not match the workspace slug\.<\/p>/);
  assert.match(html, /value="wrong"/);
  assert.doesNotMatch(html, /id="workspace-slug"[^>]*aria-invalid="true"/);
});

test('320px responsive rules and tap targets are present', () => {
  assert.match(SPACES_CSS, /@media \(max-width: 360px\)/);
  assert.match(SPACES_CSS, /\.service-counts/);
  assert.match(SPACES_CSS, /\.service-head/);
  assert.match(SPACES_CSS, /min-height: 44px/);
  assert.match(SPACES_CSS, /overflow-wrap: anywhere/);
  const html = renderWorkspaceOverviewPage({
    ctx,
    workspace: { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' },
    services: fixtureServices(),
    memberCount: 1,
  });
  assert.match(html, /@media \(max-width: 360px\)/);
});

// --- server route tests ----------------------------------------------------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-archive-ui-'));
const DB_PATH = path.join(tmpDir, 'spaces.sqlite');
const SSO_KEY = 'test-spaces-archive-ui-sso-key-0123456789abcdef0123456789';
const SESSION_SECRET = 'test-spaces-archive-ui-session-secret-0123456789abcdef0123456789';

process.env.SPACES_DB = DB_PATH;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.SPACES_STORE = 'sqlite';
process.env.SPACES_AUTH = 'tenon-sso';
process.env.SPACES_SSO_KEY = SSO_KEY;
process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
process.env.SPACES_TENON_URL = 'https://tenon.page';
process.env.SPACES_WORKFORCE_URL = 'https://crew.tenon.page';
process.env.SPACES_CONTEXT4_URL = 'https://context4.tenon.page';
process.env.SPACES_LOGIN_LIMIT = '10000';
process.env.SPACES_API_LIMIT = '10000';
process.env.SPACES_WRITE_LIMIT = '10000';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;

const { server, store } = await import('../spaces/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;
const testDb = new DatabaseSync(DB_PATH);

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { testDb.close(); } catch { /* ignore */ }
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { cookie = null, headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    location: res.headers.get('location'),
    setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
  };
}

function cookieFrom(res, name) {
  const raw = res.setCookies.find((c) => c.startsWith(`${name}=`));
  return raw ? raw.split(';')[0] : null;
}

async function ssoLogin(sub, email, name = null) {
  const token = signSpacesServiceToken({ sub, email, name }, SSO_KEY);
  const res = await req('POST', '/auth/sso', {
    headers: { origin: 'https://tenon.page', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
  });
  assert.equal(res.status, 303, res.text);
  const cookie = cookieFrom(res, '__Host-spaces_session');
  assert.ok(cookie, 'SSO must set __Host-spaces_session');
  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  return { cookie, csrf: session.json.csrf_token };
}

async function postForm(pathname, { cookie, csrf, fields = {} }) {
  const body = new URLSearchParams({ _csrf: csrf, ...fields }).toString();
  return req('POST', pathname, {
    cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
}

async function ensureUser(sub, email, name) {
  return store.upsertUser({ googleSub: sub, email, name });
}

const owner = await ensureUser('sub_ui_owner', 'ui-owner@example.com', 'Owner');
await store.createWorkspace({
  id: 'ws_ui',
  name: 'UI Space',
  slug: 'ui-space',
  actor: 'ui-owner@example.com',
  ownerUserId: owner.id,
  auditId: 'aud_ui_ws',
});
const admin = await ensureUser('sub_ui_admin', 'ui-admin@example.com', 'Admin');
const member = await ensureUser('sub_ui_member', 'ui-member@example.com', 'Member');
const stranger = await ensureUser('sub_ui_stranger', 'ui-stranger@example.com', 'Stranger');
await store.addMember('ws_ui', admin.id, 'admin');
await store.addMember('ws_ui', member.id, 'member');

const ownerLogin = await ssoLogin('sub_ui_owner', 'ui-owner@example.com', 'Owner');
const adminLogin = await ssoLogin('sub_ui_admin', 'ui-admin@example.com', 'Admin');
const memberLogin = await ssoLogin('sub_ui_member', 'ui-member@example.com', 'Member');
const strangerLogin = await ssoLogin('sub_ui_stranger', 'ui-stranger@example.com', 'Stranger');

// Seed the service-usage summaries and Context4 pointers.
testDb.prepare(
  'INSERT OR REPLACE INTO workspace_state (workspace_id, key, data, updated_at) VALUES (?, ?, ?, ?)'
).run('ws_ui', 'summary', JSON.stringify({
  workspace_id: 'ws_ui',
  counts: {
    tasks: 0,
    goals: 0,
    open_action_items: 0,
    queue: 0,
    by_state: { scheduled: 0, waiting_on_condition: 0, blocked_on_owner: 0, done: 0, dropped: 0 },
    goals_by_state: { active: 0, paused: 0, done: 0, dropped: 0 },
  },
  updated_at: '2026-12-27T10:00:00.000Z',
  heartbeat: { ran_at: '2026-12-27T10:30:00.000Z' },
}), '2026-12-27T10:00:00.000Z');

testDb.prepare(
  'INSERT OR REPLACE INTO workspace_state (workspace_id, key, data, updated_at) VALUES (?, ?, ?, ?)'
).run('ws_ui', 'workforce_summary', JSON.stringify({
  workspace_id: 'ws_ui',
  counts: { employees: 14, teams: 6, positions: 14, reporting_edges: 20 },
  updated_at: '2026-12-27T11:00:00.000Z',
  last_sync_at: null,
}), '2026-12-27T11:00:00.000Z');

testDb.exec(`
  CREATE TABLE goals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    title TEXT,
    context_ref TEXT,
    updated_at TEXT
  );
  CREATE TABLE employee (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    display_name TEXT,
    context_ref TEXT,
    updated_at TEXT,
    PRIMARY KEY (workspace_id, id)
  );
`);
testDb.prepare('INSERT INTO goals (id, workspace_id, title, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('goal_ui_1', 'ws_ui', 'Private goal title', 'pack/one', '2026-12-27T11:30:00.000Z');
testDb.prepare('INSERT INTO employee (workspace_id, id, display_name, context_ref, updated_at) VALUES (?, ?, ?, ?, ?)')
  .run('ws_ui', 'emp_ui_1', 'Private Employee', 'pack/two', '2026-12-27T11:35:00.000Z');

test('GET /w/:slug overview: role, member count and service cards for a member', async () => {
  const res = await req('GET', '/w/ui-space', { cookie: memberLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /<h1>UI Space<\/h1>/);
  assert.match(res.text, /Your role: <span class="badge role-member">member<\/span> · 3 members/);
  assert.match(res.text, /href="\/w\/ui-space\/services"[^>]*>Service usage details<\/a>/);
  assert.match(res.text, /data-service="tasks" data-status="used"/);
  assert.match(res.text, /<dt>Tasks<\/dt><dd>0<\/dd>/);
  assert.match(res.text, /<dt>Employees<\/dt><dd>14<\/dd>/);
  assert.match(res.text, /<dt>Teams<\/dt><dd>6<\/dd>/);
  assert.match(res.text, /class="service-state is-referenced_only">referenced only<\/span>/);
  assert.match(res.text, /class="service-state is-not_used">not used<\/span>/);
  assert.match(res.text, /Open Tasks/);
  assert.match(res.text, /Open Workforce/);
  // Counts only: no workspace records or pointers.
  assert.ok(!res.text.includes('Private goal title'));
  assert.ok(!res.text.includes('Private Employee'));
  assert.ok(!res.text.includes('pack/one'));
  // No archive/restore controls on the overview.
  assert.doesNotMatch(res.text, /id="archive-workspace-form"/);
  assert.doesNotMatch(res.text, /id="restore-workspace-form"/);
});

test('GET /w/:slug/services detail page renders for a member', async () => {
  const res = await req('GET', '/w/ui-space/services', { cookie: memberLogin.cookie });
  assert.equal(res.status, 200, res.text);
  assert.match(res.text, /<h1>Services<\/h1>/);
  assert.match(res.text, /href="\/w\/ui-space">← Workspace overview<\/a>/);
  assert.match(res.text, /Last activity: <time datetime="2026-12-27T10:30:00\.000Z">/);
  assert.match(res.text, /Last activity: <time datetime="2026-12-27T11:00:00\.000Z">/);
  assert.match(res.text, /class="service-state is-referenced_only">referenced only<\/span>/);
  assert.match(res.text, /class="service-state is-not_used">not used<\/span>/);
  assert.match(res.text, /Usage counts only/);
});

test('overview and services: unauth redirects to login; stranger gets 404', async () => {
  for (const pathname of ['/w/ui-space', '/w/ui-space/services']) {
    const anon = await req('GET', pathname);
    assert.equal(anon.status, 303, `${pathname}: ${anon.text}`);
    assert.match(anon.location, /^\/login\?redirect_to=/);
    const stranger = await req('GET', pathname, { cookie: strangerLogin.cookie });
    assert.equal(stranger.status, 404, `${pathname}: ${stranger.text}`);
  }
});

test('settings: member GET/HEAD is 403 with no rename or lifecycle forms; member POST is 403', async () => {
  const settings = await req('GET', '/w/ui-space/settings', { cookie: memberLogin.cookie });
  assert.equal(settings.status, 403, settings.text);
  assert.match(settings.text, /Only workspace owners or admins can view workspace settings\./);
  assert.doesNotMatch(settings.text, /id="workspace-settings-form"/);
  assert.doesNotMatch(settings.text, />Save changes<\/button>/);
  assert.doesNotMatch(settings.text, /id="archive-workspace-form"/);
  assert.doesNotMatch(settings.text, /id="restore-workspace-form"/);
  assert.doesNotMatch(settings.text, /action="\/w\/ui-space\/archive"/);
  assert.doesNotMatch(settings.text, /action="\/w\/ui-space\/restore"/);

  const head = await req('HEAD', '/w/ui-space/settings', { cookie: memberLogin.cookie });
  assert.equal(head.status, 403);
  assert.equal(head.text, '');
  assert.equal(head.headers.get('content-type'), 'text/html; charset=utf-8');

  const archive = await postForm('/w/ui-space/archive', {
    cookie: memberLogin.cookie,
    csrf: memberLogin.csrf,
    fields: { confirm_slug: 'ui-space' },
  });
  assert.equal(archive.status, 403, archive.text);
  const restore = await postForm('/w/ui-space/restore', {
    cookie: memberLogin.cookie,
    csrf: memberLogin.csrf,
  });
  assert.equal(restore.status, 403, restore.text);
  const still = await req('GET', '/api/workspaces/ws_ui', { cookie: ownerLogin.cookie });
  assert.equal(still.status, 200);
  assert.equal(still.json.workspace.archived_at, null);
});

test('settings: owner active sees archive form; wrong/missing typed slug is 400', async () => {
  const settings = await req('GET', '/w/ui-space/settings', { cookie: ownerLogin.cookie });
  assert.equal(settings.status, 200, settings.text);
  assert.match(settings.text, /id="workspace-settings-form"/);
  assert.match(settings.text, />Save changes<\/button>/);
  assert.match(settings.text, /id="archive-workspace-form"/);
  assert.match(settings.text, /action="\/w\/ui-space\/archive"/);
  assert.match(settings.text, /name="confirm_slug"/);
  assert.doesNotMatch(settings.text, /id="restore-workspace-form"/);

  const wrong = await postForm('/w/ui-space/archive', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { confirm_slug: 'not-the-slug' },
  });
  assert.equal(wrong.status, 400, wrong.text);
  assert.match(wrong.text, /Typed slug does not match this workspace/);
  assert.match(wrong.text, /id="archive-confirm-slug"[^>]*aria-invalid="true"/);
  assert.match(wrong.text, /data-error-for="confirm_slug" role="alert">That does not match the workspace slug\.<\/p>/);
  assert.match(wrong.text, /value="not-the-slug"/);
  assert.doesNotMatch(wrong.text, /id="workspace-slug"[^>]*aria-invalid="true"/);

  const missing = await postForm('/w/ui-space/archive', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
  });
  assert.equal(missing.status, 400, missing.text);
  assert.match(missing.text, /data-error-for="confirm_slug" role="alert">Type the workspace slug to confirm\.<\/p>/);

  const noCsrf = await req('POST', '/w/ui-space/archive', {
    cookie: ownerLogin.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'confirm_slug=ui-space',
  });
  assert.equal(noCsrf.status, 403, noCsrf.text);

  const still = await req('GET', '/api/workspaces/ws_ui', { cookie: ownerLogin.cookie });
  assert.equal(still.status, 200);
  assert.equal(still.json.workspace.archived_at, null);
});

test('admin can archive via HTML form; archived state shows everywhere; owner restores', async () => {
  const archived = await postForm('/w/ui-space/archive', {
    cookie: adminLogin.cookie,
    csrf: adminLogin.csrf,
    fields: { confirm_slug: 'ui-space' },
  });
  assert.equal(archived.status, 303, archived.text);
  assert.equal(archived.location, '/w/ui-space/settings?flash=archived');

  // Archived state on overview and services detail (reads still work).
  const overview = await req('GET', '/w/ui-space', { cookie: memberLogin.cookie });
  assert.equal(overview.status, 200, overview.text);
  assert.match(overview.text, /class="badge badge-archived">Archived<\/span>/);
  assert.match(overview.text, /class="banner archived" role="status"/);
  assert.match(overview.text, /data-service="tasks"/);
  const services = await req('GET', '/w/ui-space/services', { cookie: memberLogin.cookie });
  assert.equal(services.status, 200, services.text);
  assert.match(services.text, /class="banner archived" role="status"/);

  // Settings: restore only, with the archived flash and banner.
  const ownerSettings = await req('GET', '/w/ui-space/settings?flash=archived', { cookie: ownerLogin.cookie });
  assert.equal(ownerSettings.status, 200, ownerSettings.text);
  assert.match(ownerSettings.text, /Workspace archived\./);
  assert.match(ownerSettings.text, /id="restore-workspace-form"/);
  assert.match(ownerSettings.text, /action="\/w\/ui-space\/restore"/);
  assert.doesNotMatch(ownerSettings.text, /id="archive-workspace-form"/);
  assert.match(ownerSettings.text, /class="badge badge-archived">Archived<\/span>/);
  assert.match(ownerSettings.text, /class="banner archived" role="status"/);

  // Member gets 403 and no restore control while archived.
  const memberSettings = await req('GET', '/w/ui-space/settings', { cookie: memberLogin.cookie });
  assert.equal(memberSettings.status, 403, memberSettings.text);
  assert.doesNotMatch(memberSettings.text, /id="workspace-settings-form"/);
  assert.doesNotMatch(memberSettings.text, /id="restore-workspace-form"/);
  assert.doesNotMatch(memberSettings.text, /action="\/w\/ui-space\/restore"/);

  // Archiving again is 409 (mutation on archived workspace).
  const again = await postForm('/w/ui-space/archive', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
    fields: { confirm_slug: 'ui-space' },
  });
  assert.equal(again.status, 409, again.text);
  assert.match(again.text, /Workspace is archived/);

  // Restore (owner) brings it back and the archive form returns.
  const restored = await postForm('/w/ui-space/restore', {
    cookie: ownerLogin.cookie,
    csrf: ownerLogin.csrf,
  });
  assert.equal(restored.status, 303, restored.text);
  assert.equal(restored.location, '/w/ui-space/settings?flash=restored');
  const afterRestore = await req('GET', '/w/ui-space/settings?flash=restored', { cookie: ownerLogin.cookie });
  assert.equal(afterRestore.status, 200, afterRestore.text);
  assert.match(afterRestore.text, /Workspace restored\./);
  assert.match(afterRestore.text, /id="archive-workspace-form"/);
  assert.doesNotMatch(afterRestore.text, /id="restore-workspace-form"/);
  const overviewAfter = await req('GET', '/w/ui-space', { cookie: ownerLogin.cookie });
  assert.equal(overviewAfter.status, 200, overviewAfter.text);
  assert.doesNotMatch(overviewAfter.text, /class="badge badge-archived">Archived<\/span>/);
});
