import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PUBLIC_DENYLIST,
  findDenylistHits,
  redactText,
  redactRecord,
  assertPublicPayloadClean,
  assertPublicCrewPayloadClean,
  findPublicCrewHits,
} from '../lib/workforce-public.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-public-'));
process.env.WORKFORCE_DB = path.join(tmpDir, 'workforce.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.WORKFORCE_AUTH = 'off';
process.env.WORKFORCE_DEV_INSECURE = '1';
process.env.WORKFORCE_STORE = 'sqlite';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.WORKFORCE_SURFACE;
delete process.env.WORKFORCE_PUBLIC_URL;

const { server, store } = await import('../workforce/server.mjs');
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
  return { status: res.status, headers: res.headers, json, text };
}

const wf = store.forWorkspace('wf_default');
await wf.seedDefaultOrg({ reset: true });

test('redaction replaces emails, paths, tokens, project ids and surnames; denylist is fail-closed', () => {
  const raw = [
    'Mail jess@kovalevskyi.com and tenon-build@ and @JessicaFox.',
    'Path /home/node/.openclaw/bin/gog and repo jesskovalevskyi/tenon.',
    'IP 192.168.1.125; keys sk-abcdefghijklmnop, ghp_abcdefghijkl, xoxb-1234567890-abc, tnn_abcdefghijkl, wfe_abcdefghijkl.',
    'Project gen-lang-client-0666974601 number 154943889340.',
    'Files live under task-id and this is Risk-based.',
  ].join('\n');
  const clean = redactText(raw);
  assert.deepEqual(findDenylistHits(clean), []);
  for (const term of PUBLIC_DENYLIST) assert.ok(!clean.toLowerCase().includes(term), `must not contain ${term}`);
  assert.ok(clean.includes('[redacted-email]'));
  assert.ok(clean.includes('[openclaw-path]'));
  assert.ok(clean.includes('[redacted-token]'));
  assert.ok(clean.includes('[redacted-project]'));
  assert.ok(clean.includes('task_id'));
  assert.ok(clean.includes('risk based'));
  assert.throws(() => assertPublicPayloadClean({ x: 'leak@example.com' }), /denylist/);
  assert.throws(() => assertPublicPayloadClean({ x: '/home/node/secret' }), /denylist/);

  // Structural fields (ids, slugs, references) are never rewritten by redaction.
  const rec = redactRecord({ slug: 'sk-abcdefgh', id: 'emp_sk-abcdefgh', name: 'sk-abcdefgh' });
  assert.equal(rec.slug, 'sk-abcdefgh');
  assert.equal(rec.id, 'emp_sk-abcdefgh');
  assert.equal(rec.name, '[redacted-token]');

  // F8: `source` is not a structural key; a path there is redacted and rejected raw.
  assert.throws(() => assertPublicPayloadClean({ source: '/home/node/secret' }), /denylist/);
  assert.equal(redactRecord({ source: '/home/node/secret' }).source, '[openclaw-path]');

  // F5/F7: the runtime denylist covers the full sanitization bar.
  for (const leak of [
    'spark-cluster/DeepSeek-V4.1-Flash-1214', 'Context4', 'b0noi', 'https://crew.tenon.page',
    'https://tenon-api-xyz.run.app', 'Alpaca', 'gen-lang-client-0666974601', 'tenon-spaces',
    'github-private', '1password',
  ]) {
    assert.ok(findDenylistHits({ x: leak }).length > 0, `denylist must catch ${leak}`);
  }
});

