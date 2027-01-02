#!/usr/bin/env node
// One-command Tenon release for Cloud Run.
//
//   node scripts/release.mjs --sha <merged-sha> \
//     --qa-report <path/to/qa-report.md> --qa-verdict "SHIP" \
//     --synthetic-session-file <path/to/session-cookie> --synthetic-workspace <slug>
//
//   node scripts/release.mjs --env staging --sha <sha>   # test the pipeline
//   node scripts/release.mjs --sha <sha> --qa-report ... --dry-run
//
// The GCP project id is not hardcoded: pass --project <id> or set
// TENON_GCP_PROJECT in the environment.
//
// Gates (prod): the commit must equal origin/main (Jess merged it), the QA
// report's Verdict line must resolve to the given SHIP / SHIP WITH KNOWN ISSUES
// verdict (plain SHIP or APPROVE-wrapped forms like "APPROVE / SHIP",
// "APPROVE (SHIP)", "APPROVE - SHIP"; NO SHIP / FIX FIRST are rejected), and the
// report must cover the release commit (the exact sha, or
// one of its direct parents when the release commit is a merge; a retest
// report names the tested sha on a "Retest:" line and in a "Retest at"
// heading). Staging
// skips both gates so the script itself can be exercised without a QA report.
//
// Steps: pre-flight (clean worktree at the sha, rollback image exists) ->
// build image tagged with the short sha -> update tenon-ui and tenon-api in
// place -> wait for both revisions to be ready -> smoke checks -> write the
// release record to the devops workspace. Between the smoke checks and the
// ERROR-log check it runs scripts/synthetic-forms.mjs against the deployed
// environment; a non-zero exit fails the release and flows into the same
// rollback path. The session cookie comes from --synthetic-session-file or
// TENON_SESSION_COOKIE; a real release fails closed when neither is set.
// On any failure after the build starts (build, update, readiness, smoke,
// synthetic, logs) the record is still written;
// a partial update is rolled back by default (opt out with
// --no-rollback-on-fail) and the rolled-back revisions are verified Ready and
// smoke-tested again.
//
// The script never pushes, merges, changes IAM/billing/DNS or edits env.
// Dry-run prints every mutating command and performs read-only pre-flight only.
//
// Exit codes: 0 ok, 1 pre-flight/gate failure, 2 deploy/smoke failure.

import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let PROJECT = '';
const REGION = 'us-west1';
const REPO = 'tenon';
const IMAGE_NAME = 'tenon';

const ENVS = {
  prod: {
    uiService: 'tenon-ui',
    apiService: 'tenon-api',
    uiBase: 'https://tenon.page',
    apiBase: 'https://api.tenon.page',
    flowsBase: 'https://flows.tenon.page',
    tasksBase: 'https://tasks.tenon.page',
    syntheticBase: 'https://tasks.tenon.page',
    requireMerged: true,
    requireQa: true,
    recordSuffix: '',
  },
  staging: {
    uiService: 'tenon-ui-dev',
    apiService: 'tenon-api-dev',
    uiBase: 'https://tenon-ui-dev-154943889340.us-west1.run.app',
    apiBase: 'https://tenon-api-dev-154943889340.us-west1.run.app',
    syntheticBase: 'https://tenon-ui-dev-154943889340.us-west1.run.app',
    requireMerged: false,
    requireQa: false,
    recordSuffix: '-staging',
  },
};

const QA_VERDICTS = ['SHIP', 'SHIP WITH KNOWN ISSUES'];

const BOOLEAN_FLAGS = new Set([
  'dryRun', 'rollbackOnFail', 'noRollbackOnFail', 'forceRecord', 'help',
]);
const VALUE_FLAGS = new Set([
  'env', 'sha', 'qaReport', 'qaVerdict', 'recordDir', 'smokeRoute', 'project',
  'syntheticSessionFile', 'syntheticWorkspace', 'syntheticScript', 'syntheticBase',
  'changelogProduct', 'changelogHeadline', 'changelogLink',
]);

export function parseArgs(argv) {
  const out = { routes: [], changelogBullets: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    const rawKey = eq === -1 ? a.slice(2) : a.slice(2, eq);
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    if (key === 'smokeRoute') {
      const v = inline === undefined ? argv[++i] : inline;
      if (v === undefined || v === '') throw new Error('--smoke-route needs a value');
      out.routes.push(v);
      continue;
    }
    if (key === 'changelogBullet') {
      const v = inline === undefined ? argv[++i] : inline;
      if (v === undefined || v === '') throw new Error('--changelog-bullet needs a value');
      out.changelogBullets.push(v);
      continue;
    }
    if (BOOLEAN_FLAGS.has(key)) {
      if (inline !== undefined) throw new Error(`--${rawKey} does not take a value`);
      out[key] = true;
    } else if (VALUE_FLAGS.has(key)) {
      const v = inline === undefined ? argv[++i] : inline;
      if (v === undefined || v === '') throw new Error(`--${rawKey} needs a value`);
      out[key] = v;
    } else {
      throw new Error(`unknown option: --${rawKey}`);
    }
  }
  return out;
}

