import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSqliteWorkforceStore } from '../lib/workforce-store-sqlite.mjs';
import { generateApiKey } from '../lib/auth.mjs';
import { newId, nowIso } from '../lib/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-shared-limits-'));
const dbPath = path.join(tmpDir, 'workforce.sqlite');
const children = [];

after(async () => {
  for (const child of children) {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startServer() {
  const port = await freePort();
  const env = { ...process.env };
  for (const key of ['K_SERVICE', 'NODE_ENV', 'WORKFORCE_SURFACE', 'WORKFORCE_DEV_INSECURE']) delete env[key];
  Object.assign(env, {
    WORKFORCE_DB: dbPath,
    TASKS_DB: path.join(tmpDir, 'tasks.sqlite'),
    WORKFORCE_STORE: 'sqlite',
    WORKFORCE_AUTH: 'google',
    WORKFORCE_GOOGLE_CLIENT_ID: 'test-client-id',
    WORKFORCE_GOOGLE_CLIENT_SECRET: 'test-client-secret',
    WORKFORCE_SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789abcdef',
    WORKFORCE_PUBLIC_URL: 'https://crew.tenon.page',
    HOST: '127.0.0.1',
    PORT: String(port),
  });
  const child = spawn(process.execPath, ['workforce/server.mjs'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${err}`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error(`server did not start: ${err}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return { base, child };
}

test('rate-limit counters are shared across two server instances using the same store', async () => {
  const setup = createSqliteWorkforceStore({ dbPath });
  await setup.init();
  await setup.ensureDefaultWorkspace();
  await setup.createWorkspace({ id: 'ws_shared', name: 'Shared Limits', slug: 'shared-limits', createdBy: 'test' });
  const wf = setup.forWorkspace('ws_shared');
  await wf.seedDefaultOrg({ reset: true });
  const generated = generateApiKey();
  await setup.createApiKey({
    id: newId('key'),
    workspaceId: 'ws_shared',
    keyHash: generated.keyHash,
    prefix: generated.prefix,
    label: 'shared limit key',
    scopes: ['workforce:read'],
    createdBy: 'test',
    now: nowIso(),
  });
  await setup.close();

  const one = await startServer();
  const two = await startServer();

  const statuses = [];
  let first429At = null;
  let sawFromBoth = false;
  for (let i = 0; i < 130; i += 1) {
    const target = i % 2 === 0 ? one.base : two.base;
    const res = await fetch(`${target}/api/sync/org`, {
      headers: { authorization: `Bearer ${generated.key}` },
    });
    statuses.push(res.status);
    await res.text();
    if (res.status === 429 && first429At === null) {
      first429At = i + 1;
      // The limit must be enforced by the other instance too.
      const other = i % 2 === 0 ? two.base : one.base;
      const otherRes = await fetch(`${other}/api/sync/org`, {
        headers: { authorization: `Bearer ${generated.key}` },
      });
      await otherRes.text();
      sawFromBoth = otherRes.status === 429;
      break;
    }
    if (res.status === 200) assert.ok(i < 120, `request ${i + 1} should have been limited: ${res.status}`);
  }
  assert.equal(first429At, 121, `expected the 121st read across both instances to be limited, got ${first429At}`);
  assert.equal(statuses.filter((s) => s === 200).length, 120);
  assert.equal(sawFromBoth, true, 'both instances must see the shared counter');
});

test('expired SQLite rate-limit rows are pruned', async () => {
  const db2 = path.join(tmpDir, 'prune.sqlite');
  const store = createSqliteWorkforceStore({ dbPath: db2 });
  await store.init();
  await store.ensureDefaultWorkspace();
  const old = '2020-01-01T00:00:00.000Z';
  const fresh = nowIso();
  await store.hitRateLimit({ key: 'old:key', windowMs: 60_000, max: 10, now: old });
  await store.hitRateLimit({ key: 'fresh:key', windowMs: 60_000, max: 10, now: fresh });
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM workforce_rate_limits').get().c, 2);
  const removed = store.pruneRateLimits({ now: fresh });
  assert.equal(removed, 1);
  const rows = store.db.prepare('SELECT key FROM workforce_rate_limits').all();
  assert.deepEqual(rows.map((r) => r.key), ['fresh:key']);
  await store.close();
});