test('public org publication, allowlist envelope, live read, list, 404 and immediate unpublish', async () => {
  // Put private and sensitive fields on an employee; the public serializer must drop/redact them.
  const patch = await api('PATCH', '/api/employees/emp_ada', {
    instructions: 'Contact jane@example.com at /home/node/secret; key sk-abcdefghijklmnop; project gen-lang-client-1234567890; task-id risk-based.',
    budget_monthly_usd: 900,
    context_ref: 'https://context.example/private',
  });
  assert.equal(patch.status, 200, patch.text);

  const noPub = await api('GET', '/api/org/publication');
  assert.equal(noPub.status, 200, noPub.text);
  assert.equal(noPub.json.publication, null);

  const publish = await api('POST', '/api/org/publication', { slug: 'acme-crew' });
  assert.equal(publish.status, 201, publish.text);
  assert.equal(publish.json.publication.slug, 'acme-crew');
  assert.match(publish.json.publication.url, /\/public\/orgs\/acme-crew$/);

  const pub = await api('GET', '/api/org/publication');
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.json.publication.slug, 'acme-crew');

  const res = await api('GET', '/public/orgs/acme-crew');
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('cache-control'), /public, max-age=60/);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(res.headers.get('set-cookie'), null);
  const env = res.json;
  assert.equal(env.format, 'tenon-workforce-public-org');
  assert.equal(env.format_version, 1);
  assert.equal(env.slug, 'acme-crew');
  assert.equal(env.name, 'Tenon Crew');
  assert.ok(env.generated_at);
  assert.deepEqual(env.org, { name: 'Tenon Crew', timezone: 'UTC', currency: 'USD' });
  assert.equal(env.teams.length, 3);
  assert.equal(env.positions.length, 6);
  assert.equal(env.employees.length, 6);
  assert.equal(env.reporting_edges.length, 2);

  const expectedEmployeeKeys = [
    'agent_handle', 'display_name', 'id', 'instructions', 'model', 'position_id',
    'program', 'reports_to_employee_id', 'role_key', 'team_id', 'title', 'tools',
  ].sort();
  for (const e of env.employees) assert.deepEqual(Object.keys(e).sort(), expectedEmployeeKeys);
  assert.deepEqual(Object.keys(env.teams[0]).sort(), ['charter', 'id', 'lead_employee_id', 'name', 'parent_team_id', 'slug'].sort());
  assert.deepEqual(Object.keys(env.positions[0]).sort(), ['id', 'reports_to_position_id', 'role_key', 'status', 'team_id', 'title'].sort());
  assert.deepEqual(Object.keys(env.reporting_edges[0]).sort(), ['employee_id', 'kind', 'manager_employee_id'].sort());

  const json = res.text.toLowerCase();
  for (const forbidden of [
    'workspace_id', 'wf_default', 'members', 'budget_monthly_usd', 'budget_used_usd',
    'context_ref', 'runtime', 'shared_agent', 'created_by', 'default_spec', 'reviews',
    'contracts', 'employee_events', 'audit', 'sync_changes', 'termination',
  ]) {
    assert.ok(!json.includes(forbidden), `public payload must not contain ${forbidden}`);
  }
  for (const term of PUBLIC_DENYLIST) assert.ok(!json.includes(term), `public payload must not contain ${term}`);
  const ada = env.employees.find((e) => e.id === 'emp_ada');
  assert.ok(ada.instructions.includes('[redacted-email]'));
  assert.ok(ada.instructions.includes('[openclaw-path]'));
  assert.ok(ada.instructions.includes('[redacted-token]'));
  assert.ok(ada.instructions.includes('[redacted-project]'));
  assert.ok(!ada.instructions.includes('@'));

  const list = await api('GET', '/public/orgs');
  assert.equal(list.status, 200, list.text);
  assert.equal(list.headers.get('access-control-allow-origin'), '*');
  assert.equal(list.json.count, 1);
  assert.deepEqual(list.json.orgs.map((o) => o.slug), ['acme-crew']);
  assert.equal(list.json.orgs[0].name, 'Tenon Crew');

  const missing = await api('GET', '/public/orgs/no-such-slug');
  assert.equal(missing.status, 404, missing.text);

  // Reserved and invalid slugs.
  for (const slug of ['api', 'mcp', 'public', 'health', 'default', 'Bad_Slug', 'a', 'x'.repeat(64)]) {
    const bad = await api('POST', '/api/org/publication', { slug });
    assert.equal(bad.status, 400, `${slug}: ${bad.text}`);
  }

  // Another workspace cannot claim the slug.
  await store.createWorkspace({ id: 'ws_other', name: 'Other', slug: 'other', createdBy: 'test' });
  const taken = await api('POST', '/api/org/publication', { slug: 'acme-crew' }, { headers: { 'x-workforce-workspace': 'ws_other' } });
  assert.equal(taken.status, 409, taken.text);
  assert.equal(taken.json.code, 'slug_taken');

  // One public slug per workspace: publishing a new one replaces the old.
  const second = await api('POST', '/api/org/publication', { slug: 'acme-crew-v2' });
  assert.equal(second.status, 201, second.text);
  assert.equal((await api('GET', '/public/orgs/acme-crew')).status, 404);
  assert.equal((await api('GET', '/public/orgs/acme-crew-v2')).status, 200);

  const unpub = await api('DELETE', '/api/org/publication');
  assert.equal(unpub.status, 200, unpub.text);
  assert.deepEqual(unpub.json, { ok: true });
  assert.equal((await api('GET', '/public/orgs/acme-crew-v2')).status, 404);
  assert.equal((await api('GET', '/api/org/publication')).json.publication, null);
  assert.equal((await api('GET', '/public/orgs')).json.count, 0);
});

