// SEC-05 regression: tenon.page /auth/spaces renders a POST form handoff to
// spaces.tenon.page /auth/sso instead of a GET redirect with the token in the URL.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SESSION_COOKIE, hashSessionId, buildSessionCookieValue } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-spaces-handoff-'));

process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_AUTH = 'google';
process.env.TENON_STORE = 'sqlite';
process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
process.env.TENON_PUBLIC_URL = 'http://tenon.test';
process.env.SPACES_SSO_KEY = 'test-spaces-sso-key-0123456789abcdef0123456789abcdef';
process.env.SPACES_PUBLIC_URL = 'https://spaces.tenon.page';
delete process.env.NODE_ENV;

const { server, store } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('SEC-05: /auth/spaces posts the sp1 token to /auth/sso with CSP form-action', async () => {
  const now = new Date().toISOString();
  const user = await store.upsertUser({
    googleSub: 'sub_spaces_handoff',
    email: 'spaces-handoff@example.com',
    name: 'Spaces Handoff',
    now,
  });
  const sessionId = 'spaces-handoff-session';
  await store.createSession({
    idHash: hashSessionId(sessionId),
    userId: user.id,
    csrfToken: 'spaces-handoff-csrf',
    createdAt: now,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const cookie = `${SESSION_COOKIE}=${buildSessionCookieValue(sessionId, process.env.TENON_SESSION_SECRET)}`;

  const res = await fetch(`${base}/auth/spaces?redirect_to=%2Fw%2Fdemo`, {
    headers: { cookie },
    redirect: 'manual',
  });
  const html = await res.text();
  assert.equal(res.status, 200, html);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  // Cross-origin form POSTs with Referrer-Policy: no-referrer send Origin: null,
  // which Spaces /auth/sso rejects (403 cross_origin). Keep the origin-only
  // cross-origin policy so the browser sends Origin: https://tenon.page.
  const referrerPolicy = res.headers.get('referrer-policy');
  assert.equal(referrerPolicy, 'strict-origin-when-cross-origin');
  assert.notEqual(referrerPolicy, 'no-referrer');
  assert.notEqual(referrerPolicy, 'same-origin');
  assert.match(html, /<form[^>]+method="post"[^>]+action="https:\/\/spaces\.tenon\.page\/auth\/sso"/);
  assert.match(html, /name="token" value="sp1\./);
  assert.match(html, /name="redirect_to" value="\/w\/demo"/);
  assert.doesNotMatch(html, /spaces\.tenon\.page\/auth\/sso\?token=/);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /form-action https:\/\/spaces\.tenon\.page/);
  assert.match(csp, /frame-ancestors 'none'/);
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0];
  assert.ok(script, 'auto-submit script present');
  const hash = crypto.createHash('sha256').update(script[1], 'utf8').digest('base64');
  assert.ok(csp.includes(`'sha256-${hash}'`), 'CSP allows the auto-submit script by hash');

  // PC-LIVE-03: a reauth marker from Spaces is carried through the handoff.
  const reauthRes = await fetch(`${base}/auth/spaces?redirect_to=%2Fw%2Fdemo&reauth=1`, {
    headers: { cookie },
    redirect: 'manual',
  });
  const reauthHtml = await reauthRes.text();
  assert.equal(reauthRes.status, 200, reauthHtml);
  assert.match(reauthHtml, /name="reauth" value="1"/);
  assert.doesNotMatch(html, /name="reauth"/);
});
