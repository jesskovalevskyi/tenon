import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatSyntheticCase, parseArgs, parseSessionCookieText,
  parseSyntheticResult, resolveSyntheticCookie, syntheticRecordLines,
} from '../scripts/release.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const releaseScript = path.join(repoRoot, 'scripts', 'release.mjs');

const PASS_RESULT = {
  ok: true,
  goalId: 'goal_1',
  cases: [
    { name: 'a add-task text-only', ok: true, status: 303, taskId: 'task_a' },
    { name: 'b answer action item', ok: true, status: 303, taskId: 'task_b', actionItemId: 'act_b' },
    { name: 'c public-crew import', ok: true, status: 303, slug: 'synthetic-crew' },
  ],
};

const FAIL_RESULT = {
  ok: false,
  goalId: 'goal_1',
  cases: [
    { name: 'a add-task text-only', ok: true, status: 303, taskId: 'task_a' },
    {
      name: 'c public-crew import',
      ok: false,
      failure: {
        method: 'POST', path: '/w/public/import', status: 500,
        requestId: 'req_123', detail: 'boom',
      },
    },
  ],
};

function writeFakeGcloud(binDir) {
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const stateFile = process.env.GCLOUD_STATE;
const logFile = process.env.GCLOUD_LOG;
fs.appendFileSync(logFile, args.join(' ') + '\\n');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const cmd = args[0];
if (cmd === 'run' && args[1] === 'services' && args[2] === 'describe') {
  const svc = args[3];
  const s = state[svc];
  console.log(JSON.stringify({
    status: {
      latestReadyRevisionName: s.rev,
      conditions: [{ type: 'Ready', status: 'True' }],
    },
    spec: { template: { spec: { containers: [{ image: s.image }] } } },
  }));
  process.exit(0);
}
if (cmd === 'run' && args[1] === 'services' && args[2] === 'update') {
  const svc = args[3];
  const i = args.indexOf('--image');
  const image = args[i + 1];
  const s = state[svc];
  s.n += 1;
  s.image = image;
  s.rev = svc + '-0000' + s.n + '-' + image.split(':').pop();
  fs.writeFileSync(stateFile, JSON.stringify(state));
  process.exit(0);
}
if (cmd === 'builds' && args[1] === 'submit') process.exit(0);
if (cmd === 'artifacts' && args[1] === 'docker' && args[2] === 'images' && args[3] === 'describe') {
  console.log('sha256:fake');
  process.exit(0);
}
if (cmd === 'logging' && args[1] === 'read') {
  console.log('[]');
  process.exit(0);
}
console.error('fake gcloud: unsupported ' + args.join(' '));
process.exit(1);
`;
  const file = path.join(binDir, 'gcloud');
  writeFileSync(file, script);
  chmodSync(file, 0o755);
}

function makeRepo({ exitCode, result }) {
  const root = mkdtempSync(path.join(tmpdir(), 'tenon-synth-gate-'));
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const records = path.join(root, 'records');
  const stateFile = path.join(root, 'gcloud-state.json');
  const logFile = path.join(root, 'gcloud.log');
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(records, { recursive: true });
  copyFileSync(releaseScript, path.join(repo, 'scripts', 'release.mjs'));
  const stub = `console.log(JSON.stringify(${JSON.stringify(result)}));\nprocess.exit(${exitCode});\n`;
  writeFileSync(path.join(repo, 'scripts', 'synthetic-forms.mjs'), stub);
  writeFakeGcloud(bin);

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const g = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: gitEnv }).trim();
  g('init', '-q');
  g('config', 'user.name', 'test');
  g('config', 'user.email', 'test@example.invalid');
  g('add', '.');
  g('commit', '-qm', 'release gate fixture');
  const sha = g('rev-parse', 'HEAD');

  const oldImage = 'us-west1-docker.pkg.dev/proj/tenon/tenon:old';
  const state = {
    'tenon-ui-dev': { rev: 'tenon-ui-dev-00001-old', image: oldImage, n: 1 },
    'tenon-api-dev': { rev: 'tenon-api-dev-00001-old', image: oldImage, n: 1 },
  };
  writeFileSync(stateFile, JSON.stringify(state));

  return { root, repo, bin, records, stateFile, logFile, sha, oldImage };
}

function startSmokeServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      } else if (req.url === '/api/queue') {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('unauthorized');
      } else if (['/', '/login', '/agents.md'].includes(req.url)) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, base: `http://127.0.0.1:${port}` });
    });
  });
}

