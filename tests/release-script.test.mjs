import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkQaVerdict, extractQaVerdict, fetchCheck, parseArgs, parseSmokeRoute,
  qaReportCoversCommit, validateRoutes,
} from '../scripts/release.mjs';

test('parseArgs: prod arguments and boolean flags', () => {
  const args = parseArgs([
    '--sha', 'abc1234', '--qa-report', 'report.md', '--qa-verdict', 'SHIP',
    '--dry-run', '--rollback-on-fail', '--force-record',
  ]);
  assert.equal(args.sha, 'abc1234');
  assert.equal(args.qaReport, 'report.md');
  assert.equal(args.qaVerdict, 'SHIP');
  assert.equal(args.dryRun, true);
  assert.equal(args.rollbackOnFail, true);
  assert.equal(args.forceRecord, true);
  assert.deepEqual(args.routes, []);

  const optedOut = parseArgs(['--sha', 'abc1234', '--no-rollback-on-fail']);
  assert.equal(optedOut.noRollbackOnFail, true);
});

test('parseArgs: smoke-route works with space and equals forms', () => {
  const args = parseArgs([
    '--sha', 'abc1234',
    '--smoke-route', '/a=200',
    '--smoke-route=/b?x=1=404',
  ]);
  assert.deepEqual(args.routes, ['/a=200', '/b?x=1=404']);
});

test('parseArgs: unknown or misspelled options fail instead of deploying', () => {
  assert.throws(() => parseArgs(['--sha', 'abc1234', '--dryrun']), /unknown option/);
  assert.throws(() => parseArgs(['--sha', 'abc1234', '--dry-run=false']), /does not take a value/);
  assert.throws(() => parseArgs(['--sha']), /needs a value/);
  assert.throws(() => parseArgs(['positional']), /unexpected argument/);
});

test('parseSmokeRoute: path and status parsing', () => {
  assert.deepEqual(parseSmokeRoute('/health=200'), { path: '/health', status: 200 });
  assert.deepEqual(parseSmokeRoute('/health'), { path: '/health', status: 200 });
  assert.deepEqual(parseSmokeRoute('/search?q=a=b=404'), { path: '/search?q=a=b', status: 404 });
  assert.deepEqual(parseSmokeRoute('/search?q=1'), { path: '/search?q=1', status: 200 });
});

test('validateRoutes rejects paths that do not start with /', () => {
  assert.deepEqual(validateRoutes(['/ok=200']), [{ path: '/ok', status: 200 }]);
  assert.throws(() => validateRoutes(['ok']), /must start with/);
});

