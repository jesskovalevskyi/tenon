// Landing page, /signup, /login and the first-run Goals checklist.
// Hosted SQLite mode with an injected fake OIDC provider.
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFakeOidc, stateFromAuthUrl } from './helpers/fake-oidc.mjs';
import { SESSION_COOKIE, OIDC_COOKIE } from '../lib/auth.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-landing-signup-'));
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

const { setOidcProviderFactory } = await import('../lib/oidc.mjs');
setOidcProviderFactory(async () => fake.provider);

const { server, store, db, resetLoginLimiter } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');

// Each test starts from a clean login rate-limit bucket so accumulated hits from
// earlier tests cannot leak into later ones (the production limit stays 20/60s).
beforeEach(() => resetLoginLimiter());
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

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

function cookiePairFrom(res) {
  const raw = res.setCookies.find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return raw ? raw.split(';')[0] : null;
}

function assertProductSwitcher(html, label) {
  const menu = /<details class="product-menu">\s*<summary class="product-toggle">Products<\/summary>[\s\S]*?<\/details>/.exec(html);
  assert.ok(menu, `${label}: product switcher`);
  const labels = [...menu[0].matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1].trim());
  assert.deepEqual(labels, ['Tasks', 'Flows', 'Crew', 'Spaces', 'Context']);
  assert.match(menu[0], /<a href="https:\/\/tasks\.tenon\.page" aria-current="page">Tasks<\/a>/);
  assert.match(menu[0], /<a href="https:\/\/flows\.tenon\.page">Flows<\/a>/);
  assert.match(menu[0], /<a href="https:\/\/crew\.tenon\.page">Crew<\/a>/);
  assert.match(menu[0], /<a href="https:\/\/spaces\.tenon\.page">Spaces<\/a>/);
  assert.match(menu[0], /<a href="https:\/\/context4\.tenon\.page">Context<\/a>/);
}

