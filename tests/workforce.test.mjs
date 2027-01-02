import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-m0-'));
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_STORE = 'sqlite';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;

const { server, store, renderOrgGraph } = await import('../workforce/server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(method, pathname, body, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload, redirect: 'manual' });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, headers: res.headers, json, text, location: res.headers.get('location') };
}

async function formPost(pathname, fields, opts = {}) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(opts.headers || {}) },
    body: new URLSearchParams(fields).toString(),
    redirect: 'manual',
  });
  return { status: res.status, headers: res.headers, text: await res.text(), location: res.headers.get('location') };
}

async function getPage(pathname, opts = {}) {
  const res = await fetch(base + pathname, { headers: opts.headers || {}, redirect: 'manual' });
  return { status: res.status, text: await res.text(), location: res.headers.get('location') };
}

const wf = store.forWorkspace('wf_default');
await wf.seedDefaultOrg({ reset: true });

test('seeded 6-agent org renders from the API', async () => {
  const health = await api('GET', '/health');
  assert.equal(health.status, 200, health.text);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.service, 'tenon-workforce');
  assert.equal(health.json.store, 'sqlite');
  assert.equal(health.json.counts.teams, 3);
  assert.equal(health.json.counts.employees, 6);

  const chart = await api('GET', '/api/org/chart');
  assert.equal(chart.status, 200, chart.text);
  assert.deepEqual(chart.json.counts, { teams: 3, positions: 6, employees: 6, reporting_edges: 2 });
  assert.equal(chart.json.org.name, 'Tenon Crew');
  assert.deepEqual(chart.json.teams.map((t) => t.name).sort(), ['Delivery', 'Leadership', 'Research']);
  assert.equal(chart.json.teams.find((t) => t.id === 'team_research').positions.length, 2);
  assert.equal(chart.json.teams.find((t) => t.id === 'team_delivery').employees.length, 3);
  assert.equal(chart.json.reporting_edges.length, 2);
  assert.deepEqual(
    chart.json.reporting_edges.map((e) => `${e.employee_id}->${e.manager_employee_id}`).sort(),
    ['emp_grace->emp_ada', 'emp_linus->emp_grace']
  );
  // Seat hierarchy resolves the rest of the reporting tree for the chart.
  assert.equal(chart.json.reporting_tree.length, 1);
  assert.equal(chart.json.reporting_tree[0].display_name, 'Ada');
  const roots = chart.json.reporting_tree[0].direct_reports.map((n) => n.display_name).sort();
  assert.deepEqual(roots, ['Grace', 'Mira']);
  const grace = chart.json.reporting_tree[0].direct_reports.find((n) => n.display_name === 'Grace');
  assert.deepEqual(grace.direct_reports.map((n) => n.display_name), ['Linus']);

  const org = await api('GET', '/api/org');
  assert.equal(org.json.org.name, 'Tenon Crew');
  assert.equal(org.json.org.currency, 'USD');

  const list = await api('GET', '/api/employees?state=active');
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.count, 6);

  const detail = await api('GET', '/api/employees/emp_ada');
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.display_name, 'Ada');
  assert.equal(detail.json.team.id, 'team_leadership');
  assert.equal(detail.json.position.title, 'Chief of Staff');
  assert.equal(detail.json.direct_reports.length, 1);
  assert.equal(detail.json.direct_reports[0].display_name, 'Grace');
  assert.ok(detail.json.events.length >= 1);
  assert.equal(detail.json.reporting_edges.length, 0);

  const summary = await api('GET', '/api/summary');
  assert.equal(summary.status, 200, summary.text);
  assert.equal(summary.json.counts.teams, 3);
  assert.equal(summary.json.counts.positions_filled, 6);
  assert.equal(summary.json.counts.active_employees, 6);
  assert.equal(summary.json.roster.length, 6);
  assert.equal(summary.json.pending_changes, 0);
});

