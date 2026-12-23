// Local auth-off mode still renders renderNotFoundPage, which loads analytics.
// It must carry the same consent banner and Cookie settings link as other pages.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-analytics-notfound-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
delete process.env.TENON_ALLOWED_EMAILS;
process.env.TENON_AUTH = 'off';
process.env.TENON_DEV_INSECURE = '1';
process.env.TENON_GTM_ID = 'GTM-53TVQKXN';

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('local not-found page renders the consent banner and Cookie settings link', async () => {
  const res = await fetch(base + '/goals/missing');
  assert.equal(res.status, 404);
  const html = await res.text();
  assert.match(html, /<h1>Not found<\/h1>/);
  assert.match(html, /id="tenon-consent-banner"/);
  assert.match(html, /data-cookie-settings>Cookie settings<\/a>/);
  assert.match(html, /<script src="\/assets\/consent\.js"><\/script>/);
});
