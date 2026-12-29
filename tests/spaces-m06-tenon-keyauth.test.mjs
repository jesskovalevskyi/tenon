// SEC-02: tenon API key auth rejects a workspace marked purging (written by
// Spaces into the shared workspace doc).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateApiKey } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m06-tenon-keyauth-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_SURFACE = 'api';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_PUBLIC_URL = 'http://127.0.0.1';
delete process.env.TENON_ALLOWED_EMAILS;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SEC-02: tenon API key auth rejects a workspace marked purging', async () => {
  const owner = await store.upsertUser({ googleSub: 'sub_ka', email: 'ka@example.com', name: 'KA' });
  await store.createWorkspace({
    id: 'ws_ka', name: 'KA', slug: 'ka', ownerUserId: owner.id, createdBy: 'seed',
  });
  const generated = generateApiKey();
  await store.createApiKey({
    id: 'key_ka', workspaceId: 'ws_ka', keyHash: generated.keyHash,
    prefix: generated.prefix, label: 'k', createdBy: 'seed', now: new Date().toISOString(),
  });
  const ok = await fetch(`${base}/api/goals`, {
    headers: { authorization: `Bearer ${generated.key}` },
  });
  assert.equal(ok.status, 200, await ok.text());
  store.db.prepare('UPDATE workspaces SET purging_at = ? WHERE id = ?')
    .run(new Date().toISOString(), 'ws_ka');
  const denied = await fetch(`${base}/api/goals`, {
    headers: { authorization: `Bearer ${generated.key}` },
  });
  const deniedText = await denied.text();
  assert.equal(denied.status, 403, deniedText);
  const body = JSON.parse(deniedText);
  assert.equal(body.code, 'workspace_purging');
});