test('products menu script closes the open menu on outside pointerdown and click', async () => {
  const res = await fetch(base + '/assets/workforce-menu.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/javascript/);
  const js = await res.text();
  assert.match(js, /details\.products-menu/);
  assert.match(js, /addEventListener\('pointerdown'/);
  assert.match(js, /addEventListener\('click'/);
  assert.match(js, /menu\.contains\(target\)/);

  const listeners = {};
  const menu = { open: true, contains(target) { return target === 'inside'; } };
  const document = {
    querySelectorAll(sel) { return sel === 'details.products-menu' ? [menu] : []; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  };
  vm.runInNewContext(js, { document });
  for (const type of ['pointerdown', 'click']) {
    assert.ok(listeners[type] && listeners[type].length, `${type} listener registered`);
    menu.open = true;
    listeners[type][0]({ target: 'inside' });
    assert.equal(menu.open, true, `inside ${type} keeps menu open`);
    listeners[type][0]({ target: 'outside' });
    assert.equal(menu.open, false, `outside ${type} closes menu`);
  }
});

test('seeded org renders in the UI (chart, team roster, employee page, forms)', async () => {
  const org = await getPage('/');
  assert.equal(org.status, 200);
  for (const needle of ['Tenon Crew', 'Leadership', 'Research', 'Delivery', 'Grace', 'Linus', 'Reporting lines', 'Ada', 'Mira']) {
    assert.ok(org.text.includes(needle), `org page should include ${needle}`);
  }
  assert.ok(org.text.includes('Work data unavailable'));
  const header = (org.text.match(/<header class="site-header">[\s\S]*?<\/header>/) || [''])[0];
  assert.match(header, /<details class="products-menu">/);
  assert.match(header, /<summary class="products-toggle">/);
  assert.match(header, /href="https:\/\/tasks\.tenon\.page">Tasks<\/a>/);
  assert.match(header, /href="https:\/\/flows\.tenon\.page">Flows<\/a>/);
  assert.match(header, /href="https:\/\/crew\.tenon\.page" aria-current="page">Crew<\/a>/);
  assert.match(header, /href="https:\/\/spaces\.tenon\.page">Spaces<\/a>/);
  assert.match(header, /href="https:\/\/context4\.tenon\.page">Context<\/a>/);
  assert.doesNotMatch(header, />Current</);
  const menuLabels = [...header.matchAll(/<li><a [^>]*>([^<]+)<\/a><\/li>/g)].map((m) => m[1].trim());
  assert.deepEqual(menuLabels, ['Tasks', 'Flows', 'Crew', 'Spaces', 'Context']);
  assert.match(org.text, /\.products-toggle \{[^}]*min-height: 44px/);
  assert.match(org.text, /\.products-menu a \{[^}]*min-height: 44px/);
  assert.match(org.text, /\.products-toggle:focus-visible \{ outline: 2px solid/);
  assert.match(org.text, /\.products-list \{ position: absolute; right: 0; top: calc\(100% \+ 6px\);[^}]*min-width: 12rem; max-width: calc\(100vw - 32px\)/);
  assert.match(org.text, /@media \(max-width: 767px\) \{\s*\.products-list \{ position: fixed; left: 16px; right: auto; top: auto; margin-top: 6px; min-width: 0; width: min\(12rem, calc\(100vw - 32px\)\); max-width: calc\(100vw - 32px\); \}/);
  assert.match(org.text, /<script src="\/assets\/workforce-menu\.js" defer><\/script>/);

  const team = await getPage('/teams/team_research');
  assert.equal(team.status, 200);
  assert.ok(team.text.includes('Research'));
  assert.ok(team.text.includes('Grace'));
  assert.ok(team.text.includes('Linus'));
  assert.ok(team.text.includes('Research Lead'));

  const employee = await getPage('/employees/emp_grace');
  assert.equal(employee.status, 200);
  assert.ok(employee.text.includes('Grace'));
  assert.ok(employee.text.includes('Research Lead'));
  assert.ok(employee.text.includes('Ada'));
  assert.ok(employee.text.includes('Direct reports'));
  assert.ok(employee.text.includes('Linus'));

  const newAgent = await getPage('/employees/new');
  assert.equal(newAgent.status, 200);
  assert.ok(newAgent.text.includes('New agent'));
  assert.ok(newAgent.text.includes('Create draft agent'));

  const newPosition = await getPage('/positions/new');
  assert.equal(newPosition.status, 200);
  assert.ok(newPosition.text.includes('New position'));
  assert.ok(newPosition.text.includes('Create position'));

  const missing = await getPage('/employees/emp_missing');
  assert.equal(missing.status, 404);
});

test('org page nav links to the agent skill and shows the Connect an agent callout', async () => {
  const org = await getPage('/');
  assert.equal(org.status, 200);

  const header = (org.text.match(/<header class="site-header">[\s\S]*?<\/header>/) || [''])[0];
  const nav = (header.match(/<nav class="site-tabs" aria-label="Primary">[\s\S]*?<\/nav>/) || [''])[0];
  assert.ok(nav, 'org page should render the site-tabs nav');
  assert.match(nav, /<a href="\/skill\.md">Connect an agent<\/a>/);
  // Local mode hides Keys (no key-management role), but Connect an agent is always shown.
  assert.ok(!nav.includes('href="/keys"'), 'local nav should not show Keys');
  assert.ok(nav.indexOf('Connect an agent') > nav.indexOf('Org chart'));

  const callout = (org.text.match(/<section class="onboarding-callout"[\s\S]*?<\/section>/) || [''])[0];
  assert.ok(callout, 'org page should render the onboarding callout');
  assert.match(callout, /aria-labelledby="connect-agent-heading"/);
  assert.match(callout, /<h2 id="connect-agent-heading">Connect an agent<\/h2>/);
  const list = (callout.match(/<ol>[\s\S]*?<\/ol>/) || [''])[0];
  assert.equal((list.match(/<li>/g) || []).length, 3);
  assert.equal((list.match(/<a href="\/skill\.md">/g) || []).length, 2);
  assert.match(list, /<a href="\/keys">Create a workspace key<\/a>/);
  assert.match(list, /owner or admin only/i);
  assert.match(list, /https:\/\/crew\.tenon\.page\/mcp/);
  assert.ok(org.text.indexOf('class="sub"') < org.text.indexOf('class="onboarding-callout"'));
  assert.ok(org.text.indexOf('class="onboarding-callout"') < org.text.indexOf('class="stats"'));

  assert.match(org.text, /<footer>[\s\S]*?<a href="\/skill\.md">Agent skill<\/a>[\s\S]*?<\/footer>/);
  assert.match(org.text, /@media \(max-width: 767px\) \{[\s\S]*?\.site-tabs a \{[^}]*min-height: 44px;[^}]*\}/);
});

test('create position and draft agent through the API, validation, and team lifecycle', async () => {
  const pos = await api('POST', '/api/positions', {
    team_id: 'team_delivery',
    title: 'Docs Writer',
    role_key: 'writer',
    reports_to_position_id: 'pos_delivery_lead',
    default_spec: { program: 'openclaw', model: 'default', tools: ['web_search'], budget_monthly_usd: 75 },
  });
  assert.equal(pos.status, 201, pos.text);
  assert.equal(pos.json.position.status, 'open');
  assert.equal(pos.json.position.team_id, 'team_delivery');

  const emp = await api('POST', '/api/employees', {
    display_name: 'Nova',
    title: 'Docs Writer',
    team_id: 'team_delivery',
    position_id: pos.json.position.id,
    reports_to_employee_id: 'emp_mira',
    agent_handle: 'nova',
  });
  assert.equal(emp.status, 201, emp.text);
  assert.equal(emp.json.employee.state, 'draft');
  assert.equal(emp.json.employee.desired_state, 'draft');
  assert.equal(emp.json.employee.tools[0], 'web_search');
  assert.equal(emp.json.employee.budget_monthly_usd, 75);

  const positionAfter = await api('GET', `/api/positions/${pos.json.position.id}`);
  assert.equal(positionAfter.json.position.status, 'filled');

  const patch = await api('PATCH', `/api/employees/${emp.json.employee.id}`, { display_name: 'Nova Q', model: 'fast' });
  assert.equal(patch.status, 200, patch.text);
  assert.equal(patch.json.employee.display_name, 'Nova Q');
  assert.equal(patch.json.employee.model, 'fast');
  assert.equal(patch.json.employee.state, 'draft');

  const badState = await api('PATCH', `/api/employees/${emp.json.employee.id}`, { state: 'active' });
  assert.equal(badState.status, 400, badState.text);
  assert.match(badState.json.error, /state cannot be edited/);

  const badKind = await api('POST', '/api/employees', { display_name: 'Human', kind: 'human', team_id: 'team_delivery' });
  assert.equal(badKind.status, 400, badKind.text);
  assert.match(badKind.json.error, /agents only/);

  const badSecret = await api('POST', '/api/employees', { display_name: 'Keyed', team_id: 'team_delivery', api_key: 'secret' });
  assert.equal(badSecret.status, 400, badSecret.text);
  assert.match(badSecret.json.error, /metadata only/);

  const badManager = await api('POST', '/api/employees', {
    display_name: 'Loop', team_id: 'team_delivery',
  });
  assert.equal(badManager.status, 201, badManager.text);
  // Set Nova to report to Loop, then try to make Loop report to Nova (cycle).
  const okManager = await api('PATCH', `/api/employees/${emp.json.employee.id}`, {
    reports_to_employee_id: badManager.json.employee.id,
  });
  assert.equal(okManager.status, 200, okManager.text);
  const cycle = await api('PATCH', `/api/employees/${badManager.json.employee.id}`, {
    reports_to_employee_id: emp.json.employee.id,
  });
  assert.equal(cycle.status, 400, cycle.text);
  assert.match(cycle.json.error, /cycle/);

  const teamDelete = await api('DELETE', '/api/teams/team_delivery');
  assert.equal(teamDelete.status, 409, teamDelete.text);

  const newTeam = await api('POST', '/api/teams', { name: 'Ops', charter: 'Keeps the lights on.' });
  assert.equal(newTeam.status, 201, newTeam.text);
  assert.equal(newTeam.json.team.slug, 'ops');
  const emptyDelete = await api('DELETE', `/api/teams/${newTeam.json.team.id}`);
  assert.equal(emptyDelete.status, 200, emptyDelete.text);
  assert.equal(emptyDelete.json.deleted, true);

  const badOrg = await api('PATCH', '/api/org', { timezone: 'Mars/Olympus' });
  assert.equal(badOrg.status, 400, badOrg.text);
  const orgPatch = await api('PATCH', '/api/org', { name: 'Tenon Crew', timezone: 'America/Los_Angeles' });
  assert.equal(orgPatch.status, 200, orgPatch.text);
  assert.equal(orgPatch.json.org.timezone, 'America/Los_Angeles');
});

test('create position and agent through the HTML forms', async () => {
  const pos = await formPost('/positions', {
    team_id: 'team_leadership',
    title: 'Ops Lead',
    role_key: 'operator',
    default_program: 'openclaw',
    default_tools: 'tasks, web_search',
    default_budget_monthly_usd: '90',
  });
  assert.equal(pos.status, 303, pos.text);
  assert.match(pos.location, /^\/\?flash=position_created/);

  const positions = await api('GET', '/api/positions');
  const created = positions.json.positions.find((p) => p.title === 'Ops Lead');
  assert.ok(created);
  assert.deepEqual(created.default_spec.tools, ['tasks', 'web_search']);
  assert.equal(created.default_spec.budget_monthly_usd, 90);

  const emp = await formPost('/employees', {
    display_name: 'Form Agent',
    title: 'Ops Lead',
    team_id: 'team_leadership',
    position_id: created.id,
    program: 'openclaw',
    tools: 'tasks\ntelegram',
    budget_monthly_usd: '40',
  });
  assert.equal(emp.status, 303, emp.text);
  assert.match(emp.location, /^\/employees\/emp_/);

  const employeeId = emp.location.split('/')[2].split('?')[0];
  const page = await getPage(`/employees/${employeeId}`);
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('Form Agent'));
  assert.ok(page.text.includes('Ops Lead'));
  assert.ok(page.text.includes('draft'));

  const invalid = await formPost('/employees', { display_name: '', team_id: 'team_leadership' });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.text.includes('display_name is required'));
});

test('export/import round-trips and workspace isolation', async () => {
  await store.createWorkspace({
    id: 'ws_export', name: 'Export', slug: 'export', createdBy: 'test', now: new Date().toISOString(),
  });
  await store.forWorkspace('ws_export').seedDefaultOrg({ reset: true });
  const exported = await api('GET', '/api/export', undefined, { headers: { 'x-workforce-workspace': 'ws_export' } });
  assert.equal(exported.status, 200, exported.text);
  assert.equal(exported.json.format, 'tenon-workforce-export');
  assert.equal(exported.json.teams.length, 3);
  assert.equal(exported.json.positions.length, 6);
  assert.equal(exported.json.employees.length, 6);
  assert.equal(exported.json.reporting_edges.length, 2);
  assert.ok(exported.json.employee_events.length >= 6);
  assert.ok(exported.json.sync_changes.length >= 1);

  // Second workspace gets the export through the header; its own data starts empty.
  const second = await store.createWorkspace({
    id: 'ws_second', name: 'Second', slug: 'second', createdBy: 'test', now: new Date().toISOString(),
  });
  assert.ok(second.workspace);
  const before = await api('GET', '/api/org/chart', undefined, { headers: { 'x-workforce-workspace': 'second' } });
  assert.equal(before.status, 200, before.text);
  assert.equal(before.json.counts.employees, 0);

  const imported = await api('POST', '/api/import', exported.json, {
    headers: { 'x-workforce-workspace': 'ws_second' },
  });
  assert.equal(imported.status, 200, imported.text);
  assert.equal(imported.json.imported.teams, 3);
  assert.equal(imported.json.imported.employees, 6);

  const secondChart = await api('GET', '/api/org/chart', undefined, { headers: { 'x-workforce-workspace': 'ws_second' } });
  assert.equal(secondChart.status, 200, secondChart.text);
  assert.deepEqual(secondChart.json.counts, { teams: 3, positions: 6, employees: 6, reporting_edges: 2 });
  assert.equal(secondChart.json.org.name, 'Tenon Crew');

  const secondExport = await api('GET', '/api/export', undefined, { headers: { 'x-workforce-workspace': 'ws_second' } });
  assert.equal(secondExport.status, 200, secondExport.text);
  assert.deepEqual(secondExport.json.teams, exported.json.teams);
  assert.deepEqual(secondExport.json.positions, exported.json.positions);
  assert.deepEqual(secondExport.json.employees, exported.json.employees);
  assert.deepEqual(secondExport.json.reporting_edges, exported.json.reporting_edges);
  assert.deepEqual(secondExport.json.employee_events, exported.json.employee_events);
  assert.deepEqual(secondExport.json.sync_changes, exported.json.sync_changes);

  // Default workspace is untouched; second workspace does not leak into it.
  const exportChart = await api('GET', '/api/org/chart', undefined, { headers: { 'x-workforce-workspace': 'ws_export' } });
  assert.equal(exportChart.json.counts.employees, 6);
  const secondEmployee = await api('GET', '/api/employees/emp_ada', undefined, { headers: { 'x-workforce-workspace': 'second' } });
  assert.equal(secondEmployee.status, 200);
  const defaultOnly = await api('POST', '/api/employees', {
    display_name: 'Default Only', team_id: 'team_leadership',
  });
  assert.equal(defaultOnly.status, 201, defaultOnly.text);
  const secondCheck = await api('GET', '/api/employees?q=Default%20Only', undefined, { headers: { 'x-workforce-workspace': 'second' } });
  assert.equal(secondCheck.json.count, 0);

  const unknown = await api('GET', '/api/org', undefined, { headers: { 'x-workforce-workspace': 'nope' } });
  assert.equal(unknown.status, 404);

  const badImport = await api('POST', '/api/import', { format: 'wrong' });
  assert.equal(badImport.status, 400);
});

test('sync_change and employee_event storage update on writes', async () => {
  const before = await api('GET', '/api/sync/changes');
  assert.equal(before.status, 200, before.text);
  const beforeCount = before.json.count;

  const team = await api('POST', '/api/teams', { name: 'Sync Team' });
  assert.equal(team.status, 201, team.text);
  const after = await api('GET', '/api/sync/changes');
  assert.equal(after.json.count, beforeCount + 1);
  const last = after.json.changes[after.json.changes.length - 1];
  assert.equal(last.entity, 'team');
  assert.equal(last.op, 'create');
  assert.equal(last.entity_id, team.json.team.id);

  const emp = await api('POST', '/api/employees', { display_name: 'Event Agent', team_id: team.json.team.id });
  assert.equal(emp.status, 201, emp.text);
  const detail = await api('GET', `/api/employees/${emp.json.employee.id}`);
  assert.ok(detail.json.events.some((e) => e.type === 'employee.created'));
});

test('SQLite uniqueness invariants hold under concurrent writes', async () => {
  await store.createWorkspace({ id: 'ws_race', name: 'Race', slug: 'race', createdBy: 'test' });
  const race = store.forWorkspace('ws_race');
  await race.seedDefaultOrg({ reset: true });
  const posA = await race.createPosition({ team_id: 'team_delivery', title: 'Race Seat A' });
  const posB = await race.createPosition({ team_id: 'team_delivery', title: 'Race Seat B' });
  const posC = await race.createPosition({ team_id: 'team_delivery', title: 'Race Seat C' });

  const sameHandle = await Promise.allSettled([
    race.createEmployee({ display_name: 'Race A', team_id: 'team_delivery', position_id: posA.id, agent_handle: 'race' }),
    race.createEmployee({ display_name: 'Race B', team_id: 'team_delivery', position_id: posB.id, agent_handle: 'race' }),
  ]);
  assert.equal(sameHandle.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(sameHandle.find((r) => r.status === 'rejected').reason.status, 409);

  const samePosition = await Promise.allSettled([
    race.createEmployee({ display_name: 'Seat A', team_id: 'team_delivery', position_id: posC.id, agent_handle: 'seat_a' }),
    race.createEmployee({ display_name: 'Seat B', team_id: 'team_delivery', position_id: posC.id, agent_handle: 'seat_b' }),
  ]);
  assert.equal(samePosition.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(samePosition.find((r) => r.status === 'rejected').reason.status, 409);

  const sameSlug = await Promise.allSettled([
    race.createTeam({ name: 'Dup Team', slug: 'dup-team' }),
    race.createTeam({ name: 'Dup Team', slug: 'dup-team' }),
  ]);
  assert.equal(sameSlug.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(sameSlug.find((r) => r.status === 'rejected').reason.status, 409);

  const employees = await race.listEmployees();
  assert.equal(employees.filter((e) => e.agent_handle === 'race').length, 1);
  assert.equal(employees.filter((e) => e.position_id === posC.id).length, 1);
  assert.equal((await race.listTeams()).filter((t) => t.slug === 'dup-team').length, 1);
});

test('import merge enforces invariants and rejects nested secrets', async () => {
  await store.createWorkspace({ id: 'ws_merge', name: 'Merge', slug: 'merge', createdBy: 'test' });
  const merge = store.forWorkspace('ws_merge');
  await merge.seedDefaultOrg({ reset: true });
  const exported = await merge.exportData({ id: 'ws_merge', name: 'Merge', slug: 'merge' });

  const dupHandle = {
    ...exported,
    employees: [{
      ...exported.employees.find((e) => e.id === 'emp_ada'),
      id: 'emp_dup_handle',
      display_name: 'Dup Handle',
      agent_handle: 'ada',
      position_id: null,
      state: 'draft',
      desired_state: 'draft',
    }],
    reporting_edges: [],
    contracts: [],
    employee_events: [],
    sync_changes: [],
  };
  const dupHandleRes = await api('POST', '/api/import?mode=merge', dupHandle, {
    headers: { 'x-workforce-workspace': 'ws_merge' },
  });
  assert.equal(dupHandleRes.status, 409, dupHandleRes.text);
  assert.match(dupHandleRes.json.error, /agent_handle/);

  const dupPosition = {
    ...exported,
    employees: [{
      ...exported.employees.find((e) => e.id === 'emp_ada'),
      id: 'emp_dup_pos',
      display_name: 'Dup Pos',
      agent_handle: 'duppos',
      team_id: 'team_leadership',
      position_id: 'pos_chief_of_staff',
    }],
    reporting_edges: [],
    contracts: [],
    employee_events: [],
    sync_changes: [],
  };
  const dupPositionRes = await api('POST', '/api/import?mode=merge', dupPosition, {
    headers: { 'x-workforce-workspace': 'ws_merge' },
  });
  assert.equal(dupPositionRes.status, 409, dupPositionRes.text);
  assert.match(dupPositionRes.json.error, /Position already has an employee/);

  // A valid merge update still applies.
  const validMerge = {
    ...exported,
    employees: [{ ...exported.employees.find((e) => e.id === 'emp_ada'), display_name: 'Ada Merged' }],
    reporting_edges: [],
    contracts: [],
    employee_events: [],
    sync_changes: [],
  };
  const validRes = await api('POST', '/api/import?mode=merge', validMerge, {
    headers: { 'x-workforce-workspace': 'ws_merge' },
  });
  assert.equal(validRes.status, 200, validRes.text);
  const mergedAda = await merge.getEmployee('emp_ada');
  assert.equal(mergedAda.display_name, 'Ada Merged');

  await store.createWorkspace({ id: 'ws_secret', name: 'Secret', slug: 'secret', createdBy: 'test' });
  const secretExport = {
    ...exported,
    positions: exported.positions.map((p) => (p.id === 'pos_qa' ? { ...p, default_spec: { ...p.default_spec, api_key: 'sk-leak' } } : p)),
  };
  const secretPosRes = await api('POST', '/api/import', secretExport, {
    headers: { 'x-workforce-workspace': 'ws_secret' },
  });
  assert.equal(secretPosRes.status, 400, secretPosRes.text);
  assert.match(secretPosRes.json.error, /metadata only/);

  const secretEmpExport = {
    ...exported,
    employees: exported.employees.map((e) => (e.id === 'emp_kit' ? { ...e, runtime: { ...e.runtime, api_key: 'sk-runtime' } } : e)),
  };
  const secretEmpRes = await api('POST', '/api/import', secretEmpExport, {
    headers: { 'x-workforce-workspace': 'ws_secret' },
  });
  assert.equal(secretEmpRes.status, 400, secretEmpRes.text);
  assert.match(secretEmpRes.json.error, /metadata only/);
});

test('POST /api/teams accepts lead_employee_id on creation', async () => {
  const team = await api('POST', '/api/teams', { name: 'Lead Team', lead_employee_id: 'emp_ada' });
  assert.equal(team.status, 201, team.text);
  assert.equal(team.json.team.lead_employee_id, 'emp_ada');
});

test('GET /skill.md is public in local mode', async () => {
  const res = await fetch(base + '/skill.md');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const text = await res.text();
  assert.match(text, /^---\nname: crew\n/);
  assert.match(text, /source of truth/);
});

function crewChartFixture() {
  const teamDefs = [
    ['team_engineering', 'Engineering'],
    ['team_leadership', 'Leadership'],
    ['team_operations', 'Operations'],
    ['team_product', 'Product'],
    ['team_quality', 'Quality'],
    ['team_research', 'Research'],
  ];
  const emp = (id, display_name, title, team_id, state = 'active') => ({
    id, display_name, title, team_id, state, direct_reports: [],
  });
  const jess = emp('emp_jess', 'Jessica', 'Chief of Staff', 'team_leadership');
  const marlow = emp('emp_legal', 'Marlow', 'Legal Reviewer', 'team_operations');
  const tally = emp('emp_cpa', 'Tally', 'CPA Analyst', 'team_operations');
  const quinn = emp('emp_people', 'Quinn', 'Engineering Manager', 'team_engineering');
  const suds = emp('emp_pm', 'Suds', 'Product Manager', 'team_product');
  const researcher = emp('emp_researcher', 'Researcher', 'Researcher', 'team_research');
  const bob = emp('emp_developer', 'Bob', 'Staff TL / Backend Developer', 'team_engineering');
  const cipher = emp('emp_security', 'Cipher', 'Security Engineer', 'team_engineering');
  const kit = emp('emp_frontend', 'Kit', 'Frontend Developer', 'team_engineering');
  const nimbus = emp('emp_cloud', 'Nimbus', 'Cloud Architect', 'team_engineering');
  const otto = emp('emp_devops', 'Otto', 'DevOps / Release Engineer', 'team_engineering');
  const vera = emp('emp_qa', 'Vera', 'QA Engineer', 'team_quality');
  const mira = emp('emp_designer', 'Mira', 'UI/UX Designer', 'team_product');
  const writer = emp('emp_writer', 'Writer', 'Writer', 'team_research');
  quinn.direct_reports = [bob, cipher, kit, nimbus, otto, vera];
  suds.direct_reports = [mira];
  researcher.direct_reports = [writer];
  jess.direct_reports = [marlow, tally, quinn, suds, researcher];
  const employees = [jess, marlow, tally, quinn, suds, researcher, bob, cipher, kit, nimbus, otto, vera, mira, writer];
  return {
    org: { name: 'Tenon Crew' },
    counts: { teams: 6, positions: 14, employees: 14, reporting_edges: 13 },
    teams: teamDefs.map(([id, name]) => ({
      id,
      name,
      employees: employees.filter((e) => e.team_id === id),
    })),
    reporting_tree: [jess],
    reporting_edges: [],
    unassigned_employees: [],
  };
}

test('org graph renders the 14-agent crew in both layouts with legend and edges', () => {
  const html = renderOrgGraph(crewChartFixture(), { base: '/w/tenon-crew' });
  const svgs = html.match(/<svg[\s\S]*?<\/svg>/g) || [];
  assert.equal(svgs.length, 2);
  for (const svg of svgs) {
    assert.equal((svg.match(/class="node-link"/g) || []).length, 14);
    assert.equal((svg.match(/class="edge"/g) || []).length, 13);
  }
  assert.equal((html.match(/href="#team-/g) || []).length, 6);
  assert.ok(!html.includes('<script'), 'graph must not contain a script element');
  assert.match(html, /class="graph-desktop"/);
  assert.match(html, /class="graph-mobile"/);
  assert.match(html, /class="graph-count">14 agents <span>· 6 teams · 13 reporting lines<\/span>/);
  assert.match(html, /aria-label="Quinn, Engineering Manager, Engineering team, reports to Jessica, 6 direct reports"/);
  assert.match(html, /aria-label="Bob, Staff TL \/ Backend Developer, Engineering team, reports to Quinn"/);
  assert.match(html, /<ul class="sr-only" aria-label="Reporting lines">/);
  assert.equal((html.match(/reports to [^.<]+\./g) || []).length, 13);
  assert.match(html, /Select an agent to open their record\. Hover or tab to a card to trace its reporting lines\./);
});

test('org page places the graph under Org chart and keeps teams and positions', async () => {
  const org = await getPage('/');
  assert.equal(org.status, 200);
  assert.ok(org.text.includes('id="org-chart-heading">Org chart</h2>'));
  assert.ok(org.text.includes('class="card graph-card"'));
  assert.ok(org.text.includes('<h2>Teams and positions</h2>'));
  assert.ok(!org.text.includes('reporting edge'));
  assert.ok(!org.text.includes('class="tree"'));
  assert.ok(org.text.indexOf('class="stats"') < org.text.indexOf('class="card graph-card"'));
  assert.ok(org.text.indexOf('class="card graph-card"') < org.text.indexOf('<h2>Teams and positions</h2>'));
  assert.match(org.text, /\.graph-mobile \{ display: none; \}/);
  assert.match(org.text, /\.graph-scroll:focus-visible \{[^}]*outline: 2px solid #0F172A/);
  assert.match(org.text, /@media \(max-width: 960px\) \{[\s\S]*?\.graph-desktop \{ display: none; \}[\s\S]*?\.graph-mobile \{ display: block; \}[\s\S]*?\.graph-scroll-note \{ display: none; \}/);
});

test('org graph empty, one-agent and no-edge states use the specified copy', () => {
  const empty = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 0, teams: 0, reporting_edges: 0 },
    teams: [],
    reporting_tree: [],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '', canWrite: true });
  assert.match(empty, /No agents yet/);
  // With no teams the only primary action is creating the first team (Team is required on an agent).
  assert.match(empty, /Create the first team, then add an agent and pick who they report to\. The org chart draws itself\./);
  assert.match(empty, /href="\/teams\/new">Create the first team<\/a>/);
  assert.ok(!empty.includes('href="/employees/new"'), 'no New agent CTA while there are no teams');
  assert.ok(!empty.includes('<svg'));
  const emptyWithTeam = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 0, teams: 1, reporting_edges: 0 },
    teams: [{ id: 'team_research', name: 'Research', employees: [] }],
    reporting_tree: [],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '', canWrite: true });
  assert.match(emptyWithTeam, /Add an agent and pick who they report to\. The org chart draws itself\./);
  assert.match(emptyWithTeam, /href="\/employees\/new">New agent<\/a>/);
  assert.match(emptyWithTeam, /href="\/teams\/new">New team<\/a>/);
  const emptyReadOnly = renderOrgGraph({
    counts: { employees: 0 },
    teams: [],
    reporting_tree: [],
  }, { base: '', canWrite: false });
  assert.ok(!emptyReadOnly.includes('New agent'));
  assert.ok(!emptyReadOnly.includes('Create the first team'));
  assert.match(emptyReadOnly, /Ask a workspace owner or admin to create the first team\. Then you can add an agent\./);

  const solo = {
    id: 'emp_solo', display_name: 'Solo', title: 'Chief of Staff', state: 'active',
    team_id: 'team_leadership', direct_reports: [],
  };
  const one = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 1, teams: 1, reporting_edges: 0 },
    teams: [{ id: 'team_leadership', name: 'Leadership', employees: [solo] }],
    reporting_tree: [solo],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '' });
  assert.match(one, /1 agent <span>· 1 team · 0 reporting lines<\/span>/);
  assert.match(one, /Select the agent to open their record\./);
  assert.match(one, /class="card" x="443" y="8" width="114"/);
  assert.ok(!one.includes('team-legend'));
  assert.equal((one.match(/class="node-link"/g) || []).length, 2);
  assert.equal((one.match(/class="edge"/g) || []).length, 0);

  const roots = ['Ada', 'Grace', 'Linus'].map((name, i) => ({
    id: `emp_${i}`, display_name: name, title: 'Agent', state: 'active',
    team_id: i % 2 ? 'team_research' : 'team_leadership', direct_reports: [],
  }));
  const noEdges = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 3, teams: 2, reporting_edges: 0 },
    teams: [
      { id: 'team_leadership', name: 'Leadership', employees: [roots[0], roots[2]] },
      { id: 'team_research', name: 'Research', employees: [roots[1]] },
    ],
    reporting_tree: roots,
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '' });
  assert.match(noEdges, /No reporting lines yet\. Set a manager on an agent to draw the first line\./);
  assert.equal((noEdges.match(/class="node-link"/g) || []).length, 6);
  assert.equal((noEdges.match(/class="edge"/g) || []).length, 0);
  assert.equal((noEdges.match(/href="#team-/g) || []).length, 2);
});

test('org graph escapes names and widens the desktop viewBox past eight leaves', () => {
  const bad = {
    id: 'emp_bad', display_name: '<script>alert(1)</script>', title: '<b>Bold</b>',
    state: 'draft', team_id: 'team_leadership', direct_reports: [],
  };
  const escaped = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 1, teams: 1, reporting_edges: 0 },
    teams: [{ id: 'team_leadership', name: 'Leadership', employees: [bad] }],
    reporting_tree: [bad],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '' });
  assert.ok(!escaped.includes('<script'));
  assert.ok(escaped.includes('&lt;script&gt;'));
  assert.ok(escaped.includes('&lt;b&gt;Bold&lt;/b&gt;'));
  assert.match(escaped, /class="n-state"/);

  const root = { id: 'emp_root', display_name: 'Root', title: 'Lead', state: 'active', team_id: 'team_leadership', direct_reports: [] };
  root.direct_reports = Array.from({ length: 9 }, (_, i) => ({
    id: `emp_leaf_${i}`, display_name: `Leaf ${i}`, title: 'Agent', state: 'active',
    team_id: 'team_leadership', direct_reports: [],
  }));
  const wide = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 10, teams: 1, reporting_edges: 9 },
    teams: [{ id: 'team_leadership', name: 'Leadership', employees: [root, ...root.direct_reports] }],
    reporting_tree: [root],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '' });
  assert.match(wide, /class="graph-body graph-scroll"/);
  assert.match(wide, /class="org-svg org-svg--desktop org-svg--wide"/);
  assert.match(wide, /viewBox="0 0 1124 220"/);
  assert.match(wide, /class="graph-body graph-scroll" tabindex="0" role="region" aria-label="Org graph — scroll horizontally to see all agents"/);
  assert.match(wide, /<span class="graph-scroll-note">Scroll to see the whole org\.<\/span>/);
  assert.equal((wide.match(/class="edge"/g) || []).length, 18);
});