export function extractQaVerdict(reportText) {
  const match = reportText.match(
    /^\s*(?:[-*+]\s+|#{1,6}\s+)?[*_`]*Verdict[*_`]*\s*:\s*(.+)$/im,
  );
  if (!match) return null;
  const cleaned = match[1]
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

  // QA writes both plain "SHIP" and APPROVE-wrapped forms:
  //   APPROVE (SHIP), APPROVE / SHIP, APPROVE - SHIP
  // A bare "APPROVE" or any other leading word (NO SHIP, FIX FIRST, DO NOT
  // SHIP) is not a ship verdict.
  const wrapped = cleaned.match(
    /^APPROVE\s*(?:\(\s*|\s*[\/\-–—:|]\s*)(SHIP(?:\s+WITH\s+KNOWN\s+ISSUES)?)\s*\)?(?=$|[\s.,;:–—-])/,
  );
  const candidate = wrapped ? wrapped[1] : cleaned;
  return [...QA_VERDICTS].sort((a, b) => b.length - a.length)
    .find((v) => new RegExp(`^${v}\\b`).test(candidate)) || null;
}

export function checkQaVerdict(reportText, requested) {
  const found = extractQaVerdict(reportText);
  if (!found) {
    throw new Error('gate: QA report has no recognized Verdict line (expected "Verdict: SHIP" or "Verdict: SHIP WITH KNOWN ISSUES")');
  }
  if (found !== requested) {
    throw new Error(`gate: QA report verdict is "${found}", not "${requested}"`);
  }
}

export function parseSmokeRoute(route) {
  const i = route.lastIndexOf('=');
  if (i !== -1 && /^[1-5]\d\d$/.test(route.slice(i + 1))) {
    return { path: route.slice(0, i), status: Number(route.slice(i + 1)) };
  }
  return { path: route, status: 200 };
}

export function validateRoutes(routes) {
  return routes.map((r) => {
    const parsed = parseSmokeRoute(r);
    if (!parsed.path.startsWith('/')) {
      throw new Error(`--smoke-route must start with "/": ${r}`);
    }
    return parsed;
  });
}

// Session files may be a raw cookie line (`__Host-tenon_session=...`) or an
// env-style file with `TENON_SESSION_COOKIE=...`. Never log or record it.
export function parseSessionCookieText(raw) {
  const text = String(raw || '');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*(?:export\s+)?TENON_SESSION_COOKIE\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[1].trim();
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    if (value) return value;
  }
  const nonComment = lines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (nonComment.length !== 1) return '';
  const single = nonComment[0];
  const envLike = single.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
  if (envLike && !/session/i.test(envLike[1])) return '';
  return single;
}

export function resolveSyntheticCookie({ sessionFile, cwd, envCookie }) {
  if (sessionFile) {
    const file = path.resolve(cwd, sessionFile);
    if (!existsSync(file)) throw new Error(`synthetic gate: session file not found: ${file}`);
    const cookie = parseSessionCookieText(readFileSync(file, 'utf8'));
    if (!cookie) throw new Error(`synthetic gate: session file has no session cookie: ${file}`);
    return cookie;
  }
  return String(envCookie || '').trim();
}

