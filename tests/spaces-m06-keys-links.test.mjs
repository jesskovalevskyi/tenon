// Spaces M0.6 SP-M06-09: overview and settings link to the service-scoped
// API-keys pages in tenon (/w/:slug/settings/keys) and Workforce (/w/:slug/keys)
// for owner/admin roles only. Keys stay in the services; Spaces links to them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSpacesServiceToken } from '../lib/spaces-sso.mjs';
import { renderWorkspaceOverviewPage, renderSettingsPage } from '../spaces/ui.mjs';

const ctx = {
  user: { email: 'kit@example.com', name: 'Kit' },
  csrf: 'csrf-test-token',
  urls: { tenon: 'https://tenon.example.test', workforce: 'https://crew.example.test' },
};
const ownerWs = { id: 'ws_alpha', name: 'Alpha', slug: 'alpha', role: 'owner' };
const adminWs = { ...ownerWs, role: 'admin' };
const memberWs = { ...ownerWs, role: 'member' };

test('overview: owner sees both service-scoped keys links', () => {
  const html = renderWorkspaceOverviewPage({ ctx, workspace: ownerWs });
  assert.match(html, /id="api-keys-section"/);
  assert.match(html, /<h2 id="api-keys-heading">API keys<\/h2>/);
  assert.match(html, /id="tenon-keys-link" href="https:\/\/tenon\.example\.test\/w\/alpha\/settings\/keys"/);
  assert.match(html, /id="workforce-keys-link" href="https:\/\/crew\.example\.test\/w\/alpha\/keys"/);
});

test('settings: owner and admin see both keys links; member does not', () => {
  for (const ws of [ownerWs, adminWs]) {
    const html = renderSettingsPage({ ctx, workspace: ws });
    assert.match(html, /id="api-keys-section"/);
    assert.match(html, /id="tenon-keys-link" href="https:\/\/tenon\.example\.test\/w\/alpha\/settings\/keys"/);
    assert.match(html, /id="workforce-keys-link" href="https:\/\/crew\.example\.test\/w\/alpha\/keys"/);
  }
  const memberOverview = renderWorkspaceOverviewPage({ ctx, workspace: memberWs });
  assert.doesNotMatch(memberOverview, /id="api-keys-section"/);
  assert.doesNotMatch(memberOverview, /settings\/keys/);
  const memberSettings = renderSettingsPage({ ctx, workspace: memberWs });
  assert.doesNotMatch(memberSettings, /id="api-keys-section"/);
  assert.doesNotMatch(memberSettings, /settings\/keys/);
});

test('keys links fall back to the service defaults and encode the slug', () => {
  const ws = { ...ownerWs, slug: 'a b/c' };
  const html = renderWorkspaceOverviewPage({
    ctx: { user: ctx.user, csrf: ctx.csrf },
    workspace: ws,
  });
  assert.match(html, /href="https:\/\/tenon\.page\/w\/a%20b%2Fc\/settings\/keys"/);
  assert.match(html, /href="https:\/\/crew\.tenon\.page\/w\/a%20b%2Fc\/keys"/);
});

test('server routes: overview and settings HTML carry both keys hrefs for an owner', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaces-m06-keys-links-'));
  const SSO_KEY = 'test-spaces-keys-links-sso-0123456789abcdef0123456789';
  const SESSION_SECRET = 'test-spaces-keys-links-session-0123456789abcdef0123';
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.SPACES_DB = path.join(tmp, 'spaces.sqlite');
  process.env.SPACES_STORE = 'sqlite';
  process.env.SPACES_AUTH = 'tenon-sso';
  process.env.SPACES_SSO_KEY = SSO_KEY;
  process.env.SPACES_SESSION_SECRET = SESSION_SECRET;
  process.env.SPACES_PUBLIC_URL = 'http://127.0.0.1';
  process.env.SPACES_TENON_URL = 'https://tenon.example.test/';
  process.env.SPACES_WORKFORCE_URL = 'https://crew.example.test/';
  process.env.SPACES_WORKFORCE_SERVICE_KEY = 'x'.repeat(32);
  delete process.env.NODE_ENV;
  delete process.env.K_SERVICE;

  const { server, store } = await import('../spaces/server.mjs');
  if (!server.listening) await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    try { await store.close(); } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const user = await store.upsertUser({ googleSub: 'sub_keys', email: 'keys@example.com', name: 'Keys' });
  await store.createWorkspace({ id: 'ws_keys', name: 'Keys Links', slug: 'keys-links', ownerUserId: user.id });
  const token = signSpacesServiceToken({ sub: 'sub_keys', email: 'keys@example.com', name: 'Keys' }, SSO_KEY);
  const login = await fetch(`${base}/auth/sso`, {
    method: 'POST',
    headers: { origin: 'https://tenon.example.test', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }).toString(),
    redirect: 'manual',
  });
  const cookie = login.headers.getSetCookie().find((c) => c.startsWith('__Host-spaces_session=')).split(';')[0];

  for (const pathname of ['/w/keys-links', '/w/keys-links/settings']) {
    const res = await fetch(base + pathname, { headers: { cookie } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /id="api-keys-section"/);
    assert.match(html, /href="https:\/\/tenon\.example\.test\/w\/keys-links\/settings\/keys"/);
    assert.match(html, /href="https:\/\/crew\.example\.test\/w\/keys-links\/keys"/);
  }
});
