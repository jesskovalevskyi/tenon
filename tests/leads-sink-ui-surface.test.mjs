// Lead sink on the UI surface (prod incident: POST /api/leads -> 404 on tenon-ui).
// tenon-ui runs TENON_SURFACE=ui and the surface check rejected every /api/* path
// before handleHosted routed the sink. The sink is public (shared secret, no
// session), so it must pass the ui surface check; other /api/* paths stay 404.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-leads-ui-surface-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_SURFACE = 'ui';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.TENON_LEADS_SECRET = 'test-leads-secret-0123456789abcdef';
process.env.TENON_LEADS_WORKSPACE = 'main';
process.env.TENON_LEADS_AGENT = 'jess';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const SECRET = process.env.TENON_LEADS_SECRET;
const now = '2027-01-01T00:00:00.000Z';
await store.createWorkspace({
  id: 'ws_main', name: 'Main', slug: 'main', ownerEmail: 'owner@example.com', createdBy: 'cli', now,
});
const ws = store.forWorkspace('ws_main');

async function postLead(body, { secret = SECRET } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (secret !== null) headers['x-leads-secret'] = secret;
  const res = await fetch(`${base}/api/leads`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}

test('ui surface: POST /api/leads reaches the sink (401 without secret, 201 with it)', async () => {
  const missing = await postLead({ source: 'hire', email: 'dana@acme.example' }, { secret: null });
  assert.equal(missing.status, 401, missing.text);
  assert.equal(missing.json.code, 'unauthorized');

  const res = await postLead({
    source: 'boxwith-contact',
    email: 'ops@acme.example',
    team_size: '1-9 engineers',
    blocker: 'Local model only.',
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.ok, true);
  assert.match(res.json.id, /^tsk_/);
  const row = await ws.getTaskRow(res.json.id);
  assert.ok(row, 'lead stored as one task');
  assert.equal(row.project, 'boxwith');
  assert.equal(row.owner_agent, 'jess');
});

test('ui surface: other /api/* paths stay 404 and the MCP route stays closed', async () => {
  const tasks = await fetch(`${base}/api/tasks`);
  assert.equal(tasks.status, 404, 'GET /api/tasks is API-only');
  const mcp = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(mcp.status, 404, 'POST /mcp is API-only');
  const leadsGet = await fetch(`${base}/api/leads`);
  assert.equal(leadsGet.status, 405, 'GET /api/leads is 405 from the sink, not a surface 404');
});
