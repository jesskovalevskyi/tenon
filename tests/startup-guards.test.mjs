// Startup guards (T3 fail-closed auth, T1 bearer-only API surface).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function baseEnv(tmpDir, overrides = {}) {
  const env = {
    ...process.env,
    TASKS_DB: path.join(tmpDir, 'tasks.sqlite'),
    TENON_STORE: 'sqlite',
    PORT: '0',
    HOST: '127.0.0.1',
  };
  for (const key of ['K_SERVICE', 'NODE_ENV', 'TENON_AUTH', 'TENON_SURFACE', 'TENON_DEV_INSECURE',
    'TENON_GOOGLE_CLIENT_ID', 'TENON_GOOGLE_CLIENT_SECRET', 'TENON_SESSION_SECRET', 'TENON_PUBLIC_URL',
    'TENON_FIRESTORE_PROJECT']) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null || value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function importServer(overrides = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-guard-'));
  try {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server.mjs')"], {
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

test('Dockerfile copies every directory server.mjs reads at startup', () => {
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
  const dirs = new Set();
  for (const m of serverSrc.matchAll(/fs\.readFileSync\(\s*new URL\('\.\/([^/']+)\/[^']*',\s*import\.meta\.url\)/g)) {
    dirs.add(m[1]);
  }
  assert.ok(dirs.size >= 2, `expected startup asset dirs, got ${[...dirs].join(', ')}`);
  assert.ok(dirs.has('docs') && dirs.has('skills'), `expected docs and skills, got ${[...dirs].join(', ')}`);

  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const dockerignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  const ignored = dockerignore.split('\n').map((line) => line.trim());
  for (const dir of dirs) {
    assert.match(dockerfile, new RegExp(`^COPY\\s+${dir}\\s+\\./${dir}\\s*$`, 'm'), `Dockerfile must copy ${dir}`);
    assert.ok(!ignored.includes(dir) && !ignored.includes(`${dir}/`), `.dockerignore must not exclude ${dir}`);
  }
});

test('startup guard: auth-off refuses hosted indicators even with TENON_DEV_INSECURE=1', () => {
  for (const [label, overrides, pattern] of [
    ['K_SERVICE', { TENON_AUTH: 'off', TENON_DEV_INSECURE: '1', K_SERVICE: 'tenon-api' }, /K_SERVICE/],
    ['TENON_SURFACE', { TENON_AUTH: 'off', TENON_DEV_INSECURE: '1', TENON_SURFACE: 'api' }, /TENON_SURFACE/],
    ['NODE_ENV=production', { TENON_AUTH: 'off', TENON_DEV_INSECURE: '1', NODE_ENV: 'production' }, /NODE_ENV=production/],
  ]) {
    const res = importServer(overrides);
    assert.notEqual(res.status, 0, `${label} should refuse auth-off`);
    assert.match(res.stderr, /hosted indicators are present/i, `${label}: ${res.stderr}`);
    assert.match(res.stderr, pattern, `${label}: ${res.stderr}`);
  }
});

test('startup guard: auth-off requires explicit TENON_DEV_INSECURE=1', () => {
  const res = importServer({ TENON_AUTH: 'off' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /TENON_DEV_INSECURE=1/);
});

test('startup guard: firestore auth-off requires a loopback bind', () => {
  const res = importServer({
    TENON_AUTH: 'off',
    TENON_DEV_INSECURE: '1',
    TENON_STORE: 'firestore',
    TENON_FIRESTORE_PROJECT: 'tenon-test',
    HOST: '0.0.0.0',
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /loopback HOST/i);
});

test('startup guard: UI surface still requires OIDC/session secrets', () => {
  const res = importServer({ TENON_AUTH: 'google', TENON_SURFACE: 'ui' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /TENON_AUTH=google requires/);
  assert.match(res.stderr, /TENON_GOOGLE_CLIENT_ID/);
  assert.match(res.stderr, /TENON_SESSION_SECRET/);
});

test('auth-off with TENON_DEV_INSECURE=1 binds loopback by default', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-loopback-'));
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: baseEnv(tmp, {
      TENON_AUTH: 'off',
      TENON_DEV_INSECURE: '1',
      PORT: String(port),
      HOST: null,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited early: ${err || out}`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) break;
      } catch { /* not up */ }
      if (Date.now() > deadline) throw new Error(`server did not start: ${err || out}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(out, new RegExp(`listening on http://127\\.0\\.0\\.1:${port}`));
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
