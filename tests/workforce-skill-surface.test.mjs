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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-skill-surface-'));
  const childEnv = {
    ...process.env,
    WORKFORCE_DB: path.join(tmp, 'workforce.sqlite'),
    PORT: String(port),
    HOST: '127.0.0.1',
    WORKFORCE_AUTH: 'google',
    WORKFORCE_STORE: 'sqlite',
  };
  for (const key of ['K_SERVICE', 'NODE_ENV', 'WORKFORCE_DEV_INSECURE', 'WORKFORCE_SURFACE',
    'WORKFORCE_GOOGLE_CLIENT_ID', 'WORKFORCE_GOOGLE_CLIENT_SECRET', 'WORKFORCE_SESSION_SECRET',
    'WORKFORCE_PUBLIC_URL', 'WORKFORCE_SERVICE_TOKEN_KEY']) {
    delete childEnv[key];
  }
  for (const [key, value] of Object.entries(env || {})) {
    if (value === null || value === undefined) delete childEnv[key];
    else childEnv[key] = String(value);
  }
  const child = spawn(process.execPath, ['workforce/server.mjs'], {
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
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

test('WORKFORCE_SURFACE=api still serves public /skill.md', async () => {
  const srv = await startServer({ WORKFORCE_SURFACE: 'api' });
  try {
    const res = await fetch(`${srv.base}/skill.md`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.match(await res.text(), /name: crew/);
    assert.equal((await fetch(`${srv.base}/login`)).status, 404);
  } finally {
    await srv.stop();
  }
});

test('WORKFORCE_SURFACE=ui serves public /skill.md', async () => {
  const srv = await startServer({
    WORKFORCE_SURFACE: 'ui',
    WORKFORCE_GOOGLE_CLIENT_ID: 'test-client-id',
    WORKFORCE_GOOGLE_CLIENT_SECRET: 'test-client-secret',
    WORKFORCE_SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789abcdef',
    WORKFORCE_PUBLIC_URL: 'http://crew.test',
  });
  try {
    const res = await fetch(`${srv.base}/skill.md`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.match(await res.text(), /name: crew/);
    const login = await fetch(`${srv.base}/login`);
    assert.equal(login.status, 200);
    assert.match(await login.text(), /href="\/skill\.md"/);
  } finally {
    await srv.stop();
  }
});