test('extractQaVerdict: only reads the Verdict line, rejects negations', () => {
  assert.equal(extractQaVerdict('Verdict: SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: **SHIP**'), 'SHIP');
  assert.equal(extractQaVerdict('**Verdict:** SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: **SHIP WITH KNOWN ISSUES** (1 S3 open)'), 'SHIP WITH KNOWN ISSUES');
  assert.equal(extractQaVerdict('Verdict: SHIP — S1 closed'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: NO SHIP'), null);
  assert.equal(extractQaVerdict('Verdict: DO NOT SHIP'), null);
  assert.equal(extractQaVerdict('This report says SHIP in the body only'), null);
  assert.equal(extractQaVerdict('Verdict: SHIPPING'), null);
  assert.equal(extractQaVerdict('Verdict: SHIPPED'), null);
  assert.equal(extractQaVerdict('Verdict: SHIP WITH KNOWN ISSUES'), 'SHIP WITH KNOWN ISSUES');
  assert.equal(extractQaVerdict('- Verdict: SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('* Verdict: SHIP WITH KNOWN ISSUES'), 'SHIP WITH KNOWN ISSUES');
  assert.equal(extractQaVerdict('## Verdict: SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('### **Verdict:** SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('- **Verdict:** SHIP — S1 closed'), 'SHIP');
});

test('extractQaVerdict: accepts APPROVE-wrapped QA verdicts, rejects FIX FIRST and NO SHIP', () => {
  assert.equal(extractQaVerdict('Verdict: APPROVE (SHIP)'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: APPROVE / SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: APPROVE - SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: APPROVE — SHIP'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: **APPROVE / SHIP**'), 'SHIP');
  assert.equal(extractQaVerdict('Verdict: APPROVE (SHIP WITH KNOWN ISSUES)'), 'SHIP WITH KNOWN ISSUES');
  assert.equal(extractQaVerdict('Verdict: APPROVE / SHIP WITH KNOWN ISSUES'), 'SHIP WITH KNOWN ISSUES');
  assert.equal(extractQaVerdict('Verdict: FIX FIRST'), null);
  assert.equal(extractQaVerdict('Verdict: APPROVE / FIX FIRST'), null);
  assert.equal(extractQaVerdict('Verdict: APPROVE / NO SHIP'), null);
  assert.equal(extractQaVerdict('Verdict: APPROVE'), null);
  assert.equal(extractQaVerdict('Verdict: APPROVED SHIP'), null);
});

test('checkQaVerdict: exact verdict required', () => {
  assert.doesNotThrow(() => checkQaVerdict('Verdict: SHIP\n', 'SHIP'));
  assert.doesNotThrow(() => checkQaVerdict('Verdict: SHIP WITH KNOWN ISSUES\n', 'SHIP WITH KNOWN ISSUES'));
  assert.doesNotThrow(() => checkQaVerdict('Verdict: APPROVE / SHIP\n', 'SHIP'));
  assert.doesNotThrow(() => checkQaVerdict('Verdict: APPROVE (SHIP)\n', 'SHIP'));
  assert.doesNotThrow(() => checkQaVerdict('Verdict: APPROVE - SHIP\n', 'SHIP'));
  assert.throws(() => checkQaVerdict('Verdict: SHIP WITH KNOWN ISSUES\n', 'SHIP'), /verdict is/);
  assert.throws(() => checkQaVerdict('Verdict: APPROVE (SHIP WITH KNOWN ISSUES)\n', 'SHIP'), /verdict is/);
  assert.throws(() => checkQaVerdict('Verdict: NO SHIP\n', 'SHIP'), /no recognized Verdict/);
  assert.throws(() => checkQaVerdict('Verdict: FIX FIRST\n', 'SHIP'), /no recognized Verdict/);
  assert.throws(() => checkQaVerdict('Verdict: SHIPPING\n', 'SHIP'), /no recognized Verdict/);
  assert.throws(() => checkQaVerdict('No verdict here\n', 'SHIP'), /no recognized Verdict/);
});

test('real QA reports (favicon, decisions): APPROVE / SHIP passes and Commit covers the release', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(testDir, '..');
  const fixtures = path.join(testDir, 'fixtures', 'qa');
  for (const name of ['tsk_ea56c1f88b33.md', 'tsk_9dc722fa8da9.md']) {
    const reportText = readFileSync(path.join(fixtures, name), 'utf8');
    assert.match(reportText, /^Verdict: \*\*APPROVE \/ SHIP\*\*$/m);
    assert.equal(extractQaVerdict(reportText), 'SHIP');
    assert.doesNotThrow(() => checkQaVerdict(reportText, 'SHIP'));
    assert.throws(() => checkQaVerdict(reportText, 'SHIP WITH KNOWN ISSUES'), /verdict is/);
    assert.equal(
      qaReportCoversCommit(reportText, '3518d8f6e982be9d7ae20af996694c89202894b7', repoRoot),
      true,
      `${name}: Commit line must cover 3518d8f`,
    );
  }
});

test('real retest QA reports (landing, signup): Retest line and heading cover the retested commit', () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(testDir, '..');
  const fixtures = path.join(testDir, 'fixtures', 'qa');
  const retestSha = '42f0b2efcac56ad6995632c18a7a5a4e5a058c7b';
  const initialSha = 'd5a264c14c0378ffe73a64393b188c8b27b7b955';
  const expected = {
    'tsk_96ca7b1a7b86.md': 'SHIP',
    'tsk_39185fe3e96d.md': 'SHIP WITH KNOWN ISSUES',
  };
  for (const [name, verdict] of Object.entries(expected)) {
    const reportText = readFileSync(path.join(fixtures, name), 'utf8');
    assert.doesNotMatch(reportText, /^Commit:/m);
    assert.match(reportText, /Retest: `42f0b2e`/);
    assert.match(reportText, /^## Retest at `42f0b2e`/m);
    assert.equal(extractQaVerdict(reportText), verdict);
    assert.doesNotThrow(() => checkQaVerdict(reportText, verdict));
    assert.equal(
      qaReportCoversCommit(reportText, retestSha, repoRoot),
      true,
      `${name}: Retest must cover 42f0b2e`,
    );
    assert.equal(
      qaReportCoversCommit(reportText, initialSha, repoRoot),
      false,
      `${name}: Initial QA sha must not count as coverage`,
    );
  }
});

test('qaReportCoversCommit: accepts the tested branch tip merged by a merge commit, rejects an unrelated commit', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tenon-qa-commit-'));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const g = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env }).trim();
  try {
    g('init', '-q');
    g('config', 'user.name', 'test');
    g('config', 'user.email', 'test@example.invalid');
    writeFileSync(path.join(dir, 'a'), 'a');
    g('add', 'a');
    g('commit', '-qm', 'base');
    const baseSha = g('rev-parse', 'HEAD');
    g('checkout', '-qb', 'feature');
    writeFileSync(path.join(dir, 'b'), 'b');
    g('add', 'b');
    g('commit', '-qm', 'feature');
    const featureSha = g('rev-parse', 'HEAD');
    g('checkout', '-q', '-');
    writeFileSync(path.join(dir, 'c'), 'c');
    g('add', 'c');
    g('commit', '-qm', 'main');
    const mainSha = g('rev-parse', 'HEAD');
    g('merge', '--no-ff', '-m', 'merge feature', 'feature');
    const mergeSha = g('rev-parse', 'HEAD');

    assert.equal(qaReportCoversCommit(`Commit: ${featureSha.slice(0, 7)}`, mergeSha, dir), true);
    assert.equal(qaReportCoversCommit(`Commit: ${mainSha.slice(0, 7)}`, mergeSha, dir), true);
    assert.equal(qaReportCoversCommit(`Commit: ${baseSha.slice(0, 7)}`, mergeSha, dir), false);
    assert.equal(qaReportCoversCommit(`Commit: \`${featureSha.slice(0, 7)}\``, mergeSha, dir), true);
    assert.equal(qaReportCoversCommit(`Date: 2026-12-23 · Commit: \`${featureSha.slice(0, 7)}\` · Spec: x`, mergeSha, dir), true);
    assert.equal(qaReportCoversCommit(`Commit: ${mergeSha}`, mergeSha, dir), true);
    assert.equal(qaReportCoversCommit(`Commit: ${featureSha.slice(0, 7)}`, featureSha, dir), true);

    // A single-parent commit only covers itself: its parent is not accepted.
    assert.equal(qaReportCoversCommit(`Commit: ${baseSha.slice(0, 7)}`, mainSha, dir), false);
    assert.equal(qaReportCoversCommit(`Commit: ${baseSha.slice(0, 7)}`, featureSha, dir), false);
    assert.equal(qaReportCoversCommit(`Commit: ${mainSha.slice(0, 7)}`, mainSha, dir), true);
    assert.equal(qaReportCoversCommit(`Commit: ${featureSha.slice(0, 7)}`, mainSha, dir), false);

    writeFileSync(path.join(dir, 'd'), 'd');
    g('add', 'd');
    g('commit', '-qm', 'next');
    const nextSha = g('rev-parse', 'HEAD');
    assert.equal(qaReportCoversCommit(`Commit: ${featureSha.slice(0, 7)}`, nextSha, dir), false);
    assert.equal(qaReportCoversCommit('no commit line', nextSha, dir), false);

    // Retest format: "Retest: `sha`" on the Date line and the "## Retest at `sha`" heading.
    const retestLine = `Date: 2026-12-24 · Initial QA: \`${baseSha.slice(0, 7)}\` · Retest: \`${featureSha.slice(0, 7)}\` (branch feature, base \`${baseSha.slice(0, 7)}\`)`;
    assert.equal(qaReportCoversCommit(retestLine, featureSha, dir), true);
    assert.equal(qaReportCoversCommit(retestLine, mergeSha, dir), true);
    assert.equal(qaReportCoversCommit(retestLine, baseSha, dir), false);
    assert.equal(qaReportCoversCommit(`## Retest at \`${featureSha.slice(0, 7)}\` (2026-12-24)`, featureSha, dir), true);
    assert.equal(qaReportCoversCommit(`## Retest at \`${featureSha.slice(0, 7)}\``, mergeSha, dir), true);
    assert.equal(qaReportCoversCommit(`## Retest at \`${baseSha.slice(0, 7)}\``, mergeSha, dir), false);
    assert.equal(qaReportCoversCommit(`Initial QA: \`${featureSha.slice(0, 7)}\``, featureSha, dir), false);
    assert.equal(qaReportCoversCommit(`Retest: \`${featureSha.slice(0, 7)}\``, nextSha, dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchCheck: ui /login follows a 301 redirect when followRedirects is set', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(301, { location: `http://127.0.0.1:${srv.address().port}/tasks-login` });
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('login page');
    }
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const manual = await fetchCheck({ url: `${base}/login`, status: 200 });
    assert.equal(manual.ok, false);
    const followed = await fetchCheck({ url: `${base}/login`, status: 200, followRedirects: true });
    assert.equal(followed.ok, true);
  } finally {
    srv.close();
  }
});
