import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-team-edit-'));
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_STORE = 'sqlite';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { server, store } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function req(method, pathname, { headers = {}, body = undefined } = {}) {
  const h = { ...headers };
  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    h['content-type'] = h['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, text, json, location: res.headers.get('location') };
}

async function formPost(pathname, fields) {
  return req('POST', pathname, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

test('empty local workspace points to New team and creates the first team via the form', async () => {
  const org = await req('GET', '/');
  assert.equal(org.status, 200, org.text);
  assert.match(org.text, /href="\/teams\/new">New team<\/a>/);
  assert.match(org.text, /No teams yet\. <a href="\/teams\/new">Create the first team<\/a>/);
  assert.ok(!org.text.includes('Create a team with the API'));

  const form = await req('GET', '/teams/new');
  assert.equal(form.status, 200, form.text);
  assert.ok(form.text.includes('New team'));
  assert.match(form.text, /<form class="form" method="post" action="\/teams">/);
  assert.match(form.text, /<label for="name">Name<\/label><input id="name" name="name" type="text" required/);

  const created = await formPost('/teams', { name: 'Research', charter: 'Find the evidence.' });
  assert.equal(created.status, 303, created.text);
  assert.match(created.location, /^\/\?flash=team_created#team-/);

  const teams = await req('GET', '/api/teams');
  assert.equal(teams.status, 200, teams.text);
  assert.equal(teams.json.count, 1);
  assert.equal(teams.json.teams[0].name, 'Research');
  assert.equal(teams.json.teams[0].slug, 'research');
  assert.equal(teams.json.teams[0].charter, 'Find the evidence.');

  const orgAfter = await req('GET', '/?flash=team_created');
  assert.ok(orgAfter.text.includes('Research'));
  assert.ok(orgAfter.text.includes('Team created.'));
});

test('New agent form explains the team requirement and creates an agent once a team exists', async () => {
  // The API rejects an agent with no team_id; the form keeps Team required and links to New team.
  const noTeam = await req('POST', '/api/employees', { body: { display_name: 'Orphan' } });
  assert.equal(noTeam.status, 400, noTeam.text);
  assert.match(noTeam.text, /team_id is required/);

  const teams = await req('GET', '/api/teams');
  const teamId = teams.json.teams[0].id;

  const newAgent = await req('GET', '/employees/new');
  assert.equal(newAgent.status, 200, newAgent.text);
  assert.ok(!newAgent.text.includes('No teams yet.'));
  assert.match(newAgent.text, new RegExp(`<option value="${teamId}"`));

  const created = await formPost('/employees', {
    display_name: 'Grace',
    title: 'Research Lead',
    role_key: 'lead',
    team_id: teamId,
    agent_handle: 'grace',
    instructions: 'Find primary sources and cite them.',
  });
  assert.equal(created.status, 303, created.text);
  assert.match(created.location, /^\/employees\/emp_[^?]+\?flash=employee_created$/);
  const employeeId = decodeURIComponent(created.location.match(/^\/employees\/([^?]+)/)[1]);

  const page = await req('GET', `/employees/${employeeId}`);
  assert.equal(page.status, 200, page.text);
  assert.ok(page.text.includes('Find primary sources and cite them.'));
  assert.match(page.text, new RegExp(`href="/employees/${employeeId}/edit">Edit agent</a>`));
});

test('edit agent form loads and saves instructions and the PATCH-supported fields', async () => {
  const list = await req('GET', '/api/employees');
  const employee = list.json.employees.find((e) => e.display_name === 'Grace');
  assert.ok(employee, 'Grace must exist from the previous test');

  const form = await req('GET', `/employees/${employee.id}/edit`);
  assert.equal(form.status, 200, form.text);
  assert.ok(form.text.includes('Edit agent'));
  assert.match(form.text, new RegExp(`<form class="form" method="post" action="/employees/${employee.id}">`));
  assert.match(form.text, /<textarea id="instructions" name="instructions" maxlength="8000">Find primary sources and cite them\.<\/textarea>/);
  assert.match(form.text, /value="Grace"/);
  assert.match(form.text, /value="Research Lead"/);

  const updated = await formPost(`/employees/${employee.id}`, {
    display_name: 'Grace Hopper',
    title: 'Principal Researcher',
    role_key: 'principal',
    team_id: employee.team_id,
    position_id: '',
    reports_to_employee_id: '',
    agent_handle: 'grace',
    program: 'openclaw',
    model: 'fast',
    tools: 'tasks, web_search',
    budget_monthly_usd: '25',
    context_ref: 'ctx:research',
    instructions: 'Check every claim against a primary source. Flag gaps.',
  });
  assert.equal(updated.status, 303, updated.text);
  assert.equal(updated.location, `/employees/${employee.id}?flash=employee_updated`);

  const api = await req('GET', `/api/employees/${employee.id}`);
  assert.equal(api.status, 200, api.text);
  assert.equal(api.json.display_name, 'Grace Hopper');
  assert.equal(api.json.title, 'Principal Researcher');
  assert.equal(api.json.role_key, 'principal');
  assert.equal(api.json.program, 'openclaw');
  assert.equal(api.json.model, 'fast');
  assert.deepEqual(api.json.tools, ['tasks', 'web_search']);
  assert.equal(api.json.budget_monthly_usd, 25);
  assert.equal(api.json.context_ref, 'ctx:research');
  assert.equal(api.json.instructions, 'Check every claim against a primary source. Flag gaps.');
  assert.equal(api.json.state, 'draft');

  const page = await req('GET', `/employees/${employee.id}?flash=employee_updated`);
  assert.equal(page.status, 200, page.text);
  assert.ok(page.text.includes('Check every claim against a primary source. Flag gaps.'));
  assert.ok(page.text.includes('Agent updated.'));

  const missing = await req('GET', '/employees/emp_missing/edit');
  assert.equal(missing.status, 404, missing.text);
});

test('team form re-renders with an error on duplicate slug and accepts a blank slug', async () => {
  const duplicate = await formPost('/teams', { name: 'Research Two', slug: 'research' });
  assert.equal(duplicate.status, 400, duplicate.text);
  assert.ok(duplicate.text.includes('Team slug already exists'));
  assert.ok(duplicate.text.includes('value="Research Two"'));

  const blank = await formPost('/teams', { name: 'Delivery', slug: '' });
  assert.equal(blank.status, 303, blank.text);
  const teams = await req('GET', '/api/teams');
  assert.equal(teams.json.count, 2);
  assert.ok(teams.json.teams.some((t) => t.name === 'Delivery' && t.slug === 'delivery'));
});

test('edit agent form keeps a closed current position selectable instead of silently clearing it', async () => {
  const teams = await req('GET', '/api/teams');
  const team = teams.json.teams.find((t) => t.name === 'Delivery');
  assert.ok(team, 'Delivery team must exist');

  const posRes = await req('POST', '/api/positions', {
    body: { team_id: team.id, title: 'Legacy Analyst', role_key: 'legacy' },
  });
  assert.equal(posRes.status, 201, posRes.text);
  const position = posRes.json.position;

  const created = await formPost('/employees', {
    display_name: 'Closed Seat',
    title: 'Legacy Analyst',
    team_id: team.id,
    position_id: position.id,
    instructions: 'Original instructions.',
  });
  assert.equal(created.status, 303, created.text);
  const employeeId = decodeURIComponent(created.location.match(/^\/employees\/([^?]+)/)[1]);

  // Simulate a seat closed after its occupant terminated/archived: the employee
  // still points at it. The API blocks closing a seat with an active occupant.
  const db = new DatabaseSync(process.env.WORKFORCE_DB);
  db.prepare("UPDATE position SET status = 'closed' WHERE id = ?").run(position.id);
  db.close();
  const closed = await req('GET', `/api/positions/${position.id}`);
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.json.position.status, 'closed');

  const form = await req('GET', `/employees/${employeeId}/edit`);
  assert.equal(form.status, 200, form.text);
  assert.match(form.text, new RegExp(`<option value="${position.id}" selected>`));

  const updated = await formPost(`/employees/${employeeId}`, {
    display_name: 'Closed Seat',
    team_id: team.id,
    position_id: position.id,
    instructions: 'Updated instructions.',
  });
  assert.equal(updated.status, 303, updated.text);
  const employee = await req('GET', `/api/employees/${employeeId}`);
  assert.equal(employee.json.position_id, position.id);
  assert.equal(employee.json.instructions, 'Updated instructions.');
});

test('edit agent form keeps Team required and rejects clearing the team (P0QA-01)', async () => {
  const list = await req('GET', '/api/employees');
  const employee = list.json.employees.find((e) => e.team_id);
  assert.ok(employee, 'an employee with a team exists');

  const form = await req('GET', `/employees/${employee.id}/edit`);
  assert.equal(form.status, 200, form.text);
  assert.match(form.text, /<select id="team_id" name="team_id" required>/);
  assert.ok(!form.text.includes('>No team<'), 'edit form has no empty No team option');

  const cleared = await formPost(`/employees/${employee.id}`, {
    display_name: employee.display_name,
    team_id: '',
    instructions: 'keep me',
  });
  assert.equal(cleared.status, 400, cleared.text);
  assert.match(cleared.text, /Team is required/);

  const after = await req('GET', `/api/employees/${employee.id}`);
  assert.equal(after.json.team_id, employee.team_id, 'team unchanged after rejected save');
});
