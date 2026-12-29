// Integration: failed form POSTs on the tasks server emit one structured line.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-request-log-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'off';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_DEV_INSECURE = '1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function captureConsole() {
  const lines = [];
  const origLog = console.log;
  const origError = console.error;
  const capture = (args) => {
    if (args.length === 1 && typeof args[0] === 'string' && args[0].startsWith('{')) {
      try {
        const obj = JSON.parse(args[0]);
        if (obj && obj.event === 'request_failed') {
          lines.push(obj);
          return;
        }
      } catch {
        // fall through and keep the original output
      }
    }
    // Non-structured server logs are irrelevant to this test.
  };
  console.log = (...args) => capture(args);
  console.error = (...args) => capture(args);
  return {
    lines,
    restore() {
      console.log = origLog;
      console.error = origError;
    },
  };
}

async function waitFor(predicate, timeoutMs = 500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('4xx form POST emits one WARNING line with required fields and no PII', async () => {
  const cap = captureConsole();
  try {
    const body = new URLSearchParams({
      title: 'alice@example.com',
      outcome: '',
    }).toString();
    const res = await fetch(`${base}/goals/new?email=alice%40example.com&token=secret`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'request-log-test/1.0',
      },
      body,
      redirect: 'manual',
    });
    const text = await res.text();
    assert.equal(res.status, 400, text);

    await waitFor(() => cap.lines.length >= 1);
    assert.equal(cap.lines.length, 1);
    const line = cap.lines[0];
    assert.equal(line.severity, 'WARNING');
    assert.equal(line.event, 'request_failed');
    assert.equal(line.method, 'POST');
    assert.equal(line.path, '/goals/new');
    assert.equal(line.status, 400);
    assert.equal(line.error_code, 'form_invalid');
    assert.match(line.request_id, /^req_[a-z0-9]+$/);
    assert.equal(line.workspace, 'default');
    assert.equal(typeof line.duration_ms, 'number');

    const raw = JSON.stringify(line);
    assert.ok(!raw.includes('alice'), 'no email');
    assert.ok(!raw.includes('example.com'), 'no email domain');
    assert.ok(!raw.includes('secret'), 'no query string token');
    assert.ok(!raw.includes('request-log-test'), 'no user-agent');
    assert.ok(!raw.includes('?'), 'no query string');
  } finally {
    cap.restore();
  }
});

test('2xx request emits no line', async () => {
  const cap = captureConsole();
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    await res.text();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(cap.lines.length, 0);
  } finally {
    cap.restore();
  }
});