test('org graph treats shallow-level overflow as wide and keeps the note mobile-only', () => {
  const root = { id: 'emp_root', display_name: 'Root', title: 'Lead', state: 'active', team_id: 'team_leadership', direct_reports: [] };
  const leaves = Array.from({ length: 8 }, (_, i) => ({
    id: `emp_leaf_${i}`, display_name: `Leaf ${i}`, title: 'Agent', state: 'active',
    team_id: 'team_leadership', direct_reports: [],
  }));
  const manager = {
    id: 'emp_manager', display_name: 'Manager', title: 'Lead', state: 'active',
    team_id: 'team_leadership',
    direct_reports: Array.from({ length: 5 }, (_, i) => ({
      id: `emp_deep_${i}`, display_name: `Deep ${i}`, title: 'Agent', state: 'active',
      team_id: 'team_leadership', direct_reports: [],
    })),
  };
  root.direct_reports = [...leaves, manager];
  const all = [root, ...leaves, manager, ...manager.direct_reports];
  const html = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: all.length, teams: 1, reporting_edges: 13 },
    teams: [{ id: 'team_leadership', name: 'Leadership', employees: all }],
    reporting_tree: [root],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '' });
  assert.match(html, /class="org-svg org-svg--desktop org-svg--wide" viewBox="0 0 1124 348"/);
  assert.match(html, /class="graph-body graph-scroll" tabindex="0" role="region"/);
  assert.match(html, /<span class="graph-scroll-note">Scroll to see the whole org\.<\/span>/);
});

