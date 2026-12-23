// Regression (tenon-p1-01): TENON_AUTH=off SQLite mode must start from a checkout with
// no node_modules (the NAS dogfood docker-compose shape). openid-client and the Firestore
// SDK must only load in their own modes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('TENON_AUTH=off SQLite server starts without node_modules', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-nodeps-'));
  try {
    fs.copyFileSync(path.join(ROOT, 'server.mjs'), path.join(dir, 'server.mjs'));
    fs.cpSync(path.join(ROOT, 'lib'), path.join(dir, 'lib'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'docs'), path.join(dir, 'docs'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'assets'), path.join(dir, 'assets'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'skills'), path.join(dir, 'skills'), { recursive: true });
    assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false);

    const probe = net.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME || dir,
        TASKS_DB: path.join(dir, 'tasks.sqlite'),
        PORT: String(port),
        HOST: '127.0.0.1',
        TENON_AUTH: 'off',
        TENON_STORE: 'sqlite',
        TENON_DEV_INSECURE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    try {
      const deadline = Date.now() + 10_000;
      for (;;) {
        if (child.exitCode !== null) {
          throw new Error(`server exited early (${child.exitCode}): ${err || out}`);
        }
        let res = null;
        try {
          res = await fetch(`http://127.0.0.1:${port}/health`);
        } catch {
          // not listening yet
        }
        if (res && res.ok) {
          const body = await res.json();
          assert.equal(body.ok, true);
          break;
        }
        if (Date.now() > deadline) throw new Error(`server did not start: ${err || out}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.doesNotMatch(err, /ERR_MODULE_NOT_FOUND|Cannot find package/);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
