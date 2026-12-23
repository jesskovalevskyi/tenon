// Shared harness for analytics tests. Each test file runs in its own process, so
// setting env before importing server.mjs gives that file its own configuration.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createFakeOidc, stateFromAuthUrl } from './fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../../lib/auth.mjs';

export async function startAnalyticsHarness(prefix, env = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `tenon-${prefix}-`));
  const fake = createFakeOidc();

  process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.TENON_AUTH = 'google';
  process.env.TENON_STORE = 'sqlite';
  process.env.TENON_GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.TENON_GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.TENON_SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789abcdef';
  process.env.TENON_PUBLIC_URL = 'http://tenon.test';
  delete process.env.TENON_ALLOWED_EMAILS;
  delete process.env.TENON_GTM_ID;
  delete process.env.TENON_GA_ID;
  Object.assign(process.env, env);

  const { setOidcProviderFactory } = await import('../../lib/oidc.mjs');
  setOidcProviderFactory(async () => fake.provider);

  const { server, store } = await import('../../server.mjs');
  if (!server.listening) await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  async function req(method, pathname, { cookie, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.cookie = cookie;
    const res = await fetch(base + pathname, { method, headers: h, redirect: 'manual' });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      text,
      location: res.headers.get('location'),
      setCookies: res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean),
    };
  }

  async function login(email, claims) {
    const start = await req('GET', '/auth/google/start?redirect_to=%2F');
    const state = stateFromAuthUrl(start.location);
    const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
    fake.setClaimsForState(state, { email, email_verified: true, ...claims });
    const res = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
      cookie: rawOidc.split(';')[0],
    });
    const rawSession = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    return { res, cookie: rawSession ? rawSession.split(';')[0] : null };
  }

  async function close() {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { req, login, close, store };
}

export function directive(csp, name) {
  return csp.split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name} `)) || '';
}
