// Release hook: only a successful production deploy posts; missing headline
// files a draft; every changelog failure is a warning and never throws.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import {
  buildReleaseChangelogEntry,
  parseArgs,
  releaseChangelogHook,
} from '../scripts/release.mjs';

const KEY = 'clk_hook_test_key_0123456789';

function startApi(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { /* non-JSON */ }
      const record = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(record);
      handler(record, res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
      });
    });
  });
}

function okHandler(status = 201) {
  return (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ entry: req.body, deduped: status === 200 }));
  };
}

const prodArgs = {
  changelogProduct: 'tasks',
  changelogHeadline: 'Goal state controls and edit form',
  changelogBullets: ['Mark a goal done, dropped, paused or resumed from the goal page.'],
  changelogLink: 'https://tasks.tenon.page/goals',
};

test('parseArgs: changelog flags, repeatable bullets, no value flags rejected', () => {
  const args = parseArgs([
    '--sha', 'abc1234',
    '--changelog-product', 'spaces',
    '--changelog-headline', 'Spaces M0',
    '--changelog-bullet', 'one',
    '--changelog-bullet=two',
    '--changelog-link', 'https://spaces.tenon.page',
  ]);
  assert.equal(args.changelogProduct, 'spaces');
  assert.equal(args.changelogHeadline, 'Spaces M0');
  assert.deepEqual(args.changelogBullets, ['one', 'two']);
  assert.equal(args.changelogLink, 'https://spaces.tenon.page');
  assert.throws(() => parseArgs(['--changelog-bullet']), /needs a value/);
});

test('buildReleaseChangelogEntry: id is YYYY-MM-DD-<shortSha>, draft when headline missing', () => {
  const full = buildReleaseChangelogEntry({ args: prodArgs, shortSha: 'abc1234', date: '2026-12-31' });
  assert.equal(full.ok, true);
  assert.equal(full.entry.id, '2026-12-31-abc1234');
  assert.equal(full.entry.published, true);
  assert.equal(full.entry.sha, 'abc1234');

  const draft = buildReleaseChangelogEntry({
    args: { changelogProduct: 'tasks', changelogBullets: ['Something user visible.'] },
    shortSha: 'abc1234',
    date: '2026-12-31',
  });
  assert.equal(draft.ok, true);
  assert.equal(draft.entry.published, false);
  assert.equal(draft.entry.headline, '');
  assert.match(draft.reason, /missing --changelog-headline/);

  const noProduct = buildReleaseChangelogEntry({ args: {}, shortSha: 'abc1234', date: '2026-12-31' });
  assert.equal(noProduct.ok, false);
  assert.match(noProduct.reason, /no --changelog-product/);

  const flows = buildReleaseChangelogEntry({
    args: { ...prodArgs, changelogProduct: 'flows' },
    shortSha: 'abc1234',
    date: '2027-01-01',
  });
  assert.equal(flows.ok, true);
  assert.equal(flows.entry.product, 'flows');

  const tooLong = buildReleaseChangelogEntry({
    args: { ...prodArgs, changelogHeadline: 'x'.repeat(81) },
    shortSha: 'abc1234',
    date: '2026-12-31',
  });
  assert.equal(tooLong.ok, false);
});

test('successful prod deploy posts one entry with the bearer key', async () => {
  const api = await startApi(okHandler(201));
  try {
    const result = await releaseChangelogHook({
      envName: 'prod', failed: false, dryRun: false, args: prodArgs,
      shortSha: 'abc1234', date: '2026-12-31', apiBase: api.base, key: KEY,
    });
    assert.equal(result.posted, true);
    assert.equal(result.status, 201);
    assert.equal(result.warning, null);
    assert.equal(api.requests.length, 1);
    const req = api.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/changelog');
    assert.equal(req.headers.authorization, `Bearer ${KEY}`);
    assert.equal(req.body.id, '2026-12-31-abc1234');
    assert.equal(req.body.published, true);
    assert.equal(req.body.product, 'tasks');
    assert.deepEqual(req.body.bullets, prodArgs.changelogBullets);
  } finally {
    await api.close();
  }
});

test('staging, failed and dry-run releases never post', async () => {
  const api = await startApi(okHandler(201));
  try {
    const staging = await releaseChangelogHook({
      envName: 'staging', failed: false, dryRun: false, args: prodArgs,
      shortSha: 'abc1234', date: '2026-12-31', apiBase: api.base, key: KEY,
    });
    assert.equal(staging.posted, false);
    assert.equal(staging.warning, null);

    const failed = await releaseChangelogHook({
      envName: 'prod', failed: true, dryRun: false, args: prodArgs,
      shortSha: 'abc1234', date: '2026-12-31', apiBase: api.base, key: KEY,
    });
    assert.equal(failed.posted, false);
    assert.equal(failed.warning, null);

    const dry = await releaseChangelogHook({
      envName: 'prod', failed: false, dryRun: true, args: prodArgs,
      shortSha: 'abc1234', date: '2026-12-31', apiBase: api.base, key: KEY,
    });
    assert.equal(dry.posted, false);
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
  }
});

test('missing headline posts a published:false draft and warns; release hook still resolves', async () => {
  const api = await startApi(okHandler(201));
  try {
    const result = await releaseChangelogHook({
      envName: 'prod', failed: false, dryRun: false,
      args: { changelogProduct: 'tasks', changelogBullets: ['Something user visible.'] },
      shortSha: 'abc1234', date: '2026-12-31', apiBase: api.base, key: KEY,
    });
    assert.equal(result.posted, true);
    assert.match(result.warning, /posted a draft/);
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].body.published, false);
    assert.equal(api.requests[0].body.headline, '');
  } finally {
    await api.close();
  }
});

test('timeout, HTTP errors and a missing key become warnings, never throws', async () => {
  const slow = await startApi(() => { /* never responds */ });
  try {
    const timedOut = await releaseChangelogHook({
      envName: 'prod', failed: false, dryRun: false, args: prodArgs,
      shortSha: 'abc1234', date: '2026-12-31', apiBase: slow.base, key: KEY,
      timeoutMs: 50,
    });
    assert.equal(timedOut.posted, false);
    assert.match(timedOut.warning, /timed out after 50ms/);
  } finally {
    await slow.close();
  }

  const failing = await startApi((req, res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"boom"}');
  });
  try {
    const serverError = await releaseChangelogHook({
      envName: 'prod', failed: false, dryRun: false, args: prodArgs,
      shortSha: 'abc1234', date: '2026-12-31', apiBase: failing.base, key: KEY,
    });
    assert.equal(serverError.posted, false);
    assert.match(serverError.warning, /returned 500/);
  } finally {
    await failing.close();
  }

  const noKey = await releaseChangelogHook({
    envName: 'prod', failed: false, dryRun: false, args: prodArgs,
    shortSha: 'abc1234', date: '2026-12-31', apiBase: 'http://127.0.0.1:1', key: '',
  });
  assert.equal(noKey.posted, false);
  assert.match(noKey.warning, /TENON_CHANGELOG_KEY not set/);
});
