// tasks.tenon.page serves the task queue. The public crew preview/import lives
// in Spaces, and the spec/landing CTA is https://tasks.tenon.page/w/public, so
// /w/public and /w/public/* on the tasks host 302 to Spaces with the same path
// and query, before auth or the workspace membership check.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-tasks-public-crew-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'https://tasks.tenon.page';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const port = server.address().port;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try { await store.close(); } catch { /* ignore */ }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function request(pathname, host, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: { host } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('GET /w/public on tasks.tenon.page 302s to Spaces', async () => {
  const r = await request('/w/public', 'tasks.tenon.page');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'https://spaces.tenon.page/w/public');
  assert.equal(r.body, '');
});

test('path and query are preserved for /w/public/*', async () => {
  const r = await request('/w/public/import?x=1&y=two%20words', 'tasks.tenon.page');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'https://spaces.tenon.page/w/public/import?x=1&y=two%20words');
});

test('HEAD returns 302 with no body', async () => {
  const r = await request('/w/public', 'tasks.tenon.page', 'HEAD');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'https://spaces.tenon.page/w/public');
  assert.equal(r.body, '');
});

test('host matching is case-insensitive and ignores a port', async () => {
  const upper = await request('/w/public', 'TASKS.TENON.PAGE');
  assert.equal(upper.status, 302);
  assert.equal(upper.headers.location, 'https://spaces.tenon.page/w/public');

  const withPort = await request('/w/public?flash=crew_imported', 'tasks.tenon.page:443');
  assert.equal(withPort.status, 302);
  assert.equal(withPort.headers.location, 'https://spaces.tenon.page/w/public?flash=crew_imported');
});

test('redirect happens before auth: signed-out visitors are sent to Spaces', async () => {
  const r = await request('/w/public', 'tasks.tenon.page');
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, 'https://spaces.tenon.page/w/public');
  assert.equal(r.headers['set-cookie'], undefined);
});

test('other hosts keep their normal routing', async () => {
  for (const host of ['tenon.page', 'localhost', 'tasks.tenon.page.evil.test']) {
    const r = await request('/w/public', host);
    assert.notEqual(r.status, 302, `unexpected redirect for ${host}`);
    assert.doesNotMatch(String(r.headers.location || ''), /^https:\/\/spaces\.tenon\.page\//);
  }
});

test('non-public paths on tasks.tenon.page are not redirected', async () => {
  const r = await request('/w/publicity', 'tasks.tenon.page');
  assert.notEqual(r.status, 302);
});

test('non-GET methods are refused', async () => {
  const r = await request('/w/public/import', 'tasks.tenon.page', 'POST');
  assert.equal(r.status, 405);
});
