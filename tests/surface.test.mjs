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
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      TASKS_DB: path.join(tmp, 'tasks.sqlite'),
      PORT: String(port),
      HOST: '127.0.0.1',
      TENON_AUTH: 'off',
      TENON_STORE: 'sqlite',
      ...env,
    },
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

test('TENON_SURFACE=api serves only /api/* and /health', async () => {
  const srv = await startServer({ TENON_SURFACE: 'api' });
  try {
    assert.equal((await fetch(`${srv.base}/health`)).status, 200);
    assert.equal((await fetch(`${srv.base}/api/queue`)).status, 200);
    assert.equal((await fetch(`${srv.base}/agents.md`)).status, 200);
    assert.equal((await fetch(`${srv.base}/`)).status, 404);
    assert.equal((await fetch(`${srv.base}/login`)).status, 404);
    assert.equal((await fetch(`${srv.base}/w/acme/`)).status, 404);
  } finally {
    await srv.stop();
  }
});

test('TENON_SURFACE=ui serves UI routes and 404s /api/*', async () => {
  const srv = await startServer({ TENON_SURFACE: 'ui' });
  try {
    assert.equal((await fetch(`${srv.base}/health`)).status, 200);
    assert.equal((await fetch(`${srv.base}/`)).status, 200);
    assert.equal((await fetch(`${srv.base}/agents.md`)).status, 200);
    assert.equal((await fetch(`${srv.base}/api/queue`)).status, 404);
    assert.equal((await fetch(`${srv.base}/api/goals`)).status, 404);
  } finally {
    await srv.stop();
  }
});