function runRelease(fx, base, { extraArgs = [], env = {}, workspace = 'main' } = {}) {
  const envOut = {
    ...process.env,
    PATH: `${fx.bin}:${process.env.PATH}`,
    GCLOUD_STATE: fx.stateFile,
    GCLOUD_LOG: fx.logFile,
    TENON_UI_BASE: base,
    TENON_API_BASE: base,
    TENON_SYNTHETIC_BASE: base,
    ...env,
  };
  delete envOut.TENON_API_KEY;
  delete envOut.TENON_API_URL;
  return new Promise((resolve) => {
    const args = [
      path.join(fx.repo, 'scripts', 'release.mjs'),
      '--env', 'staging', '--sha', fx.sha, '--project', 'proj',
      '--record-dir', fx.records,
    ];
    if (workspace) args.push('--synthetic-workspace', workspace);
    args.push(...extraArgs);
    const child = spawn(process.execPath, args, {
      cwd: fx.repo, env: envOut, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function readRecord(fx) {
  const file = readdirSync(fx.records).find((f) => f.endsWith('-staging.md'));
  assert.ok(file, 'release record written');
  return readFileSync(path.join(fx.records, file), 'utf8');
}

test('parseArgs: synthetic flags', () => {
  const args = parseArgs([
    '--sha', 'abc1234',
    '--synthetic-session-file', '/run/secrets/tenon-session',
    '--synthetic-workspace', 'smoke',
    '--synthetic-base', 'https://tasks.example',
  ]);
  assert.equal(args.syntheticSessionFile, '/run/secrets/tenon-session');
  assert.equal(args.syntheticWorkspace, 'smoke');
  assert.equal(args.syntheticBase, 'https://tasks.example');
});

test('parseSessionCookieText: raw cookie and env-file forms', () => {
  assert.equal(parseSessionCookieText('__Host-tenon_session=abc123'), '__Host-tenon_session=abc123');
  assert.equal(
    parseSessionCookieText('# comment\nTENON_SESSION_COOKIE="__Host-tenon_session=abc123"\n'),
    '__Host-tenon_session=abc123',
  );
  assert.equal(parseSessionCookieText("export TENON_SESSION_COOKIE='abc=123'\n"), 'abc=123');
  assert.equal(parseSessionCookieText('OTHER=1\n'), '');
});

test('resolveSyntheticCookie: file takes precedence, missing file is an error', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tenon-cookie-'));
  try {
    const file = path.join(dir, 'session');
    writeFileSync(file, '__Host-tenon_session=from-file\n');
    assert.equal(
      resolveSyntheticCookie({ sessionFile: file, cwd: dir, envCookie: 'from-env' }),
      '__Host-tenon_session=from-file',
    );
    assert.equal(
      resolveSyntheticCookie({ sessionFile: '', cwd: dir, envCookie: 'from-env' }),
      'from-env',
    );
    assert.throws(
      () => resolveSyntheticCookie({ sessionFile: path.join(dir, 'missing'), cwd: dir, envCookie: '' }),
      /session file not found/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseSyntheticResult and record lines list each case', () => {
  assert.deepEqual(parseSyntheticResult(JSON.stringify(PASS_RESULT)), PASS_RESULT);
  assert.deepEqual(parseSyntheticResult(`warning: fallback\n${JSON.stringify(FAIL_RESULT)}\n`), FAIL_RESULT);
  assert.equal(parseSyntheticResult('not json'), null);

  const lines = syntheticRecordLines({
    base: 'https://tasks.tenon.page', workspace: 'main', status: 'FAIL', cases: FAIL_RESULT.cases,
  });
  assert.equal(lines[0], 'Synthetic forms (https://tasks.tenon.page, workspace main): FAIL');
  assert.ok(lines.some((l) => l.includes('a add-task text-only: OK (HTTP 303, task task_a)')));
  assert.ok(lines.some((l) => l.includes('c public-crew import: FAIL (POST /w/public/import -> 500 request-id=req_123 — boom)')));
  assert.equal(formatSyntheticCase({ ok: true, status: 303, slug: 'x' }), 'HTTP 303, workspace x');
});

test('gate: stub synthetic exits non-zero -> release FAILED and rolls back', async () => {
  const { server, base } = await startSmokeServer();
  const fx = makeRepo({ exitCode: 1, result: FAIL_RESULT });
  try {
    const run = await runRelease(fx, base, { env: { TENON_SESSION_COOKIE: 'test-cookie' } });
    assert.equal(run.code, 2, `expected release failure, got ${run.code}\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /release FAILED/);
    assert.match(run.stderr, /rolled back to .*tenon:old/);
    const record = readRecord(fx);
    assert.match(record, /Status: FAILED \(synthetic\) — rolled back to .*tenon:old \(verified\)/);
    assert.match(record, /Synthetic forms \(http:\/\/127\.0\.0\.1:\d+, workspace main\): FAIL/);
    assert.match(record, /a add-task text-only: OK/);
    assert.match(record, /c public-crew import: FAIL \(POST \/w\/public\/import -> 500 request-id=req_123 — boom\)/);
    const state = JSON.parse(readFileSync(fx.stateFile, 'utf8'));
    assert.equal(state['tenon-ui-dev'].image, fx.oldImage);
    assert.equal(state['tenon-api-dev'].image, fx.oldImage);
    const log = readFileSync(fx.logFile, 'utf8');
    assert.match(log, /run services update tenon-ui-dev --image us-west1-docker\.pkg\.dev\/proj\/tenon\/tenon:old/);
  } finally {
    server.close(); server.closeAllConnections?.();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('gate: stub synthetic exits 0 -> release succeeds and records every case', async () => {
  const { server, base } = await startSmokeServer();
  const fx = makeRepo({ exitCode: 0, result: PASS_RESULT });
  try {
    const run = await runRelease(fx, base, { env: { TENON_SESSION_COOKIE: 'test-cookie' } });
    assert.equal(run.code, 0, `expected release success, got ${run.code}\n${run.stdout}\n${run.stderr}`);
    const record = readRecord(fx);
    assert.match(record, /Status: OK/);
    assert.match(record, /Synthetic forms .*: PASS/);
    assert.match(record, /a add-task text-only: OK \(HTTP 303, task task_a\)/);
    assert.match(record, /b answer action item: OK \(HTTP 303, task task_b, item act_b\)/);
    assert.match(record, /c public-crew import: OK \(HTTP 303, workspace synthetic-crew\)/);
    const state = JSON.parse(readFileSync(fx.stateFile, 'utf8'));
    const expected = `us-west1-docker.pkg.dev/proj/tenon/tenon:${fx.sha.slice(0, 7)}`;
    assert.equal(state['tenon-ui-dev'].image, expected);
    assert.equal(state['tenon-api-dev'].image, expected);
  } finally {
    server.close(); server.closeAllConnections?.();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('gate: missing session cookie fails closed before build/update', async () => {
  const { server, base } = await startSmokeServer();
  const fx = makeRepo({ exitCode: 0, result: PASS_RESULT });
  try {
    const run = await runRelease(fx, base, { env: { TENON_SESSION_COOKIE: '' } });
    assert.equal(run.code, 1, `expected gate failure, got ${run.code}\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /synthetic forms requires a session cookie/);
    assert.equal(existsSync(fx.logFile), false, 'no gcloud call before the gate');
    assert.deepEqual(readdirSync(fx.records), [], 'no release record written');
  } finally {
    server.close(); server.closeAllConnections?.();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('gate: missing --synthetic-workspace fails closed before build/update', async () => {
  const { server, base } = await startSmokeServer();
  const fx = makeRepo({ exitCode: 0, result: PASS_RESULT });
  try {
    const run = await runRelease(fx, base, {
      workspace: '',
      env: { TENON_SESSION_COOKIE: 'test-cookie' },
    });
    assert.equal(run.code, 1, `expected gate failure, got ${run.code}\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stderr, /--synthetic-workspace is required/);
    assert.equal(existsSync(fx.logFile), false, 'no gcloud call before the gate');
    assert.deepEqual(readdirSync(fx.records), [], 'no release record written');
  } finally {
    server.close(); server.closeAllConnections?.();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('gate: --synthetic-session-file provides the cookie', async () => {
  const { server, base } = await startSmokeServer();
  const fx = makeRepo({ exitCode: 0, result: PASS_RESULT });
  try {
    const sessionFile = path.join(fx.root, 'session.env');
    writeFileSync(sessionFile, 'TENON_SESSION_COOKIE=__Host-tenon_session=file-cookie\n');
    const run = await runRelease(fx, base, {
      extraArgs: ['--synthetic-session-file', sessionFile],
      env: { TENON_SESSION_COOKIE: '' },
    });
    assert.equal(run.code, 0, `expected release success, got ${run.code}\n${run.stdout}\n${run.stderr}`);
    assert.doesNotMatch(run.stdout, /file-cookie/);
    assert.doesNotMatch(readRecord(fx), /file-cookie/);
  } finally {
    server.close(); server.closeAllConnections?.();
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test('gate: dry-run with no cookie warns and skips, only in dry-run', async () => {
  const { server, base } = await startSmokeServer();
  const fx = makeRepo({ exitCode: 1, result: FAIL_RESULT });
  try {
    const run = await runRelease(fx, base, {
      extraArgs: ['--dry-run'],
      env: { TENON_SESSION_COOKIE: '' },
    });
    assert.equal(run.code, 0, `expected dry-run success, got ${run.code}\n${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /warning: synthetic forms skipped \(dry-run\)/);
    assert.match(run.stdout, /\[dry-run\] would write/);
    assert.doesNotMatch(run.stdout, /\[dry-run\] would run synthetic/);
    assert.deepEqual(readdirSync(fx.records), [], 'dry-run writes no record');
  } finally {
    server.close(); server.closeAllConnections?.();
    rmSync(fx.root, { recursive: true, force: true });
  }
});
