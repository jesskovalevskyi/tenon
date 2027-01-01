// Tenon landing /changelog: reverse-chronological entries, product filter,
// permalinks, empty/loading/error/stale states and API cache fallback.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createLandingServer } from '../landing/server.mjs';

const ENTRIES = [
  {
    id: '2026-12-31-flows-product',
    date: '2026-12-31',
    product: 'flows',
    headline: 'Flows as its own product',
    bullets: ['Flows now lives at flows.tenon.page and appears under Products.'],
    link: 'https://flows.tenon.page',
    sha: '6ca3245',
    published: true,
  },
  {
    id: '2026-12-29-goal-state',
    date: '2026-12-29',
    product: 'tasks',
    headline: 'Goal state controls and edit form',
    bullets: [
      'Mark a goal done, dropped, paused or resumed from the goal page.',
      'Edit title, outcome, target date, owner and next steps in place.',
    ],
    link: 'https://tasks.tenon.page/goals',
    sha: 'abc1234',
    published: true,
  },
  {
    id: '2026-12-28-org-graph',
    date: '2026-12-28',
    product: 'crew',
    headline: 'Org graph',
    bullets: ['See teams and reporting lines on one page.'],
    link: null,
    sha: 'def5678',
    published: true,
  },
  {
    id: '2026-12-24-context-mcp',
    date: '2026-12-24',
    product: 'context',
    headline: 'Edit context from MCP with consent',
    bullets: ['Agents can update context after you approve the change.'],
    link: null,
    sha: 'ghi9012',
    published: true,
  },
  {
    id: '2026-12-23-draft',
    date: '2026-12-23',
    product: 'tasks',
    headline: 'Draft entry not published',
    bullets: ['Should not render.'],
    link: null,
    published: false,
  },
];

let mockServer;
let mockBase;
let mockMode = 'ok';
let mockHits = 0;

const landingServers = [];

async function startLanding(extraEnv = {}) {
  const started = createLandingServer({
    PORT: '0',
    HOST: '127.0.0.1',
    SITE_URL: 'https://tenon.page',
    TASKS_URL: 'https://tasks.tenon.page',
    CREW_URL: 'https://crew.tenon.page',
    CONTEXT_URL: 'https://context4.tenon.page',
    SIGNUP_URL: 'https://tasks.tenon.page/signup',
    SIGNIN_URL: 'https://tasks.tenon.page/login',
    CHANGELOG_API_URL: `${mockBase}/api/changelog`,
    CHANGELOG_CACHE_TTL_MS: '60000',
    TENON_GTM_ID: '',
    TENON_GA_ID: '',
    ...extraEnv,
  });
  started.server.listen(0, '127.0.0.1');
  await once(started.server, 'listening');
  const base = `http://127.0.0.1:${started.server.address().port}`;
  landingServers.push(started.server);
  return { base, server: started.server };
}

