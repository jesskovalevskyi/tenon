// Landing -> tasks handoff: the 301/302 redirect responses carry no analytics
// markup, and the landing page itself renders exactly one GTM container (no
// second gtag.js loader), so the handoff cannot double-count page views.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createLandingServer } from '../landing/server.mjs';

const GTM_ID = 'GTM-53TVQKXN';
const started = createLandingServer({
  PORT: '0',
  HOST: '127.0.0.1',
  SITE_URL: 'https://tenon.page',
  TASKS_URL: 'https://tasks.tenon.page',
  CREW_URL: 'https://crew.tenon.page',
  CONTEXT_URL: 'https://context4.tenon.page',
  SIGNUP_URL: 'https://tasks.tenon.page/signup',
  SIGNIN_URL: 'https://tasks.tenon.page/login',
  TENON_GTM_ID: GTM_ID,
  TENON_GA_ID: '',
});
const { server } = started;
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
});

test('landing page renders one shared GTM container and no gtag.js loader', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .filter((body) => body.includes('gtm.start'));
  assert.equal(scripts.length, 1, 'exactly one GTM inline script');
  assert.ok(scripts[0].includes(`'${GTM_ID}'`));
  assert.doesNotMatch(html, /gtag\/js/);
});

test('landing redirect to tasks has no body and no analytics markup', async () => {
  for (const path of ['/signup', '/login', '/auth/google/start']) {
    const res = await fetch(base + path, { redirect: 'manual' });
    assert.ok(res.status === 301 || res.status === 302, `${path}: redirect status`);
    const text = await res.text();
    assert.equal(text, '', `${path}: empty redirect body`);
    assert.doesNotMatch(text, /googletagmanager|tenon-consent-banner|GTM-53TVQKXN/);
  }
});
