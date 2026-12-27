import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-canonical-host-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const port = server.address().port;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {
    // ignore
  }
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

test('www.tenon.page 301s to the apex preserving path and query', async () => {
  const r = await request('/auth/google/start?redirect_to=%2Fdecisions&x=1', 'www.tenon.page');
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, 'https://tenon.page/auth/google/start?redirect_to=%2Fdecisions&x=1');
  assert.equal(r.body, '');
});

test('Host matching is case-insensitive and ignores a port', async () => {
  const upper = await request('/goals?tab=open', 'WWW.TENON.PAGE');
  assert.equal(upper.status, 301);
  assert.equal(upper.headers.location, 'https://tenon.page/goals?tab=open');

  const withPort = await request('/', 'www.tenon.page:443');
  assert.equal(withPort.status, 301);
  assert.equal(withPort.headers.location, 'https://tenon.page/');
});

test('redirect applies to non-GET methods too', async () => {
  const r = await request('/api/tasks', 'www.tenon.page', 'POST');
  assert.equal(r.status, 301);
  assert.equal(r.headers.location, 'https://tenon.page/api/tasks');
});

test('other hosts are not redirected', async () => {
  for (const host of ['tenon.page', 'localhost', 'www.tenon.page.evil.test', 'api.tenon.page']) {
    const r = await request('/', host);
    assert.notEqual(r.status, 301, `unexpected redirect for ${host}`);
  }
  const apex = await request('/', 'tenon.page');
  assert.equal(apex.status, 200);
});
