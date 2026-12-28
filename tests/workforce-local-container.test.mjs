// Local container guard: WORKFORCE_LOCAL_CONTAINER=1 lets the image keep
// NODE_ENV=production for auth-off local use, but never overrides Cloud Run
// (K_SERVICE) or an explicit WORKFORCE_SURFACE.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function baseEnv(tmpDir, overrides = {}) {
  const env = { ...process.env };
  for (const key of ['K_SERVICE', 'NODE_ENV', 'WORKFORCE_SURFACE', 'WORKFORCE_LOCAL_CONTAINER',
    'WORKFORCE_AUTH', 'WORKFORCE_DEV_INSECURE', 'WORKFORCE_STORE', 'WORKFORCE_DB',
    'WORKFORCE_GOOGLE_CLIENT_ID', 'WORKFORCE_GOOGLE_CLIENT_SECRET', 'WORKFORCE_SESSION_SECRET',
    'WORKFORCE_PUBLIC_URL', 'PORT', 'HOST']) {
    delete env[key];
  }
  Object.assign(env, {
    WORKFORCE_DB: path.join(tmpDir, 'workforce.sqlite'),
    WORKFORCE_STORE: 'sqlite',
    WORKFORCE_AUTH: 'off',
    WORKFORCE_DEV_INSECURE: '1',
    PORT: '0',
    HOST: '127.0.0.1',
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null || value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function runServer(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-local-guard-'));
  try {
    const res = spawnSync(process.execPath, ['workforce/server.mjs'], {
      cwd: ROOT,
      env: baseEnv(tmp, overrides),
      encoding: 'utf8',
      timeout: 5000,
    });
    return { ...res, stderr: res.stderr || '', stdout: res.stdout || '' };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test('local container opt-in allows auth-off with NODE_ENV=production and /health is 200', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workforce-local-ok-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['workforce/server.mjs'], {
    cwd: ROOT,
    env: baseEnv(tmp, {
      NODE_ENV: 'production',
      WORKFORCE_LOCAL_CONTAINER: '1',
      PORT: String(port),
      HOST: '127.0.0.1',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  try {
    const deadline = Date.now() + 10_000;
    let res;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited early: ${err || out}`);
      try {
        res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) break;
      } catch { /* not up */ }
      if (Date.now() > deadline) throw new Error(`server did not start: ${err || out}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.service, 'tenon-workforce');
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('without the opt-in, auth-off refuses NODE_ENV=production as a hosted indicator', () => {
  const res = runServer({ NODE_ENV: 'production' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /hosted indicators are present/i, res.stderr);
  assert.match(res.stderr, /NODE_ENV=production/, res.stderr);
});

test('opt-in still refuses auth-off on Cloud Run (K_SERVICE)', () => {
  const res = runServer({
    NODE_ENV: 'production',
    WORKFORCE_LOCAL_CONTAINER: '1',
    K_SERVICE: 'tenon-workforce',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /hosted indicators are present/i, res.stderr);
  assert.match(res.stderr, /K_SERVICE/, res.stderr);
});

test('opt-in still refuses auth-off with an explicit WORKFORCE_SURFACE', () => {
  const res = runServer({
    NODE_ENV: 'production',
    WORKFORCE_LOCAL_CONTAINER: '1',
    WORKFORCE_SURFACE: 'api',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /hosted indicators are present/i, res.stderr);
  assert.match(res.stderr, /WORKFORCE_SURFACE/, res.stderr);
});

test('opt-in does not waive WORKFORCE_DEV_INSECURE=1', () => {
  const res = runServer({
    NODE_ENV: 'production',
    WORKFORCE_LOCAL_CONTAINER: '1',
    WORKFORCE_DEV_INSECURE: null,
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /WORKFORCE_DEV_INSECURE=1/, res.stderr);
});

test('compose publishes host port 18880 to container port 18800 and docs match', () => {
  const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
  const workforce = compose.slice(compose.indexOf('  workforce:'));
  assert.match(workforce, /^\s+PORT:\s*"18800"/m);
  assert.match(workforce, /^\s+-\s*"127\.0\.0\.1:18880:18800"/m);
  assert.match(workforce, /http:\/\/127\.0\.0\.1:18800\/health/);
  assert.doesNotMatch(workforce, /127\.0\.0\.1:18800:18800/);

  for (const doc of ['README.md', 'docs/workforce.md']) {
    const text = fs.readFileSync(path.join(ROOT, doc), 'utf8');
    assert.match(text, /http:\/\/127\.0\.0\.1:18880\//, doc);
    assert.match(text, /127\.0\.0\.1:18880/, doc);
    assert.doesNotMatch(text, /127\.0\.0\.1:18800/, doc);
  }
});
