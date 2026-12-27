import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startServer(env) {
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-surface-'));
  const childEnv = {
    ...process.env,
    TASKS_DB: path.join(tmp, 'tasks.sqlite'),
    PORT: String(port),
    HOST: '127.0.0.1',
    TENON_STORE: 'sqlite',
  };
  for (const key of ['K_SERVICE', 'NODE_ENV', 'TENON_AUTH', 'TENON_SURFACE', 'TENON_DEV_INSECURE',
    'TENON_GOOGLE_CLIENT_ID', 'TENON_GOOGLE_CLIENT_SECRET', 'TENON_SESSION_SECRET', 'TENON_PUBLIC_URL']) {
    delete childEnv[key];
  }
  for (const [key, value] of Object.entries(env || {})) {
    if (value === null || value === undefined) delete childEnv[key];
    else childEnv[key] = String(value);
  }
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${err || out}`);
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) break;
    } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error(`server did not start: ${err || out}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return {
    base,
    child,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test('TENON_SURFACE=api is bearer-only and starts without OIDC/session secrets', async () => {
  const srv = await startServer({
    TENON_AUTH: 'google',
    TENON_SURFACE: 'api',
  });
  try {
    assert.equal((await fetch(`${srv.base}/health`)).status, 200);
    const api = await fetch(`${srv.base}/api/queue`);
    assert.equal(api.status, 401);
    assert.equal(api.headers.get('www-authenticate'), 'Bearer');
    assert.doesNotMatch(await api.text(), /product-menu|>Products<\/summary>/);
    assert.equal((await fetch(`${srv.base}/agents.md`)).status, 200);
    assert.equal((await fetch(`${srv.base}/skill.md`)).status, 200);
    assert.equal((await fetch(`${srv.base}/terms`)).status, 200);
    assert.equal((await fetch(`${srv.base}/`)).status, 404);
    assert.equal((await fetch(`${srv.base}/login`)).status, 404);
    assert.equal((await fetch(`${srv.base}/w/acme/`)).status, 404);
  } finally {
    await srv.stop();
  }
});

test('TENON_SURFACE=ui serves UI routes and 404s /api/*', async () => {
  const srv = await startServer({
    TENON_AUTH: 'google',
    TENON_SURFACE: 'ui',
    TENON_GOOGLE_CLIENT_ID: 'test-client-id',
    TENON_GOOGLE_CLIENT_SECRET: 'test-client-secret',
    TENON_SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789abcdef',
    TENON_PUBLIC_URL: 'http://tenon.test',
  });
  try {
    assert.equal((await fetch(`${srv.base}/health`)).status, 200);
    const root = await fetch(`${srv.base}/`, { redirect: 'manual' });
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type'), /text\/html/);
    assert.match(await root.text(), /<h1>One queue for everything blocked on you\.<\/h1>/);
    assert.equal((await fetch(`${srv.base}/login`)).status, 200);
    assert.equal((await fetch(`${srv.base}/signup`)).status, 200);
    assert.equal((await fetch(`${srv.base}/agents.md`)).status, 200);
    assert.equal((await fetch(`${srv.base}/skill.md`)).status, 200);
    assert.equal((await fetch(`${srv.base}/terms`)).status, 200);
    assert.equal((await fetch(`${srv.base}/api/queue`)).status, 404);
    assert.equal((await fetch(`${srv.base}/api/goals`)).status, 404);
  } finally {
    await srv.stop();
  }
});
