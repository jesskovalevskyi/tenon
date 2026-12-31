import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { signWorkforceServiceToken } from '../lib/workforce-sso.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-new-workspace-'));
const fake = createFakeOidc();
const SERVICE_TOKEN_KEY = 'test-workforce-new-workspace-service-token-0123456789';

process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'google';
process.env.WORKFORCE_STORE = 'sqlite';
process.env.WORKFORCE_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.WORKFORCE_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.WORKFORCE_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.WORKFORCE_PUBLIC_URL = 'http://crew.test';
process.env.WORKFORCE_SERVICE_TOKEN_KEY = SERVICE_TOKEN_KEY;
delete process.env.WORKFORCE_ALLOWED_EMAILS;
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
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

async function login(email, claims = {}) {
  const start = await req('GET', '/auth/google/start?redirect_to=%2F');
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = cookieFrom(start, '__Host-wf_oidc');
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, { email, email_verified: true, ...claims });
  const res = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc,
  });
  return { res, cookie: cookieFrom(res, '__Host-wf_session') };
}

function formPost(pathname, fields, cookie) {
  return req('POST', pathname, {
    cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

test('brand-new signup can create the first team, first agent and edit its instructions on crew.tenon.page', async () => {
  const { res, cookie } = await login('new.crew@example.com', { sub: 'sub_new_crew', name: 'New Crew' });
  assert.equal(res.status, 303, res.text);
  assert.equal(res.location, '/w/new-crew/');
  assert.ok(cookie);

  const session = await req('GET', '/api/session', { cookie });
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json.role, 'owner');
  const csrf = session.json.csrf_token;

  const org = await req('GET', '/w/new-crew/', { cookie });
  assert.equal(org.status, 200, org.text);
  assert.match(org.text, /href="\/w\/new-crew\/teams\/new">New team<\/a>/);
  assert.match(org.text, /No teams yet\. <a href="\/w\/new-crew\/teams\/new">Create the first team<\/a>/);
  assert.ok(!org.text.includes('Create a team with the API'));
  // The graph empty state leads with "Create the first team" while no team exists.
  const graphEmpty = org.text.slice(org.text.indexOf('<div class="empty graph-empty">'));
  assert.match(graphEmpty, /href="\/w\/new-crew\/teams\/new">Create the first team<\/a>/);
  assert.ok(!graphEmpty.slice(0, graphEmpty.indexOf('</div>')).includes('href="/w/new-crew/employees/new"'), 'no New agent CTA in the graph empty state before a team exists');

  // The New agent form is not a dead end with zero teams: no form, one action.
  const agentFormNoTeams = await req('GET', '/w/new-crew/employees/new', { cookie });
  assert.equal(agentFormNoTeams.status, 200, agentFormNoTeams.text);
  assert.match(agentFormNoTeams.text, /No teams yet\. <a href="\/w\/new-crew\/teams\/new">Create the first team<\/a> before creating an agent\./);
  assert.match(agentFormNoTeams.text, /<a class="primary" href="\/w\/new-crew\/teams\/new">Create the first team<\/a>/);
  assert.ok(!agentFormNoTeams.text.includes('<form class="form" method="post" action="/w/new-crew/employees">'), 'no submit form while no team exists');
  assert.ok(!agentFormNoTeams.text.includes('name="team_id"'));

  const teamForm = await req('GET', '/w/new-crew/teams/new', { cookie });
  assert.equal(teamForm.status, 200, teamForm.text);
  assert.ok(teamForm.text.includes('New team'));
  assert.match(teamForm.text, /<form class="form" method="post" action="\/w\/new-crew\/teams">/);
  assert.match(teamForm.text, new RegExp(`name="_csrf" value="${csrf}"`));

  const noCsrf = await formPost('/w/new-crew/teams', { name: 'Research' }, cookie);
  assert.equal(noCsrf.status, 403, noCsrf.text);

  const teamCreated = await formPost('/w/new-crew/teams', { _csrf: csrf, name: 'Research', charter: 'Find the evidence.' }, cookie);
  assert.equal(teamCreated.status, 303, teamCreated.text);
  assert.match(teamCreated.location, /^\/w\/new-crew\/\?flash=team_created#team-/);

  const teams = await req('GET', '/api/teams', { cookie });
  assert.equal(teams.status, 200, teams.text);
  assert.equal(teams.json.count, 1);
  const teamId = teams.json.teams[0].id;

  const agentForm = await req('GET', '/w/new-crew/employees/new', { cookie });
  assert.equal(agentForm.status, 200, agentForm.text);
  assert.ok(!agentForm.text.includes('No teams yet.'));
  assert.match(agentForm.text, new RegExp(`<option value="${teamId}"`));

  // The API still requires team_id; the New agent form keeps Team required.
  const noTeam = await req('POST', '/api/employees', {
    cookie,
    headers: { 'x-csrf-token': csrf },
    body: { display_name: 'Orphan' },
  });
  assert.equal(noTeam.status, 400, noTeam.text);
  assert.match(noTeam.text, /team_id is required/);

  const agentCreated = await formPost('/w/new-crew/employees', {
    _csrf: csrf,
    display_name: 'Grace',
    title: 'Research Lead',
    team_id: teamId,
    instructions: 'Find primary sources and cite them.',
  }, cookie);
  assert.equal(agentCreated.status, 303, agentCreated.text);
  assert.match(agentCreated.location, /^\/w\/new-crew\/employees\/emp_[^?]+\?flash=employee_created$/);
  const employeeId = decodeURIComponent(agentCreated.location.match(/^\/w\/new-crew\/employees\/([^?]+)/)[1]);

  const agentPage = await req('GET', `/w/new-crew/employees/${employeeId}`, { cookie });
  assert.equal(agentPage.status, 200, agentPage.text);
  assert.ok(agentPage.text.includes('Find primary sources and cite them.'));
  assert.match(agentPage.text, new RegExp(`href="/w/new-crew/employees/${employeeId}/edit">Edit agent</a>`));

  const editForm = await req('GET', `/w/new-crew/employees/${employeeId}/edit`, { cookie });
  assert.equal(editForm.status, 200, editForm.text);
  assert.ok(editForm.text.includes('Edit agent'));
  assert.match(editForm.text, new RegExp(`<form class="form" method="post" action="/w/new-crew/employees/${employeeId}">`));
  assert.match(editForm.text, /<textarea id="instructions" name="instructions" maxlength="8000">Find primary sources and cite them\.<\/textarea>/);

  const editNoCsrf = await formPost(`/w/new-crew/employees/${employeeId}`, {
    display_name: 'Grace',
    team_id: teamId,
    instructions: 'No CSRF',
  }, cookie);
  assert.equal(editNoCsrf.status, 403, editNoCsrf.text);

  const edited = await formPost(`/w/new-crew/employees/${employeeId}`, {
    _csrf: csrf,
    display_name: 'Grace Hopper',
    title: 'Principal Researcher',
    team_id: teamId,
    program: 'openclaw',
    model: 'fast',
    tools: 'tasks, web_search',
    instructions: 'Check every claim against a primary source. Flag gaps.',
  }, cookie);
  assert.equal(edited.status, 303, edited.text);
  assert.equal(edited.location, `/w/new-crew/employees/${employeeId}?flash=employee_updated`);

  const employee = await req('GET', `/api/employees/${employeeId}`, { cookie });
  assert.equal(employee.status, 200, employee.text);
  assert.equal(employee.json.display_name, 'Grace Hopper');
  assert.equal(employee.json.title, 'Principal Researcher');
  assert.equal(employee.json.program, 'openclaw');
  assert.equal(employee.json.model, 'fast');
  assert.deepEqual(employee.json.tools, ['tasks', 'web_search']);
  assert.equal(employee.json.instructions, 'Check every claim against a primary source. Flag gaps.');

  const agentAfter = await req('GET', `/w/new-crew/employees/${employeeId}?flash=employee_updated`, { cookie });
  assert.equal(agentAfter.status, 200, agentAfter.text);
  assert.ok(agentAfter.text.includes('Check every claim against a primary source. Flag gaps.'));
  assert.ok(agentAfter.text.includes('Agent updated.'));

  // Viewer role stays read-only for the new team and edit routes.
  const viewerClaims = {
    sub: 'sub_new_crew_viewer',
    email: 'new.crew.viewer@example.com',
    name: 'New Crew Viewer',
    workspace_id: session.json.workspace.id,
    workspace_slug: session.json.workspace.slug,
    workspace_name: session.json.workspace.name,
    role: 'viewer',
  };
  const viewerSso = await req('GET', `/auth/sso?token=${encodeURIComponent(signWorkforceServiceToken(viewerClaims, SERVICE_TOKEN_KEY))}`);
  assert.equal(viewerSso.status, 303, viewerSso.text);
  const viewerCookie = cookieFrom(viewerSso, '__Host-wf_session');
  const viewerSession = await req('GET', '/api/session', { cookie: viewerCookie });
  const viewerCsrf = viewerSession.json.csrf_token;

  const viewerOrg = await req('GET', '/w/new-crew/', { cookie: viewerCookie });
  assert.equal(viewerOrg.status, 200, viewerOrg.text);
  assert.ok(!viewerOrg.text.includes('/teams/new'), 'viewer page must not show the New team link');
  assert.ok(!viewerOrg.text.includes('/edit"'), 'viewer page must not show the Edit agent link');

  assert.equal((await req('GET', '/w/new-crew/teams/new', { cookie: viewerCookie })).status, 403);
  assert.equal((await formPost('/w/new-crew/teams', { _csrf: viewerCsrf, name: 'Viewer Team' }, viewerCookie)).status, 403);
  assert.equal((await req('GET', `/w/new-crew/employees/${employeeId}/edit`, { cookie: viewerCookie })).status, 403);
  assert.equal((await formPost(`/w/new-crew/employees/${employeeId}`, {
    _csrf: viewerCsrf, display_name: 'Hacked', team_id: teamId, instructions: 'Hacked',
  }, viewerCookie)).status, 403);

  const still = await req('GET', `/api/employees/${employeeId}`, { cookie });
  assert.equal(still.json.display_name, 'Grace Hopper');
  assert.equal(still.json.instructions, 'Check every claim against a primary source. Flag gaps.');
});

test('served crew.tenon.page skill documents the new-workspace team, agent and edit path', async () => {
  const skill = await req('GET', '/skill.md');
  assert.equal(skill.status, 200, skill.text);
  assert.ok(skill.text.includes('New workspace: create the first team, agent and instructions'));
  assert.ok(skill.text.includes('https://crew.tenon.page/w/workforce/teams/new'));
  assert.ok(skill.text.includes('https://crew.tenon.page/w/workforce/employees/new'));
  assert.ok(skill.text.includes('/employees/<id>/edit'));
  assert.ok(skill.text.includes('**Edit agent**'));
  assert.ok(skill.text.includes('API requires `team_id`'));
});
