// Lead sink fails closed: with TENON_LEADS_SECRET unset the endpoint answers 503
// leads_not_configured and stores nothing (never a fake success).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-leads-sink-unconf-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
delete process.env.TENON_LEADS_SECRET;
process.env.TENON_LEADS_WORKSPACE = 'main';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('lead sink answers 503 leads_not_configured when TENON_LEADS_SECRET is unset', async () => {
  const res = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-leads-secret': 'anything' },
    body: JSON.stringify({ source: 'hire', email: 'a@b.co', company: 'A', roles: ['QA'], work: 'x' }),
  });
  const text = await res.text();
  assert.equal(res.status, 503, text);
  assert.equal(JSON.parse(text).code, 'leads_not_configured');
});