function assertProductSwitcherCss(html) {
  assert.match(html, /\.site-header a:focus-visible, \.site-header summary:focus-visible, \.site-header button:focus-visible \{ outline: 2px solid #F5A524/);
  assert.match(html, /\.product-toggle \{[^}]*min-height: 44px/);
  assert.match(html, /\.product-panel a \{[^}]*min-height: 44px/);
  assert.match(html, /\.product-panel \{[^}]*max-width: calc\(100vw - 24px\)/);
}

async function login(email, claims, { redirectTo = '/' } = {}) {
  const start = await req('GET', `/auth/google/start?redirect_to=${encodeURIComponent(redirectTo)}`);
  assert.equal(start.status, 302, start.text);
  const state = stateFromAuthUrl(start.location);
  const rawOidc = start.setCookies.find((c) => c.startsWith(`${OIDC_COOKIE}=`));
  assert.ok(rawOidc, 'start must set the OIDC binding cookie');
  fake.setClaimsForState(state, { email, email_verified: true, ...claims });
  const res = await req('GET', `/auth/google/callback?code=test-code&state=${encodeURIComponent(state)}`, {
    cookie: rawOidc.split(';')[0],
  });
  return { res };
}

test('landing page: visible h1, hero CTA, loop graphic, sections, dark band, footer', async () => {
  const res = await req('GET', '/');
  assert.equal(res.status, 200);
  const html = res.text;

  assert.match(html, /<h1>One queue for everything blocked on you\.<\/h1>/);
  assert.doesNotMatch(html, /<h1 class="sr-only">/);
  assert.match(html, /Your AI agents keep their work in Tenon\. When one needs a decision, it files a single action item with the question, options, and a deadline — and you answer from one queue\./);
  assert.match(html, /<a class="btn" href="\/signup">Sign in with Google<\/a>/);
  assert.match(html, /<a class="quiet" href="\/agents\.md">Read the agent docs<\/a>/);
  assert.match(html, /Free\. Creates your workspace and an API key for your agent\./);

  // Header: Agent docs / Agent skill / Sign in (no Home tab).
  assert.match(html, /<a href="\/agents\.md">Agent docs<\/a>/);
  assert.match(html, /<a href="\/skill\.md">Agent skill<\/a>/);
  assert.match(html, /<a class="signin" href="\/login">Sign in<\/a>/);
  assert.doesNotMatch(html, /aria-current="page">Home<\/a>/);
  assertProductSwitcher(html, 'landing');
  assertProductSwitcherCss(html);

  // Loop graphic is a real image with alt text and is served.
  assert.match(html, /<img src="\/tenon-loop\.svg" alt="Three steps: agents work in Tenon; one action item needs you; you answer once and the task resumes\."/);
  const svg = await req('GET', '/tenon-loop.svg');
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(svg.text, /role="img"/);
  assert.match(svg.text, /<title id="t1">How Tenon works<\/title>/);
  assert.match(svg.text, /<desc id="t2">/);

  // Sections and exact headings/copy.
  assert.match(html, /<h2>How it works<\/h2>/);
  assert.match(html, /Agents do the work\. Tenon keeps the list\. You get the part that actually needs a person\./);
  assert.match(html, /Agents keep the plan/);
  assert.match(html, /One block, one item/);
  assert.match(html, /You answer once/);
  assert.match(html, /<h2>What lands in your queue<\/h2>/);
  assert.match(html, /Three kinds of item\. Nothing else\./);
  assert.match(html, /Decision/);
  assert.match(html, /Action/);
  assert.match(html, /Info/);
  assert.match(html, /<h2>For your agent<\/h2>/);
  assert.match(html, /<p class="micro claim">Works with any agent, including Muse, OpenClaw, OpenHands, Antigravity, and Claude Code\. Give your agent the skill\.<\/p>/);
  assert.match(html, /The skill walks you through sign-in, a key, and the first run\. Any agent works, including Muse, OpenClaw, OpenHands, Antigravity, Claude Code, Codex, and Cursor\. No SDK, no plugin\./);
  assert.match(html, /<a class="cmd" href="\/skill\.md"><span>GET<\/span> http:\/\/tenon\.test\/skill\.md<\/a>/);
  assert.match(html, /<p class="agent-ref"><a href="\/agents\.md">Full field reference<\/a><\/p>/);
  assert.match(html, /<h2>Stop chasing your agents in chat\.<\/h2>/);
  assert.match(html, /Sign in, create a key, hand it to your agent\./);
  assert.match(html, /<footer>[\s\S]*GitHub[\s\S]*Privacy[\s\S]*Terms[\s\S]*<\/footer>/);

  // Design tokens: ink focus ring, 44px targets, amber primary.
  assert.match(html, /outline: 2px solid var\(--ink\)/);
  assert.match(html, /min-height: 44px/);
  assert.match(html, /min-height: 48px/);
  assert.match(html, /--amber: #F5A524/);
  assert.match(html, /--muted: #4B5563/);
});

test('/signup renders the card with exact copy and Google start link', async () => {
  const res = await req('GET', '/signup');
  assert.equal(res.status, 200);
  const html = res.text;

  assert.match(html, /<title>Create your workspace — Tenon<\/title>/);
  assert.match(html, /<meta name="description" content="Sign in with Google to create a free Tenon workspace for you and your agents\.">/);
  assert.match(html, /<h1>Create your workspace\.<\/h1>/);
  assert.match(html, /Sign in with Google\. We'll set up a workspace for you and show you how to connect your agent\./);
  assert.match(html, /<strong>A workspace of your own\.<\/strong> Free, no card\./);
  assert.match(html, /<strong>A key for your agent\.<\/strong> Create it in one click, then hand it over\./);
  assert.match(html, /<strong>One queue<\/strong> for decisions, actions, and questions\./);
  assert.match(html, /<a class="btn" data-google-start href="\/auth\/google\/start\?redirect_to=%2F&amp;entry=signup">Continue with Google<\/a>/);
  assert.match(html, /We use your Google name and email to name the workspace and sign you in\. By continuing you agree to the <a href="\/terms">Terms<\/a> and <a href="\/privacy">Privacy Policy<\/a>\./);
  assert.match(html, /<p class="alt">Already have an account\? <a href="\/login">Sign in<\/a><\/p>/);
  assert.match(html, /<footer>[\s\S]*<a href="\/privacy">Privacy<\/a>[\s\S]*<a href="\/terms">Terms<\/a>[\s\S]*<\/footer>/);
  assert.match(html, /Invited to a workspace\? Sign in with the Google account that was invited and you'll join it instead\./);
  assert.match(html, /<header class="site-header">[\s\S]*<a href="\/login">Sign in<\/a>/);
  assertProductSwitcher(html, '/signup');

  // UI script is served for pressed-state + copy-link.
  const js = await req('GET', '/assets/tenon-ui.js');
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /application\/javascript/);
  assert.match(js.text, /Opening Google…/);
  assert.match(js.text, /Copied/);
});

test('/signup shows the inline Google error and redirects signed-in visitors', async () => {
  const err = await req('GET', '/signup?error=google');
  assert.equal(err.status, 200);
  assert.match(err.text, /<p class="signin-error" role="alert">Google sign-in didn't complete\. Try again\.<\/p>/);

  const { res } = await login('signup.user@example.com', { sub: 'sub_signup', name: 'Signup User' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);

  const again = await req('GET', '/signup', { cookie });
  assert.equal(again.status, 303);
  assert.equal(again.location, '/w/signup-user/');
});

test('every page footer links Tenon Crew and the enterprise contact', async () => {
  const crew = /<a href="https:\/\/tenoncrew\.com">Built by Tenon Crew<\/a>/;
  const enterprise = /<a href="mailto:viacheslav@kovalevskyi\.com">Enterprise: viacheslav@kovalevskyi\.com<\/a>/;

  for (const pathname of ['/', '/signup', '/login', '/privacy', '/terms', '/agents.md']) {
    const page = await req('GET', pathname, {
      headers: pathname === '/agents.md' ? { accept: 'text/html' } : {},
    });
    assert.equal(page.status, 200, `${pathname}: status`);
    assert.match(page.text, crew, `${pathname}: Tenon Crew link`);
    assert.match(page.text, enterprise, `${pathname}: enterprise contact`);
    if (['/', '/signup', '/login'].includes(pathname)) {
      assertProductSwitcher(page.text, pathname);
    }
  }

  const { res } = await login('footer.links@example.com', { sub: 'sub_footer', name: 'Footer Links' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);
  const user = await store.getUserByEmail('footer.links@example.com');
  const memberships = await store.listUserWorkspaces(user.id);
  const ws = store.forWorkspace(memberships[0].workspace.id);
  await ws.createGoal({
    id: 'goal_footer_test',
    title: 'Footer goal',
    outcome: 'A goal page with the shared footer',
    status_note: null,
    next_steps: null,
    state: 'scheduled',
    owner_agent: 'agent',
    target_date: null,
    actor: 'seed',
    now: new Date().toISOString(),
  });

  const hostedPaths = [
    ['/w/footer-links/', 200],
    ['/w/footer-links/decisions', 200],
    ['/w/footer-links/work-log', 200],
    ['/w/footer-links/next-work', 200],
    ['/w/footer-links/goals/goal_footer_test', 200],
    ['/w/footer-links/settings', 200],
    ['/w/footer-links/settings/keys', 200],
    ['/w/footer-links/settings/members', 200],
    ['/w/footer-links/invites', 200],
    ['/w/footer-links/goals/nope', 404],
    ['/w/no-such-workspace/', 404],
  ];
  for (const [pathname, status] of hostedPaths) {
    const page = await req('GET', pathname, { cookie });
    assert.equal(page.status, status, `${pathname}: status`);
    assert.match(page.text, crew, `${pathname}: Tenon Crew link`);
    assert.match(page.text, enterprise, `${pathname}: enterprise contact`);
    if (status === 200) {
      assertProductSwitcher(page.text, pathname);
      assert.match(page.text, /<header class="site-header">[\s\S]*class="product-menu"[\s\S]*<\/header>/, `${pathname}: switcher in header`);
    }
  }
});

test('first run: empty Goals tab shows the two-step setup card, not the heartbeat error', async () => {
  const { res } = await login('first.run@example.com', { sub: 'sub_first', name: 'First Run' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);

  const page = await req('GET', '/w/first-run/', { cookie });
  assert.equal(page.status, 200, page.text);
  const html = page.text;

  assert.match(html, /What your agents are working on\. They create the goals; you answer the queue\./);
  assert.match(html, /<section class="setup" aria-labelledby="setup-h">/);
  assert.match(html, /<h2 id="setup-h">Connect your first agent<\/h2>/);
  assert.match(html, /Tenon is empty until an agent starts working in it\. Two steps, about a minute\./);
  assert.match(html, /<strong>Create an API key<\/strong>/);
  assert.match(html, /Your agent sends it on every call\. You can revoke it later\./);
  assert.match(html, /<a class="btn primary" href="\/w\/first-run\/settings\/keys\?label=my-agent">Create key<\/a>/);
  assert.match(html, /<strong>Give your agent the onboarding doc<\/strong>/);
  assert.match(html, /<code class="url"><span class="url-origin">http:\/\/tenon\.test<\/span><span class="url-path">\/agents\.md<\/span><\/code>/);
  assert.match(html, /<button class="btn" type="button" data-copy-link="http:\/\/tenon\.test\/agents\.md">Copy link<\/button>/);
  assert.match(html, /aria-live="polite" data-copy-status/);
  assert.match(html, /<strong>Your first goal appears here<\/strong>/);
  assert.match(html, /<a href="\/agents\.md">Read the agent docs yourself<\/a>/);
  assert.match(html, /Nothing is waiting on you yet\. When an agent needs a decision, an action, or an answer, it appears here\./);
  assert.match(html, /No work items yet\./);

  // No red banner before the first heartbeat.
  assert.doesNotMatch(html, /class="banner stale"/);
  assert.doesNotMatch(html, /no heartbeat recorded/i);
  // Active goals heading is replaced by the checklist.
  assert.doesNotMatch(html, /<h2>Active goals/);
});

test('first run: API keys prefill, step 1 checks after a key, checklist disappears on goal/heartbeat', async () => {
  const { res } = await login('second.run@example.com', { sub: 'sub_second', name: 'Second Run' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  assert.ok(cookie);

  const keys = await req('GET', '/w/second-run/settings/keys?label=my-agent', { cookie });
  assert.equal(keys.status, 200, keys.text);
  assert.match(keys.text, /<input type="text" name="label" required maxlength="100" placeholder="Key label \(e\.g\. chief-of-staff\)" value="my-agent" autofocus>/);

  const user = await store.getUserByEmail('second.run@example.com');
  const memberships = await store.listUserWorkspaces(user.id);
  const workspace = memberships[0].workspace;
  await store.createApiKey({
    id: 'key_prefill_test',
    workspaceId: workspace.id,
    keyHash: 'hash_prefill_test',
    prefix: 'tnn_prefill_',
    label: 'my-agent',
    createdBy: 'second.run@example.com',
    now: new Date().toISOString(),
  });

  const withKey = await req('GET', '/w/second-run/', { cookie });
  assert.equal(withKey.status, 200, withKey.text);
  assert.match(withKey.text, /step-n step-done/);
  assert.doesNotMatch(withKey.text, /href="\/w\/second-run\/settings\/keys\?label=my-agent">Create key/);
  assert.match(withKey.text, /Connect your first agent/);

  // A recorded heartbeat removes the checklist and the red banner only appears once stale.
  const hbInfo = db.prepare(`INSERT INTO heartbeats (workspace_id, ran_at, tasks_checked, transitions, items_created, errors, source, note, detail)
    VALUES (?, ?, 0, 0, 0, 0, 'test', NULL, NULL)`).run(workspace.id, new Date().toISOString());
  const withHeartbeat = await req('GET', '/w/second-run/', { cookie });
  assert.equal(withHeartbeat.status, 200, withHeartbeat.text);
  assert.doesNotMatch(withHeartbeat.text, /Connect your first agent/);
  assert.match(withHeartbeat.text, /<h2>Active goals/);
  assert.match(withHeartbeat.text, /goal_misc_/);
  assert.match(withHeartbeat.text, /One-off/);
  assert.match(withHeartbeat.text, /class="banner ok"/);

  db.prepare('UPDATE heartbeats SET ran_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', hbInfo.lastInsertRowid);
  const stale = await req('GET', '/w/second-run/', { cookie });
  assert.equal(stale.status, 200, stale.text);
  assert.match(stale.text, /class="banner stale"/);
});

test('empty Decisions tab has the plain empty message', async () => {
  const { res } = await login('decisions.empty@example.com', { sub: 'sub_de', name: 'Decisions Empty' });
  const cookie = cookiePairFrom(res);
  const page = await req('GET', '/w/decisions-empty/decisions', { cookie });
  assert.equal(page.status, 200, page.text);
  assert.match(page.text, /<div class="empty">Nothing is waiting on you\.<\/div>/);
  assert.doesNotMatch(page.text, /no heartbeat recorded/i);
});


test('first run: a paused or done goal counts as a goal and hides the setup card', async () => {
  const { res } = await login('paused.goal@example.com', { sub: 'sub_paused', name: 'Paused Goal' });
  assert.equal(res.status, 303, res.text);
  const cookie = cookiePairFrom(res);
  const user = await store.getUserByEmail('paused.goal@example.com');
  const memberships = await store.listUserWorkspaces(user.id);
  const ws = store.forWorkspace(memberships[0].workspace.id);
  await ws.createGoal({
    id: 'goal_paused_test',
    title: 'A paused goal',
    outcome: 'Something',
    status_note: null,
    next_steps: null,
    state: 'paused',
    owner_agent: 'agent',
    target_date: null,
    actor: 'seed',
    now: new Date().toISOString(),
  });

  const page = await req('GET', '/w/paused-goal/', { cookie });
  assert.equal(page.status, 200, page.text);
  assert.doesNotMatch(page.text, /Connect your first agent/);
  assert.match(page.text, /<h2>Active goals/);
});

test('Google callback error returns to the entry page and keeps redirect_to', async () => {
  const loginStart = await req('GET', '/auth/google/start?redirect_to=%2Fw%2Ffoo%2F&entry=login');
  assert.equal(loginStart.status, 302, loginStart.text);
  const loginState = stateFromAuthUrl(loginStart.location);
  const loginErr = await req('GET', `/auth/google/callback?error=access_denied&state=${encodeURIComponent(loginState)}`);
  assert.equal(loginErr.status, 303);
  assert.equal(loginErr.location, '/login?error=google&redirect_to=%2Fw%2Ffoo%2F');

  const signupStart = await req('GET', '/auth/google/start?redirect_to=%2F&entry=signup');
  assert.equal(signupStart.status, 302, signupStart.text);
  const signupState = stateFromAuthUrl(signupStart.location);
  const signupErr = await req('GET', `/auth/google/callback?error=access_denied&state=${encodeURIComponent(signupState)}`);
  assert.equal(signupErr.status, 303);
  assert.equal(signupErr.location, '/signup?error=google');
});

test('/signup is rate-limited like /login', async () => {
  let limited = null;
  for (let i = 0; i < 40; i += 1) {
    const res = await req('GET', '/signup');
    if (res.status === 429) {
      limited = res;
      break;
    }
  }
  assert.ok(limited, 'expected a 429 after repeated signup page hits');
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.match(limited.text, /Too many login attempts/);
});
