// Backfill: 28 approved entries, schema-valid, unique ids, and the CLI posts
// them (and `add`) to the API.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { validateChangelogEntry } from '../lib/changelog.mjs';
import { BACKFILL_ENTRIES, runCli } from '../scripts/changelog.mjs';

const APPROVED = [
  ['2026-12-22', 'tasks', 'Anyone can sign up with a Google account'],
  ['2026-12-22', 'landing', 'New public landing page and SEO metadata'],
  ['2026-12-22', 'landing', 'Privacy and terms pages published'],
  ['2026-12-23', 'tasks', 'Export your workspace data'],
  ['2026-12-23', 'tasks', 'New header and tab layout'],
  ['2026-12-23', 'landing', 'Cookie consent and analytics'],
  ['2026-12-24', 'landing', 'Signup page and connect-your-agent first run'],
  ['2026-12-24', 'tasks', 'Comment on "I did it" answers'],
  ['2026-12-24', 'tasks', 'Create an action item in one call'],
  ['2026-12-24', 'context', 'Edit context from MCP with consent'],
  ['2026-12-24', 'crew', 'Tenon Crew landing page and interest form'],
  ['2026-12-25', 'tasks', 'Reply and send back action items'],
  ['2026-12-25', 'tasks', 'Image attachments on action items'],
  ['2026-12-25', 'tasks', 'Mobile overflow fix and clickable URLs'],
  ['2026-12-26', 'tasks', 'Invite sharing and auto-claim'],
  ['2026-12-27', 'tasks', 'MCP endpoint at `/mcp`'],
  ['2026-12-27', 'crew', 'Workforce M1: MCP, lifecycle, sync reports, webhooks'],
  ['2026-12-27', 'crew', 'Workspace keys and audit'],
  ['2026-12-27', 'crew', 'Public org sharing and public MCP'],
  ['2026-12-27', 'landing', '`www` redirects to apex'],
  ['2026-12-28', 'tasks', 'Priorities on goals and tasks'],
  ['2026-12-28', 'spaces', 'Spaces M0 and new goal form'],
  ['2026-12-28', 'crew', 'Org graph'],
  ['2026-12-29', 'spaces', 'Spaces M0.6: export, purge, reauth, key freeze'],
  ['2026-12-29', 'crew', 'Public crew: preview and one-click import'],
  ['2026-12-29', 'tasks', 'Goal state controls and edit form'],
  ['2026-12-29', 'landing', 'New landing page (v2) and apex cutover'],
  ['2026-12-29', 'tasks', 'Task queue moves to `tasks.tenon.page`'],
];

test('backfill has the 28 approved entries, each schema-valid with a unique id', () => {
  assert.equal(BACKFILL_ENTRIES.length, 28);
  assert.equal(BACKFILL_ENTRIES.length, APPROVED.length);
  const ids = new Set();
  BACKFILL_ENTRIES.forEach((entry, i) => {
    const [date, product, headline] = APPROVED[i];
    assert.equal(entry.date, date, `date at ${i}`);
    assert.equal(entry.product, product, `product at ${i}`);
    assert.equal(entry.headline, headline, `headline at ${i}`);
    assert.equal(entry.published, true);
    assert.ok(entry.bullets.length >= 1 && entry.bullets.length <= 3, `bullets at ${i}`);
    assert.ok(entry.bullets.every((b) => b.length <= 140), `bullet length at ${i}`);
    const check = validateChangelogEntry(entry);
    assert.equal(check.ok, true, `entry ${entry.id}: ${check.errors.join('; ')}`);
    assert.match(entry.id, new RegExp(`^${date}-[0-9a-f]{7}$`));
    assert.ok(!ids.has(entry.id), `duplicate id ${entry.id}`);
    ids.add(entry.id);
  });
});

function startApi(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(body, res);
    });
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${server.address().port}`,
      requests,
      close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
    }));
  });
}

test('CLI add validates and posts one entry', async () => {
  const api = await startApi((body, res) => {
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ entry: body, deduped: false }));
  });
  const errors = [];
  try {
    const code = await runCli([
      'add', '--product', 'spaces',
      '--headline', 'Spaces M0.7',
      '--bullet', 'Export a Space from settings.',
      '--sha', 'abc1234', '--date', '2026-12-31',
    ], {
      apiBase: api.base,
      key: 'clk_test',
      log: () => {},
      error: (m) => errors.push(m),
    });
    assert.equal(code, 0, errors.join('; '));
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].body.id, '2026-12-31-abc1234');
    assert.equal(api.requests[0].body.published, true);
    assert.equal(api.requests[0].headers.authorization, 'Bearer clk_test');

    const bad = await runCli(['add', '--product', 'nope', '--headline', 'x', '--bullet', 'y', '--sha', 'abc1234'], {
      apiBase: api.base, key: 'clk_test', log: () => {}, error: () => {},
    });
    assert.equal(bad, 1);
  } finally {
    await api.close();
  }
});

test('CLI retag PATCHes the entry product', async () => {
  const api = await startApi((body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      entry: { id: '2026-12-31-6ca3245', product: body.product },
      changed: true,
      deduped: false,
    }));
  });
  const errors = [];
  try {
    const code = await runCli(['retag', '--id', '2026-12-31-6ca3245', '--product', 'flows'], {
      apiBase: api.base,
      key: 'clk_test',
      log: () => {},
      error: (m) => errors.push(m),
    });
    assert.equal(code, 0, errors.join('; '));
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].method, 'PATCH');
    assert.equal(api.requests[0].url, '/api/changelog/2026-12-31-6ca3245');
    assert.deepEqual(api.requests[0].body, { product: 'flows' });

    const bad = await runCli(['retag', '--id', '2026-12-31-6ca3245', '--product', 'nope'], {
      apiBase: api.base,
      key: 'clk_test',
      log: () => {},
      error: () => {},
    });
    assert.equal(bad, 1);
  } finally {
    await api.close();
  }
});

test('CLI backfill posts all 28 entries with published:true', async () => {
  const api = await startApi((body, res) => {
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ entry: body, deduped: false }));
  });
  const errors = [];
  try {
    const code = await runCli(['backfill'], {
      apiBase: api.base,
      key: 'clk_test',
      log: () => {},
      error: (m) => errors.push(m),
    });
    assert.equal(code, 0, errors.join('; '));
    assert.equal(api.requests.length, 28);
    assert.ok(api.requests.every((r) => r.body.published === true));
    assert.equal(api.requests[0].body.id, '2026-12-22-937a6b0');
    assert.equal(api.requests[27].body.id, '2026-12-29-eb2c82c');
  } finally {
    await api.close();
  }
});