test('org graph truncates team labels and keeps the full name in aria/title', () => {
  const longTeam = 'Customer Experience and Strategic Partnerships Division';
  const longNode = {
    id: 'emp_long', display_name: 'Alex', title: 'Agent', state: 'active',
    team_id: 'team_long', direct_reports: [],
  };
  const longHtml = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 1, teams: 1, reporting_edges: 0 },
    teams: [{ id: 'team_long', name: longTeam, employees: [longNode] }],
    reporting_tree: [longNode],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '' });
  const longDesktop = longHtml.match(/<svg class="org-svg org-svg--desktop[\s\S]*?<\/svg>/)[0];
  const longMobile = longHtml.match(/<svg class="org-svg org-svg--mobile[\s\S]*?<\/svg>/)[0];
  const desktopTeam = longDesktop.match(/class="n-team"[^>]*>([^<]*)</)[1];
  const mobileTeam = longMobile.match(/class="n-team"[^>]*>([^<]*)</)[1];
  assert.ok(desktopTeam.length <= 16 && desktopTeam.endsWith('…'));
  assert.ok(mobileTeam.length <= 30 && mobileTeam.endsWith('…'));
  assert.ok(longDesktop.includes(`aria-label="Alex, Agent, ${longTeam} team, top of the org"`));
  assert.ok(longDesktop.includes(`<title>Alex — Agent · ${longTeam}</title>`));

  const eng = {
    id: 'emp_eng', display_name: 'Sam', title: 'Agent', state: 'onboarding',
    team_id: 'team_eng', direct_reports: [],
  };
  const pillHtml = renderOrgGraph({
    org: { name: 'Tenon Crew' },
    counts: { employees: 1, teams: 1, reporting_edges: 0 },
    teams: [{ id: 'team_eng', name: 'Engineering', employees: [eng] }],
    reporting_tree: [eng],
    reporting_edges: [],
    unassigned_employees: [],
  }, { base: '' });
  const pillDesktop = pillHtml.match(/<svg class="org-svg org-svg--desktop[\s\S]*?<\/svg>/)[0];
  const pillMobile = pillHtml.match(/<svg class="org-svg org-svg--mobile[\s\S]*?<\/svg>/)[0];
  assert.match(pillDesktop, /class="n-state"/);
  assert.equal(pillDesktop.match(/class="n-team"[^>]*>([^<]*)</)[1], 'Enginee…');
  assert.equal(pillMobile.match(/class="n-team"[^>]*>([^<]*)</)[1], 'Engineering');
  assert.ok(pillDesktop.includes('aria-label="Sam, Agent, Engineering team, top of the org, state onboarding"'));
  assert.ok(pillDesktop.includes('<title>Sam — Agent · Engineering · onboarding</title>'));
});