export function parseSyntheticResult(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { /* try the last JSON object in mixed output */ }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function formatSyntheticFailure(failure) {
  const f = failure || {};
  const requestId = f.requestId ? ` request-id=${f.requestId}` : '';
  const detail = f.detail ? ` — ${f.detail}` : '';
  return `${f.method || 'POST'} ${f.path || '/'} -> ${f.status ?? 0}${requestId}${detail}`;
}

export function formatSyntheticCase(c) {
  if (!c.ok) return formatSyntheticFailure(c.failure);
  const parts = [];
  if (c.status !== undefined) parts.push(`HTTP ${c.status}`);
  if (c.taskId) parts.push(`task ${c.taskId}`);
  if (c.actionItemId) parts.push(`item ${c.actionItemId}`);
  if (c.slug) parts.push(`workspace ${c.slug}`);
  return parts.length ? parts.join(', ') : 'ok';
}

export function syntheticRecordLines(synthetic) {
  if (!synthetic) return [];
  const where = synthetic.base
    ? ` (${synthetic.base}, workspace ${synthetic.workspace || 'main'})`
    : '';
  const lines = [`Synthetic forms${where}: ${synthetic.status || 'NOT RUN'}`];
  if (synthetic.error) lines.push(`- gate error: ${synthetic.error}`);
  if (synthetic.reason) lines.push(`- ${synthetic.reason}`);
  for (const c of synthetic.cases || []) {
    lines.push(`- ${c.name || 'case'}: ${c.ok ? 'OK' : 'FAIL'} (${formatSyntheticCase(c)})`);
  }
  return lines;
}

function sh(cmd, args, { cwd, dryRun = false, stream = false, input } = {}) {
  const printable = [cmd, ...args]
    .map((a) => (/[\s"'`$]/.test(a) ? JSON.stringify(a) : a))
    .join(' ');
  if (dryRun) {
    console.log(`[dry-run] ${printable}`);
    return '';
  }
  console.log(`$ ${printable}`);
  try {
    const res = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      input,
      stdio: stream ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
    });
    if (stream || res == null) return '';
    const text = res.trim();
    if (text) console.log(text.length > 4000 ? `${text.slice(0, 2000)}\n...\n${text.slice(-1500)}` : text);
    return text;
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : '';
    if (stderr) console.error(stderr);
    throw err;
  }
}

function read(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function git(args, cwd) {
  return read('git', args, { cwd });
}

// The QA report may name the tested commit (the branch tip) while Jess merges it
// with a merge commit, so accept either the release sha itself or, when the
// release commit is a merge (2+ parents), one of its direct parents. A
// single-parent commit only covers itself.
//
// A report names the tested commit in one of two shapes:
//   Commit: `abc1234`
//   Date: ... · Initial QA: `d5a264c` · Retest: `42f0b2e` (branch ...)
//   ## Retest at `42f0b2e` (2026-12-24)
// Only the sha the report was retested at counts; "Initial QA" does not.
export function qaReportCoversCommit(reportText, fullSha, cwd) {
  const tokens = new Set();
  for (const line of reportText.split(/\r?\n/)) {
    const commit = line.match(/\bCommits?\s*:\s*(.*)$/i);
    if (commit) {
      for (const tok of commit[1].matchAll(/\b[0-9a-f]{7,40}\b/gi)) tokens.add(tok[0].toLowerCase());
    }
    // Take only the first sha after the marker; later tokens on the same line
    // (base, branch) are context, not the retested commit.
    const retest = line.match(/\bRetest\s*:\s*`?([0-9a-f]{7,40})\b/i)
      || line.match(/\bRetest\s+at\s+`?([0-9a-f]{7,40})\b/i);
    if (retest) tokens.add(retest[1].toLowerCase());
  }
  if (tokens.size === 0) return false;
  const parents = git(['rev-list', '--parents', '-n', '1', fullSha], cwd).split(/\s+/).slice(1);
  const isMerge = parents.length >= 2;
  for (const tok of tokens) {
    let sha;
    try {
      sha = git(['rev-parse', '--verify', `${tok}^{commit}`], cwd);
    } catch {
      continue;
    }
    if (sha === fullSha) return true;
    if (isMerge && parents.includes(sha)) return true;
  }
  return false;
}

function serviceState(service) {
  const raw = read('gcloud', [
    'run', 'services', 'describe', service,
    '--project', PROJECT, '--region', REGION, '--format=json',
  ]);
  const json = JSON.parse(raw);
  const ready = (json.status?.conditions || []).find((c) => c.type === 'Ready');
  return {
    revision: json.status?.latestReadyRevisionName || '',
    image: json.spec?.template?.spec?.containers?.[0]?.image || '',
    ready: ready?.status === 'True',
  };
}

function safeServiceState(service, fallback) {
  try {
    return serviceState(service);
  } catch {
    return fallback;
  }
}

function imageDigest(image) {
  try {
    return read('gcloud', [
      'artifacts', 'docker', 'images', 'describe', image,
      '--project', PROJECT, '--format=value(image_summary.digest)',
    ]);
  } catch {
    return '';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRevision(service, beforeRevision, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = serviceState(service);
    if (last.ready && last.revision && last.revision !== beforeRevision) return last;
    await sleep(5000);
  }
  throw new Error(`${service} did not become ready with a new revision (last=${JSON.stringify(last)})`);
}

export async function fetchCheck(check) {
  const headers = { 'user-agent': 'tenon-release-smoke' };
  if (check.probe) headers['x-tenon-probe'] = check.probe;
  const res = await fetch(check.url, {
    redirect: check.followRedirects ? 'follow' : 'manual',
    headers,
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.text();
  let ok = res.status === check.status;
  let detail = `HTTP ${res.status}`;
  if (ok && check.location) {
    const loc = res.headers.get('location') || '';
    ok = loc.includes(check.location);
    detail += ` location=${loc}`;
  }
  if (ok && check.locationExact !== undefined) {
    const loc = res.headers.get('location') || '';
    ok = loc === check.locationExact;
    detail += ` location=${loc}`;
    if (!ok) detail += ` expected=${check.locationExact}`;
  }
  if (ok && check.noSetCookie) {
    const cookies = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    ok = cookies.length === 0;
    // Names only: never print cookie values.
    detail += cookies.length
      ? ` set-cookie present (${cookies.map((c) => c.split('=')[0].trim()).join(', ')})`
      : ' no set-cookie';
  }
  if (ok && check.json) {
    try {
      const parsed = JSON.parse(body);
      ok = check.json(parsed);
      detail += ok ? ' body ok' : ` body=${body.slice(0, 120)}`;
    } catch {
      ok = false;
      detail += ' body not JSON';
    }
  }
  return { ...check, ok, detail };
}

function rollbackCommand(env, image) {
  const flag = (svc) => `gcloud run services update ${svc} --image ${image} --project ${PROJECT} --region ${REGION}`;
  return `${flag(env.uiService)}, then ${flag(env.apiService)}`;
}

export function smokeChecks(env, routes, { probe = '' } = {}) {
  const flowsChecks = env.flowsBase && env.tasksBase
    ? [
      {
        name: 'flows sign-in handoff',
        url: `${env.flowsBase}/login`,
        status: 303,
        locationExact: `${env.tasksBase}/login?redirect_to=${encodeURIComponent(`${env.flowsBase}/`)}`,
      },
      {
        name: 'flows sign-in no cookie on flows host',
        url: `${env.flowsBase}/login`,
        status: 303,
        noSetCookie: true,
      },
      {
        name: 'flows / redirects to login',
        url: `${env.flowsBase}/`,
        status: 303,
        locationExact: '/login?redirect_to=%2F',
      },
      {
        name: 'tasks /login',
        url: `${env.tasksBase}/login`,
        status: 200,
      },
    ]
    : [];
  const checks = [
    { name: 'api /health', url: `${env.apiBase}/health`, status: 200, json: (b) => b?.ok === true },
    { name: 'anon /api/queue', url: `${env.apiBase}/api/queue`, status: 401 },
    { name: 'ui /', url: `${env.uiBase}/`, status: 200 },
    { name: 'ui /login', url: `${env.uiBase}/login`, status: 200, followRedirects: true },
    { name: 'ui /agents.md', url: `${env.uiBase}/agents.md`, status: 200 },
    ...flowsChecks,
    ...routes.map((r) => ({
      name: `extra ${r.path}`, url: `${env.uiBase}${r.path}`, status: r.status,
    })),
  ];
  return probe ? checks.map((c) => ({ ...c, probe })) : checks;
}

export async function runSmoke(env, routes, smoke, prefix = '', { probe = '' } = {}) {
  let ok = true;
  for (const check of smokeChecks(env, routes, { probe })) {
    let result;
    try {
      result = await fetchCheck(check);
    } catch (err) {
      result = { ...check, ok: false, detail: err.message };
    }
    result.name = `${prefix}${result.name}`;
    smoke.push(result);
    console.log(`${result.ok ? 'OK  ' : 'FAIL'} ${result.name}: ${result.detail}`);
    if (!result.ok) ok = false;
  }
  return ok;
}

async function runSyntheticGate({ repoRoot, env, args, cookie, synthetic }) {
  const script = path.resolve(repoRoot, args.syntheticScript || 'scripts/synthetic-forms.mjs');
  const base = (args.syntheticBase || env.syntheticBase || env.uiBase).replace(/\/+$/, '');
  const workspace = args.syntheticWorkspace;
  synthetic.base = base;
  synthetic.workspace = workspace;
  if (!existsSync(script)) {
    synthetic.status = 'FAIL';
    synthetic.error = `synthetic script not found: ${script}`;
    console.log(`FAIL synthetic forms: ${synthetic.error}`);
    return false;
  }
  const nodeArgs = [script, '--base', base, '--workspace', workspace, '--json'];
  const printable = [process.execPath, ...nodeArgs]
    .map((a) => (/[\s"'`$]/.test(a) ? JSON.stringify(a) : a))
    .join(' ');
  console.log(`$ ${printable}`);
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  let timedOut = false;
  try {
    stdout = execFileSync(process.execPath, nodeArgs, {
      cwd: repoRoot,
      env: {
        ...process.env,
        TENON_SESSION_COOKIE: cookie,
        TENON_API_URL: process.env.TENON_API_URL || env.apiBase,
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 600000,
    });
  } catch (err) {
    exitCode = typeof err.status === 'number' ? err.status : 1;
    stdout = err.stdout ? String(err.stdout) : '';
    stderr = err.stderr ? String(err.stderr) : '';
    timedOut = err.code === 'ETIMEDOUT';
  }
  const parsed = parseSyntheticResult(stdout);
  if (parsed && Array.isArray(parsed.cases)) synthetic.cases = parsed.cases;
  for (const c of synthetic.cases) {
    console.log(`${c.ok ? 'OK  ' : 'FAIL'} synthetic ${c.name}: ${formatSyntheticCase(c)}`);
  }
  if (exitCode !== 0) {
    synthetic.status = 'FAIL';
    if (parsed && parsed.error) synthetic.error = String(parsed.error);
    const failedCases = synthetic.cases.filter((c) => !c.ok).length;
    if (!synthetic.error && failedCases === 0) {
      synthetic.error = timedOut
        ? 'synthetic-forms timed out'
        : (stderr.trim().split('\n').filter(Boolean).pop() || `synthetic-forms exited ${exitCode}`);
    }
    console.log(`FAIL synthetic forms: exit ${exitCode}${synthetic.error ? ` (${synthetic.error})` : ''}`);
    if (!parsed && stderr.trim()) console.error(stderr.trim().slice(0, 2000));
    return false;
  }
  if (parsed && parsed.ok === false) {
    synthetic.status = 'FAIL';
    synthetic.error = 'synthetic-forms reported ok=false';
    console.log('FAIL synthetic forms: reported ok=false');
    return false;
  }
  synthetic.status = 'PASS';
  console.log(`OK   synthetic forms: ${synthetic.cases.length} case(s) passed`);
  return true;
}

function writeRecord({ recordDir, recordDate, envName, env, args, fullSha, shortSha, subject, image, digest, before, after, smoke, synthetic, logErrors, rollbackImage, dryRun, status, notes, preflight }) {
  const file = path.join(recordDir, `${recordDate}-${shortSha}${env.recordSuffix}.md`);
  if (!dryRun && existsSync(file) && !args.forceRecord) {
    throw new Error(`release record already exists: ${file} (pass --force-record to overwrite)`);
  }
  const now = new Date().toISOString();
  const lines = [
    `# Release ${shortSha} — ${subject}`,
    `Date: ${now} · QA: ${args.qaReport ? `\`${args.qaReport}\` (${args.qaVerdict || 'verdict not given'})` : `${envName} (QA gate not enforced)`} · Commit: \`${fullSha}\``,
    `Environment: **${envName}** (\`${env.uiService}\`, \`${env.apiService}\`), project \`${PROJECT}\`, \`${REGION}\``,
    `Image: \`${image}\`${digest ? ` (digest \`${digest}\`)` : ''}`,
    `Revisions: ${env.uiService} \`${before.ui.revision}\` -> \`${after.ui.revision}\`, ${env.apiService} \`${before.api.revision}\` -> \`${after.api.revision}\``,
    `Status: ${status}`,
    `Smoke (${envName}, ${now.slice(11, 16)} UTC):`,
    ...smoke.map((s) => `- ${s.name}: ${s.ok ? 'OK' : 'FAIL'} (${s.detail})`),
    ...syntheticRecordLines(synthetic),
    `- ERROR logs since deploy: ${logErrors === null ? 'not checked' : logErrors}`,
    `Rollback: \`${rollbackImage}\` — \`${rollbackCommand(env, rollbackImage)}\``,
    `Pre-flight: ${preflight}; clean worktree at the commit; rollback image exists.`,
    `Notes / gaps: ${notes || 'none recorded by script — fill in what was not verified.'}`,
    '',
  ];
  if (!dryRun) {
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(file, lines.join('\n'));
    console.log(`record written: ${file}`);
  } else {
    console.log(`[dry-run] would write ${file}`);
  }
  return file;
}

// --- Changelog hook (spec v1 §3) --------------------------------------------
//
// After a successful production deploy only, post one entry to /api/changelog.
// A missing headline (or bullets) files a published:false draft and warns; any
// failure is a warning in the release record's Notes and never changes the
// release exit code. Timeout is 5 seconds.
export const CHANGELOG_PRODUCTS = ['tasks', 'flows', 'crew', 'spaces', 'context', 'landing'];
export const CHANGELOG_TIMEOUT_MS = 5000;

export function buildReleaseChangelogEntry({ args, shortSha, date }) {
  const product = typeof args.changelogProduct === 'string' ? args.changelogProduct.trim() : '';
  if (!product) {
    return { ok: false, reason: 'no --changelog-product given; no entry posted' };
  }
  if (!CHANGELOG_PRODUCTS.includes(product)) {
    return { ok: false, reason: `invalid --changelog-product "${product}"; no entry posted` };
  }
  const headline = typeof args.changelogHeadline === 'string' ? args.changelogHeadline.trim() : '';
  const bullets = (args.changelogBullets || []).map((b) => String(b).trim()).filter(Boolean);
  if (bullets.length > 3) {
    return { ok: false, reason: 'more than 3 --changelog-bullet values; no entry posted' };
  }
  if (headline.length > 80) {
    return { ok: false, reason: '--changelog-headline exceeds 80 characters; no entry posted' };
  }
  if (bullets.some((b) => b.length > 140)) {
    return { ok: false, reason: 'a --changelog-bullet exceeds 140 characters; no entry posted' };
  }
  let link = null;
  if (typeof args.changelogLink === 'string' && args.changelogLink.trim()) {
    try {
      const u = new URL(args.changelogLink.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
      link = args.changelogLink.trim();
    } catch {
      return { ok: false, reason: `invalid --changelog-link "${args.changelogLink}"; no entry posted` };
    }
  }
  const published = headline.length > 0 && bullets.length > 0;
  const entry = {
    id: `${date}-${shortSha}`,
    date,
    product,
    headline,
    bullets,
    link,
    sha: shortSha,
    published,
  };
  const reason = published
    ? null
    : (headline.length === 0
      ? 'missing --changelog-headline; posted a draft'
      : 'missing --changelog-bullet; posted a draft');
  return { ok: true, entry, draft: !published, reason };
}

export async function postReleaseChangelog({
  entry,
  apiBase,
  key,
  timeoutMs = CHANGELOG_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = String(apiBase || '').replace(/\/+$/, '');
  if (!base) return { posted: false, warning: 'changelog: no API base; entry not posted' };
  if (!key) return { posted: false, warning: 'changelog: TENON_CHANGELOG_KEY not set; entry not posted' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${base}/api/changelog`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(entry),
      signal: controller.signal,
    });
    let text = '';
    try { text = await res.text(); } catch { /* body is best-effort detail */ }
    if (res.status === 201 || res.status === 200) {
      return {
        posted: true,
        status: res.status,
        deduped: res.status === 200,
        warning: null,
        entry,
      };
    }
    const detail = text ? `: ${text.slice(0, 200).replace(/\s+/g, ' ')}` : '';
    return {
      posted: false,
      status: res.status,
      warning: `changelog: POST /api/changelog returned ${res.status}${detail}`,
    };
  } catch (err) {
    const aborted = Boolean(err && (err.name === 'AbortError' || controller.signal.aborted));
    return {
      posted: false,
      warning: aborted
        ? `changelog: POST /api/changelog timed out after ${timeoutMs}ms`
        : `changelog: POST /api/changelog failed: ${err && err.message ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function releaseChangelogHook({
  envName,
  failed,
  dryRun,
  args,
  shortSha,
  date,
  apiBase,
  key,
  timeoutMs = CHANGELOG_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (dryRun) return { posted: false, warning: null, skipped: 'dry-run' };
  if (envName !== 'prod') return { posted: false, warning: null, skipped: `${envName} deploy` };
  if (failed) return { posted: false, warning: null, skipped: 'release failed' };
  const built = buildReleaseChangelogEntry({ args, shortSha, date });
  if (!built.ok) return { posted: false, warning: `changelog: ${built.reason}` };
  const result = await postReleaseChangelog({ entry: built.entry, apiBase, key, timeoutMs, fetchImpl });
  if (built.reason) {
    result.warning = result.posted
      ? `changelog: ${built.reason}`
      : `${result.warning} (${built.reason})`;
  }
  result.entry = built.entry;
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  PROJECT = args.project || process.env.TENON_GCP_PROJECT || '';
  if (!PROJECT && !args.help) {
    throw new Error('gate: set --project or TENON_GCP_PROJECT to the target GCP project id');
  }
  if (args.help) {
    console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 30).join('\n'));
    return 0;
  }
  const envName = args.env || 'prod';
  if (!ENVS[envName]) throw new Error(`--env must be prod or staging (got ${envName})`);
  const env = { ...ENVS[envName] };
  if (process.env.TENON_UI_BASE) env.uiBase = process.env.TENON_UI_BASE.replace(/\/+$/, '');
  if (process.env.TENON_API_BASE) env.apiBase = process.env.TENON_API_BASE.replace(/\/+$/, '');
  if (process.env.TENON_SYNTHETIC_BASE) env.syntheticBase = process.env.TENON_SYNTHETIC_BASE.replace(/\/+$/, '');
  if (!args.sha) throw new Error('--sha is required');
  const dryRun = Boolean(args.dryRun);
  const repoRoot = process.cwd();

  // --- gate: commit exists and (for prod) is exactly origin/main ---
  if (env.requireMerged) git(['fetch', 'origin', 'main'], repoRoot);
  const fullSha = git(['rev-parse', '--verify', `${args.sha}^{commit}`], repoRoot);
  const shortSha = fullSha.slice(0, 7);
  let remoteMain = '';
  try {
    remoteMain = git(['ls-remote', 'origin', 'refs/heads/main'], repoRoot).split(/\s+/)[0];
  } catch {
    if (env.requireMerged) throw new Error('gate: could not read origin/main from the remote');
  }
  if (env.requireMerged && remoteMain !== fullSha) {
    throw new Error(`gate: ${shortSha} is not origin/main (${remoteMain.slice(0, 7)}); Jess must merge first or pass --env staging`);
  }
  if (git(['status', '--porcelain'], repoRoot)) {
    throw new Error('gate: working tree has local edits; run from a clean checkout (the script creates its own worktree at the sha)');
  }

  // --- gate: QA verdict (prod) ---
  if (env.requireQa) {
    if (!args.qaReport) throw new Error('gate: --qa-report is required for prod');
    if (!QA_VERDICTS.includes(args.qaVerdict)) {
      throw new Error(`gate: --qa-verdict must be one of: ${QA_VERDICTS.join(', ')}`);
    }
    const reportPath = path.resolve(repoRoot, args.qaReport);
    if (!existsSync(reportPath)) throw new Error(`gate: QA report not found: ${reportPath}`);
    const reportText = readFileSync(reportPath, 'utf8');
    checkQaVerdict(reportText, args.qaVerdict);
    if (!qaReportCoversCommit(reportText, fullSha, repoRoot)) {
      throw new Error(`gate: QA report does not cover ${shortSha} (no Commit or Retest line matching the release or a commit it merged)`);
    }
  }
  const routes = validateRoutes(args.routes);
  const preflight = fullSha === remoteMain
    ? 'merged sha equals origin/main'
    : (env.requireMerged ? 'merged sha does not equal origin/main' : 'not origin/main (staging only)');

  // --- gate: post-deploy synthetic workspace + credentials ---
  if (!args.syntheticWorkspace) {
    throw new Error(
      'gate: --synthetic-workspace is required: pass --synthetic-workspace <slug> naming the workspace the form synthetic runs in (no default; see docs/release-automation.md)',
    );
  }
  const synthetic = {
    base: (args.syntheticBase || env.syntheticBase || env.uiBase).replace(/\/+$/, ''),
    workspace: args.syntheticWorkspace,
    status: 'NOT RUN',
    cases: [],
    error: '',
    reason: '',
  };
  let syntheticCookie = '';
  if (dryRun) {
    try {
      syntheticCookie = resolveSyntheticCookie({
        sessionFile: args.syntheticSessionFile,
        cwd: repoRoot,
        envCookie: process.env.TENON_SESSION_COOKIE,
      });
    } catch (err) {
      synthetic.reason = `skipped (dry-run): ${err.message}`;
    }
    synthetic.status = 'SKIPPED';
    if (!syntheticCookie) {
      if (!synthetic.reason) {
        synthetic.reason = 'skipped (dry-run): no TENON_SESSION_COOKIE or --synthetic-session-file';
      }
      console.log(`warning: synthetic forms ${synthetic.reason}`);
    } else {
      synthetic.reason = 'dry-run: not executed (session cookie configured)';
    }
  } else {
    try {
      syntheticCookie = resolveSyntheticCookie({
        sessionFile: args.syntheticSessionFile,
        cwd: repoRoot,
        envCookie: process.env.TENON_SESSION_COOKIE,
      });
    } catch (err) {
      throw new Error(`gate: ${err.message}`);
    }
    if (!syntheticCookie) {
      throw new Error(
        'gate: synthetic forms requires a session cookie: pass --synthetic-session-file <path> or set TENON_SESSION_COOKIE (dedicated smoke Google account session; see docs/release-automation.md)',
      );
    }
    const syntheticScript = path.resolve(repoRoot, args.syntheticScript || 'scripts/synthetic-forms.mjs');
    if (!existsSync(syntheticScript)) {
      throw new Error(`gate: synthetic script not found: ${syntheticScript}`);
    }
  }

  const recordDir = args.recordDir || process.env.TENON_RELEASES_DIR || path.join(homedir(), '.openclaw/workspace/devops/releases');
  const recordDate = new Date().toISOString().slice(0, 10);
  const recordFile = path.join(recordDir, `${recordDate}-${shortSha}${env.recordSuffix}.md`);
  if (!dryRun && existsSync(recordFile) && !args.forceRecord) {
    throw new Error(`release record already exists: ${recordFile} (pass --force-record to overwrite)`);
  }

  const subject = git(['log', '-1', '--format=%s', fullSha], repoRoot);
  const image = `us-west1-docker.pkg.dev/${PROJECT}/${REPO}/${IMAGE_NAME}:${shortSha}`;

  // --- pre-flight: current state + rollback target ---
  const before = { ui: serviceState(env.uiService), api: serviceState(env.apiService) };
  for (const [key, st] of Object.entries(before)) {
    if (!st.revision || !st.image) throw new Error(`pre-flight: ${key} service has no ready revision/image`);
  }
  const rollbackImage = before.ui.image;
  if (before.api.image !== rollbackImage) {
    console.log(`warning: ui rollback image ${before.ui.image} differs from api ${before.api.image}; using ui image`);
  }
  if (!imageDigest(rollbackImage)) throw new Error(`pre-flight: rollback image not found in registry: ${rollbackImage}`);

  console.log(`release ${shortSha} -> ${envName}: ${env.uiService}, ${env.apiService}`);
  console.log(`image: ${image}`);
  console.log(`rollback: ${rollbackImage}`);

  const smoke = [];
  let logErrors = null;
  let status = 'OK';
  let failed = false;
  const rollbackOnFail = !args.noRollbackOnFail;

  if (dryRun) {
    console.log('[dry-run] would: create clean worktree at ' + fullSha);
    console.log(`[dry-run] would: gcloud builds submit --tag ${image} --project ${PROJECT} --region ${REGION} <worktree>`);
    console.log(`[dry-run] would: gcloud run services update ${env.uiService} --image ${image} ...`);
    console.log(`[dry-run] would: gcloud run services update ${env.apiService} --image ${image} ...`);
    console.log(`[dry-run] would smoke: ${env.apiBase}/health, ${env.apiBase}/api/queue (401), ${env.uiBase}/, ${env.uiBase}/login, ${env.uiBase}/agents.md`);
    if (env.flowsBase) {
      console.log(`[dry-run] would smoke flows sign-in handoff: ${env.flowsBase}/login -> ${env.tasksBase}/login, ${env.flowsBase}/ -> /login?redirect_to=%2F, ${env.tasksBase}/login -> 200`);
    }
    for (const r of routes) console.log(`[dry-run] would smoke route: ${r.path} -> ${r.status}`);
    if (syntheticCookie) {
      const syntheticScript = path.resolve(repoRoot, args.syntheticScript || 'scripts/synthetic-forms.mjs');
      console.log(`[dry-run] would run synthetic: ${process.execPath} ${syntheticScript} --base ${synthetic.base} --workspace ${synthetic.workspace} --json`);
    }
    writeRecord({
      recordDir, recordDate,
      envName, env, args, fullSha, shortSha, subject, image, digest: '', before, after: before,
      smoke, synthetic, logErrors, rollbackImage, dryRun: true, status: 'DRY RUN', notes: '', preflight,
    });
    console.log('dry-run complete: no build, update or record written');
    return 0;
  }

  // --- build from a clean worktree at the merged sha ---
  const worktree = mkdtempSync(path.join(tmpdir(), 'tenon-release-'));
  rmSync(worktree, { recursive: true, force: true });
  git(['worktree', 'add', '--detach', worktree, fullSha], repoRoot);
  let buildOk = false;
  let buildError = '';
  try {
    sh('gcloud', [
      'builds', 'submit', '--tag', image,
      '--project', PROJECT, '--region', REGION, worktree,
    ], { stream: true });
    buildOk = true;
  } catch (err) {
    buildError = err.message;
    console.error(`build failed: ${err.message}`);
  } finally {
    try { git(['worktree', 'remove', '--force', worktree], repoRoot); } catch { /* best effort */ }
    rmSync(worktree, { recursive: true, force: true });
  }
  if (!buildOk) {
    const notes = `Release failed: image build failed; no service was updated. ${buildError}`.trim();
    writeRecord({
      recordDir, recordDate, envName, env, args, fullSha, shortSha, subject, image,
      digest: '', before, after: before, smoke, synthetic, logErrors, rollbackImage, dryRun: false,
      status: 'FAILED (build)', notes, preflight,
    });
    console.error(`release FAILED (build). no service was updated; rollback target remains ${rollbackImage}`);
    return 2;
  }
  const digest = imageDigest(image);
  console.log(`built ${image}${digest ? ` (${digest})` : ''}`);

  // --- update both services in place ---
  const deployStart = new Date().toISOString();
  const updatedServices = [];
  try {
    for (const svc of [env.uiService, env.apiService]) {
      sh('gcloud', [
        'run', 'services', 'update', svc, '--image', image,
        '--project', PROJECT, '--region', REGION, '--quiet',
      ]);
      updatedServices.push(svc);
    }
  } catch (err) {
    status = 'FAILED (service update)';
    failed = true;
    console.error(err.message);
  }
  let after;
  if (!failed) {
    try {
      after = {
        ui: await waitForRevision(env.uiService, before.ui.revision),
        api: await waitForRevision(env.apiService, before.api.revision),
      };
    } catch (err) {
      status = 'FAILED (revision not ready)';
      failed = true;
      console.error(err.message);
    }
  }
  if (!after) {
    after = {
      ui: safeServiceState(env.uiService, before.ui),
      api: safeServiceState(env.apiService, before.api),
    };
  }

  // --- smoke ---
  const releaseProbe = `release-${shortSha}`;
  if (!failed) {
    if (!await runSmoke(env, routes, smoke, '', { probe: releaseProbe })) failed = true;
  }

  // --- post-deploy form synthetic (after smoke, before the ERROR-log check) ---
  if (!failed) {
    if (!await runSyntheticGate({ repoRoot, env, args, cookie: syntheticCookie, synthetic })) {
      failed = true;
      status = 'FAILED (synthetic)';
    }
  }

  if (!failed) {
    // Revision logs: no ERROR entries since the deploy started.
    try {
      const filter = [
        'resource.type="cloud_run_revision"',
        `(resource.labels.service_name="${env.uiService}" OR resource.labels.service_name="${env.apiService}")`,
        'severity>=ERROR',
        `timestamp>="${deployStart}"`,
      ].join(' AND ');
      const raw = read('gcloud', [
        'logging', 'read', filter, '--project', PROJECT,
        '--limit=20', '--format=json', '--order=desc',
      ]);
      const entries = JSON.parse(raw || '[]');
      logErrors = entries.length;
      if (logErrors > 0) {
        failed = true;
        console.log(`FAIL error logs since deploy: ${logErrors}`);
      } else {
        console.log('OK   error logs since deploy: 0');
      }
    } catch (err) {
      failed = true;
      console.log(`FAIL could not read logs: ${err.message}`);
      smoke.push({ name: 'ERROR logs since deploy', ok: false, detail: `could not read logs: ${err.message}` });
      logErrors = null;
    }
  }
  if (failed) status = status.startsWith('FAILED') ? status : 'FAILED (smoke)';

  // --- rollback on failure (default; opt out with --no-rollback-on-fail) ---
  let rollbackOk = false;
  let rollbackError = '';
  if (failed && rollbackOnFail) {
    if (updatedServices.length === 0) {
      console.log('no service was updated; rollback not needed');
      rollbackOk = true;
    } else {
      console.log(`rolling back updated services to ${rollbackImage} (default on partial failure; --no-rollback-on-fail disables)`);
      const preRollback = {
        ui: safeServiceState(env.uiService, before.ui),
        api: safeServiceState(env.apiService, before.api),
      };
      try {
        for (const svc of updatedServices) {
          sh('gcloud', [
            'run', 'services', 'update', svc, '--image', rollbackImage,
            '--project', PROJECT, '--region', REGION, '--quiet',
          ]);
        }
        rollbackOk = true;
      } catch (err) {
        rollbackError = err.message;
        console.error(`rollback failed: ${err.message}`);
      }
      if (rollbackOk) {
        // Verify the rolled-back revisions are Ready before trusting them.
        const rolledBack = { ...preRollback };
        try {
          for (const svc of updatedServices) {
            const key = svc === env.uiService ? 'ui' : 'api';
            rolledBack[key] = await waitForRevision(svc, preRollback[key].revision);
          }
          after = rolledBack;
        } catch (err) {
          rollbackOk = false;
          rollbackError = `rolled-back revision not ready: ${err.message}`;
          console.error(`rollback verification failed: ${err.message}`);
        }
      }
      if (rollbackOk) {
        console.log('re-running smoke checks against rolled-back revisions');
        if (!await runSmoke(env, routes, smoke, 'rollback: ', { probe: `${releaseProbe}-rollback` })) {
          rollbackOk = false;
          rollbackError = 'rolled-back smoke checks failed';
          console.error('rollback verification failed: smoke checks failed');
        }
      }
      if (!rollbackOk) {
        after = {
          ui: safeServiceState(env.uiService, before.ui),
          api: safeServiceState(env.apiService, before.api),
        };
      }
    }
    status += updatedServices.length === 0
      ? ' — no service update to roll back'
      : (rollbackOk ? ` — rolled back to ${rollbackImage} (verified)` : ' — rollback FAILED');
  }

  let notes = failed
    ? (updatedServices.length === 0
      ? 'Release failed before any service was updated; rollback not needed'
      : rollbackOk
      ? `Release failed; rolled back automatically to ${rollbackImage}; rolled-back revisions Ready and smoke re-run OK`
      : `Release failed; ${rollbackOnFail ? `automatic rollback failed: ${rollbackError}` : `rollback skipped (--no-rollback-on-fail); rollback command: ${rollbackCommand(env, rollbackImage)}`}`)
    : 'none recorded by script — fill in what was not verified.';
  if (!failed) {
    const changelog = await releaseChangelogHook({
      envName,
      failed,
      dryRun: false,
      args,
      shortSha,
      date: recordDate,
      apiBase: env.apiBase,
      key: process.env.TENON_CHANGELOG_KEY,
    });
    if (changelog.posted) {
      console.log(`changelog: posted ${changelog.entry.id} (HTTP ${changelog.status}${changelog.deduped ? ', deduped' : ''})`);
    }
    if (changelog.warning) {
      console.warn(`warning: ${changelog.warning}`);
      notes = `${notes} Changelog: ${changelog.warning}`;
    }
  }
  writeRecord({
    recordDir, recordDate, envName, env, args, fullSha, shortSha, subject, image, digest,
    before, after, smoke, synthetic, logErrors, rollbackImage, dryRun, status, notes, preflight,
  });

  if (failed) {
    console.error(
      updatedServices.length === 0
        ? `release FAILED. no service was updated; rollback target remains ${rollbackImage}`
        : rollbackOnFail
        ? `release FAILED. ${rollbackOk ? `rolled back to ${rollbackImage} (verified)` : `rollback FAILED: ${rollbackError}`}. rollback command: ${rollbackCommand(env, rollbackImage)}`
        : `release FAILED. rollback skipped (--no-rollback-on-fail). rollback command: ${rollbackCommand(env, rollbackImage)}`,
    );
    return 2;
  }
  console.log(`release ${shortSha} to ${envName} OK`);
  return 0;
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().then((code) => process.exit(code)).catch((err) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
}