async function req(base, method, pathname) {
  const res = await fetch(base + pathname, { method, redirect: 'manual' });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

async function stopAll() {
  for (const s of landingServers.splice(0)) {
    s.closeAllConnections?.();
    await new Promise((resolve) => s.close(resolve));
  }
}

mockServer = http.createServer((req, res) => {
  mockHits += 1;
  if (mockMode === 'error') {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unavailable' }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (mockMode === 'empty') res.end(JSON.stringify({ entries: [] }));
  else res.end(JSON.stringify({ entries: ENTRIES }));
});
mockServer.listen(0, '127.0.0.1');
await once(mockServer, 'listening');
mockBase = `http://127.0.0.1:${mockServer.address().port}`;

after(async () => {
  await stopAll();
  mockServer.closeAllConnections?.();
  await new Promise((resolve) => mockServer.close(resolve));
});

test('changelog page renders published entries newest-first with filters and permalinks', async () => {
  mockMode = 'ok';
  const { base } = await startLanding();
  const page = await req(base, 'GET', '/changelog');
  assert.equal(page.status, 200, page.text);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.text, /<title>Changelog — Tenon<\/title>/);
  assert.match(page.text, /<link rel="canonical" href="https:\/\/tenon\.page\/changelog">/);
  assert.match(page.text, /<h1>Changelog<\/h1>/);
  assert.match(page.text, /What's new in Tenon\. One entry per production release\./);
  assert.match(page.text, /<nav class="changelog-filters" aria-label="Filter by product">/);
  for (const label of ['All', 'Tasks', 'Flows', 'Crew', 'Spaces', 'Context', 'Landing']) {
    assert.match(page.text, new RegExp(`>${label}</a>`), `filter ${label}`);
  }
  assert.match(page.text, /<a class="changelog-filter" href="\/changelog" aria-current="page">All<\/a>/);

  const posGoal = page.text.indexOf('id="2026-12-29-goal-state"');
  const posOrg = page.text.indexOf('id="2026-12-28-org-graph"');
  const posCtx = page.text.indexOf('id="2026-12-24-context-mcp"');
  assert.ok(posGoal > 0 && posOrg > posGoal && posCtx > posOrg, 'reverse chronological order');
  assert.doesNotMatch(page.text, /Draft entry not published/);

  assert.match(page.text, /Goal state controls and edit form/);
  assert.match(page.text, /Mark a goal done, dropped, paused or resumed from the goal page\./);
  assert.match(page.text, /<span class="change-tag product-tasks">Tasks<\/span>/);
  assert.match(page.text, /<span class="change-tag product-context">Context<\/span>/);
  assert.match(page.text, /href="#2026-12-29-goal-state" aria-label="Permalink to Goal state controls and edit form">#<\/a>/);
  assert.match(page.text, /href="https:\/\/tasks\.tenon\.page\/goals">Details →<\/a>/);
  assert.match(page.text, /href="https:\/\/context4\.ai">Details →<\/a>/);
  assert.match(page.text, /<a href="\/changelog">Changelog<\/a>/);
});

test('product filter filters entries and marks the active filter', async () => {
  mockMode = 'ok';
  const { base } = await startLanding();
  const tasks = await req(base, 'GET', '/changelog?product=tasks');
  assert.equal(tasks.status, 200, tasks.text);
  assert.match(tasks.text, /aria-current="page">Tasks<\/a>/);
  assert.match(tasks.text, /Goal state controls and edit form/);
  assert.doesNotMatch(tasks.text, /Org graph/);
  assert.doesNotMatch(tasks.text, /Edit context from MCP/);

  const flows = await req(base, 'GET', '/changelog?product=flows');
  assert.equal(flows.status, 200);
  assert.match(flows.text, /aria-current="page">Flows<\/a>/);
  assert.match(flows.text, /Flows as its own product/);
  assert.doesNotMatch(flows.text, /Goal state controls and edit form/);

  const spaces = await req(base, 'GET', '/changelog?product=spaces');
  assert.equal(spaces.status, 200);
  assert.match(spaces.text, /aria-current="page">Spaces<\/a>/);
  assert.match(spaces.text, /No changelog entries yet\./);

  const unknown = await req(base, 'GET', '/changelog?product=bogus');
  assert.equal(unknown.status, 200);
  assert.match(unknown.text, /aria-current="page">All<\/a>/);
  assert.match(unknown.text, /Goal state controls and edit form/);
});

test('changelog empty, loading and error states render', async () => {
  mockMode = 'ok';
  const { base } = await startLanding();
  const empty = await req(base, 'GET', '/changelog?state=empty');
  assert.equal(empty.status, 200);
  assert.match(empty.text, /No changelog entries yet\./);
  assert.match(empty.text, /Check back after the next release\./);

  const loading = await req(base, 'GET', '/changelog?state=loading');
  assert.equal(loading.status, 200);
  assert.match(loading.text, /aria-busy="true" aria-label="Loading changelog"/);
  assert.doesNotMatch(loading.text, /No changelog entries yet\./);

  const error = await req(base, 'GET', '/changelog?state=error');
  assert.equal(error.status, 200);
  assert.match(error.text, /Could not load the changelog right now\./);
  assert.match(error.text, /href="\/changelog">Retry<\/a>/);

  mockMode = 'empty';
  const emptyFromApi = await req(base, 'GET', '/changelog');
  assert.equal(emptyFromApi.status, 200);
  assert.match(emptyFromApi.text, /No changelog entries yet\./);
  mockMode = 'ok';
});

test('API failure renders the error shell, and a cached page survives a later failure', async () => {
  mockMode = 'error';
  const failing = await startLanding();
  const failed = await req(failing.base, 'GET', '/changelog');
  assert.equal(failed.status, 200, failed.text);
  assert.match(failed.text, /Could not load the changelog right now\./);
  assert.match(failed.text, /<h1>Changelog<\/h1>/);

  mockMode = 'ok';
  const cached = await startLanding({ CHANGELOG_CACHE_TTL_MS: '0' });
  const first = await req(cached.base, 'GET', '/changelog');
  assert.equal(first.status, 200, first.text);
  assert.match(first.text, /Goal state controls and edit form/);
  mockMode = 'error';
  const stale = await req(cached.base, 'GET', '/changelog');
  assert.equal(stale.status, 200, stale.text);
  assert.match(stale.text, /Showing the last loaded entries\. Could not refresh the changelog right now\./);
  assert.match(stale.text, /Goal state controls and edit form/);
  assert.doesNotMatch(stale.text, /Could not load the changelog right now\./);
  mockMode = 'ok';
});

test('changelog is in the sitemap, POST is 405, and HEAD works', async () => {
  mockMode = 'ok';
  const { base } = await startLanding();
  const sitemap = await req(base, 'GET', '/sitemap.xml');
  assert.equal(sitemap.status, 200);
  assert.match(sitemap.text, /<loc>https:\/\/tenon\.page\/changelog<\/loc>/);

  const head = await req(base, 'HEAD', '/changelog');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');

  const post = await req(base, 'POST', '/changelog');
  assert.equal(post.status, 405);
});