test('public MCP is stateless JSON-RPC: initialize, tools/list, tools/call, no SSE', async () => {
  const publish = await api('POST', '/api/org/publication', { slug: 'mcp-crew' });
  assert.equal(publish.status, 201, publish.text);

  const get = await api('GET', '/public/mcp');
  assert.equal(get.status, 405, get.text);

  const init = await api('POST', '/public/mcp', {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.jsonrpc, '2.0');
  assert.equal(init.json.id, 1);
  assert.equal(init.json.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.json.result.capabilities, { tools: {} });
  assert.equal(init.json.result.serverInfo.name, 'tenon-workforce-public');
  assert.equal(init.headers.get('set-cookie'), null);
  assert.equal(init.headers.get('mcp-session-id'), null);
  assert.equal(init.headers.get('access-control-allow-origin'), '*');
  assert.match(init.headers.get('content-type'), /application\/json/);

  const notified = await api('POST', '/public/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notified.status, 202, notified.text);
  assert.equal(notified.text, '');

  const list = await api('POST', '/public/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.status, 200, list.text);
  const names = list.json.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['get_public_org', 'list_public_orgs']);
  const getTool = list.json.result.tools.find((t) => t.name === 'get_public_org');
  assert.deepEqual(getTool.inputSchema.required, ['slug']);

  const orgs = await api('POST', '/public/mcp', {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'list_public_orgs', arguments: {} },
  });
  assert.equal(orgs.status, 200, orgs.text);
  const orgsPayload = JSON.parse(orgs.json.result.content[0].text);
  assert.equal(orgsPayload.count, 1);
  assert.equal(orgsPayload.orgs[0].slug, 'mcp-crew');

  const org = await api('POST', '/public/mcp', {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'get_public_org', arguments: { slug: 'mcp-crew' } },
  });
  assert.equal(org.status, 200, org.text);
  assert.equal(org.json.result.isError, undefined);
  const envelope = JSON.parse(org.json.result.content[0].text);
  assert.equal(envelope.format, 'tenon-workforce-public-org');
  assert.equal(envelope.slug, 'mcp-crew');
  assert.equal(envelope.employees.length, 6);
  const viaHttp = await api('GET', '/public/orgs/mcp-crew');
  assert.equal(viaHttp.json.employees.length, envelope.employees.length);
  assert.deepEqual(viaHttp.json.employees.map((e) => e.id), envelope.employees.map((e) => e.id));

  const missing = await api('POST', '/public/mcp', {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'get_public_org', arguments: { slug: 'nope' } },
  });
  assert.equal(missing.status, 200, missing.text);
  assert.equal(missing.json.result.isError, true);
  assert.equal(missing.json.result.content[0].text, 'Public org not found');

  const unknown = await api('POST', '/public/mcp', { jsonrpc: '2.0', id: 6, method: 'bogus/method' });
  assert.equal(unknown.status, 200, unknown.text);
  assert.equal(unknown.json.error.code, -32601);

  const badJsonRes = await fetch(`${base}/public/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not-json',
  });
  const badJson = await badJsonRes.json();
  assert.equal(badJsonRes.status, 200);
  assert.equal(badJson.error.code, -32700);
});

test('instructions cap is 16,000 chars on create, patch, default_spec and import with no truncation', async () => {
  const tooLong = 'x'.repeat(16001);
  const exact = 'y'.repeat(16000);

  const createTooLong = await api('POST', '/api/employees', {
    display_name: 'Long Prompt', team_id: 'team_delivery', instructions: tooLong,
  });
  assert.equal(createTooLong.status, 400, createTooLong.text);
  assert.match(createTooLong.json.error, /max 16000/);

  const createOk = await api('POST', '/api/employees', {
    display_name: 'Exact Prompt', team_id: 'team_delivery', instructions: exact,
  });
  assert.equal(createOk.status, 201, createOk.text);
  assert.equal(createOk.json.employee.instructions.length, 16000);

  const patchTooLong = await api('PATCH', `/api/employees/${createOk.json.employee.id}`, { instructions: tooLong });
  assert.equal(patchTooLong.status, 400, patchTooLong.text);
  assert.match(patchTooLong.json.error, /max 16000/);

  const positionTooLong = await api('POST', '/api/positions', {
    team_id: 'team_delivery', title: 'Long Spec', default_spec: { instructions: tooLong },
  });
  assert.equal(positionTooLong.status, 400, positionTooLong.text);
  assert.match(positionTooLong.json.error, /max 16000/);

  const payload = {
    format: 'tenon-workforce-export',
    format_version: 1,
    org: { name: 'Import Co', timezone: 'UTC', currency: 'USD' },
    teams: [{ id: 't1', name: 'Team', slug: 'team' }],
    positions: [],
    employees: [{ id: 'e1', display_name: 'Imported', team_id: 't1', instructions: tooLong }],
    reporting_edges: [],
  };
  const imported = await api('POST', '/api/import', payload);
  assert.equal(imported.status, 400, imported.text);
  assert.match(imported.json.error, /max 16000/);
});

test('public crew payload allows the placeholder email and Tenon product names, but not PII or private hosts', () => {
  const clean = {
    name: 'Tenon Crew',
    instructions: 'USER runs Tenon at https://tenon.page. Mail user@example.com. Deploy with gcloud.',
  };
  assert.deepEqual(findPublicCrewHits(clean), []);
  assert.doesNotThrow(() => assertPublicCrewPayloadClean(clean));

  for (const bad of [
    { instructions: 'Slava' },
    { instructions: 'family' },
    { instructions: 'mail a@b.co' },
    { instructions: 'https://tenon-api-x.run.app' },
    { instructions: 'ghp_abcdefghijklmnop' },
    { instructions: 'gen-lang-client-0666974601' },
  ]) {
    assert.throws(() => assertPublicCrewPayloadClean(bad), /denylist/);
  }

  // The public-crew read path preserves the placeholder email; the normal
  // public-org path still redacts it.
  const kept = redactRecord({ instructions: 'Mail user@example.com.' }, null, { keepPlaceholderEmail: true });
  assert.equal(kept.instructions, 'Mail user@example.com.');
  const normal = redactRecord({ instructions: 'Mail user@example.com.' });
  assert.ok(!normal.instructions.includes('@'));
});
