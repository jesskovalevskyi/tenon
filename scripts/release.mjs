#!/usr/bin/env node
// One-command Tenon release for Cloud Run.
//
//   node scripts/release.mjs --sha <merged-sha> \
//     --qa-report <path/to/qa-report.md> --qa-verdict "SHIP"
//
//   node scripts/release.mjs --env staging --sha <sha>   # test the pipeline
//   node scripts/release.mjs --sha <sha> --qa-report ... --dry-run
//
// Gates (prod): the commit must equal origin/main (Jess merged it) and the QA
// report must contain the given SHIP / SHIP WITH KNOWN ISSUES verdict. Staging
// skips both gates so the script itself can be exercised without a QA report.
//
// Steps: pre-flight (clean worktree at the sha, rollback image exists) ->
// build image tagged with the short sha -> update tenon-ui and tenon-api in
// place -> wait for both revisions to be ready -> smoke checks -> write the
// release record to the devops workspace.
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

const PROJECT = 'gen-lang-client-0666974601';
const REGION = 'us-west1';
const REPO = 'tenon';
const IMAGE_NAME = 'tenon';

const ENVS = {
  prod: {
    uiService: 'tenon-ui',
    apiService: 'tenon-api',
    uiBase: 'https://tenon.page',
    apiBase: 'https://api.tenon.page',
    requireMerged: true,
    requireQa: true,
    recordSuffix: '',
  },
  staging: {
    uiService: 'tenon-ui-dev',
    apiService: 'tenon-api-dev',
    uiBase: 'https://tenon-ui-dev-154943889340.us-west1.run.app',
    apiBase: 'https://tenon-api-dev-154943889340.us-west1.run.app',
    requireMerged: false,
    requireQa: false,
    recordSuffix: '-staging',
  },
};

const QA_VERDICTS = ['SHIP', 'SHIP WITH KNOWN ISSUES'];

function parseArgs(argv) {
  const out = { routes: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument: ${a}`);
    const eq = a.indexOf('=');
    const key = (eq === -1 ? a.slice(2) : a.slice(2, eq)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (eq !== -1) {
      out[key] = a.slice(eq + 1);
    } else if (['dryRun', 'rollbackOnFail', 'allowUnmerged', 'help'].includes(key)) {
      out[key] = true;
    } else {
      const v = argv[++i];
      if (v === undefined) throw new Error(`--${key} needs a value`);
      if (key === 'smokeRoute') out.routes.push(v);
      else out[key] = v;
    }
  }
  return out;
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

async function fetchCheck(check) {
  const res = await fetch(check.url, {
    redirect: 'manual',
    headers: { 'user-agent': 'tenon-release-smoke' },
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

function writeRecord({ recordDir, envName, env, args, fullSha, shortSha, subject, image, digest, before, after, smoke, logErrors, rollbackImage, dryRun, status, notes }) {
  const date = new Date().toISOString().slice(0, 10);
  const file = path.join(recordDir, `${date}-${shortSha}${env.recordSuffix}.md`);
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
    `- ERROR logs since deploy: ${logErrors === null ? 'not checked' : logErrors}`,
    `Rollback: \`${rollbackImage}\` — \`${rollbackCommand(env, rollbackImage)}\``,
    `Pre-flight: merged sha ${fullSha === git(['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0] ? 'equals origin/main' : 'not origin/main (staging only)'}; clean worktree at the commit; rollback image exists.`,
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 30).join('\n'));
    return 0;
  }
  const envName = args.env || 'prod';
  const env = ENVS[envName];
  if (!env) throw new Error(`--env must be prod or staging (got ${envName})`);
  if (!args.sha) throw new Error('--sha is required');
  const dryRun = Boolean(args.dryRun);
  const repoRoot = process.cwd();

  // --- gate: commit exists and (for prod) is exactly origin/main ---
  if (env.requireMerged) git(['fetch', 'origin', 'main'], repoRoot);
  const fullSha = git(['rev-parse', '--verify', `${args.sha}^{commit}`], repoRoot);
  const shortSha = fullSha.slice(0, 7);
  if (env.requireMerged) {
    const remoteMain = git(['ls-remote', 'origin', 'refs/heads/main'], repoRoot).split(/\s+/)[0];
    if (remoteMain !== fullSha) {
      throw new Error(`gate: ${shortSha} is not origin/main (${remoteMain.slice(0, 7)}); Jess must merge first or pass --env staging`);
    }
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
    if (!reportText.includes(args.qaVerdict)) {
      throw new Error(`gate: QA report does not contain verdict "${args.qaVerdict}"`);
    }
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

  if (dryRun) {
    console.log('[dry-run] would: create clean worktree at ' + fullSha);
    console.log(`[dry-run] would: gcloud builds submit --tag ${image} --project ${PROJECT} --region ${REGION} <worktree>`);
    console.log(`[dry-run] would: gcloud run services update ${env.uiService} --image ${image} ...`);
    console.log(`[dry-run] would: gcloud run services update ${env.apiService} --image ${image} ...`);
    console.log(`[dry-run] would smoke: ${env.apiBase}/health, ${env.apiBase}/api/queue (401), ${env.uiBase}/, ${env.uiBase}/login, ${env.uiBase}/agents.md`);
    for (const r of args.routes) console.log(`[dry-run] would smoke route: ${r}`);
    writeRecord({
      recordDir: args.recordDir || process.env.TENON_RELEASES_DIR || path.join(homedir(), '.openclaw/workspace/devops/releases'),
      envName, env, args, fullSha, shortSha, subject, image, digest: '', before, after: before,
      smoke, logErrors, rollbackImage, dryRun: true, status: 'DRY RUN', notes: '',
    });
    console.log('dry-run complete: no build, update or record written');
    return 0;
  }

  // --- build from a clean worktree at the merged sha ---
  const worktree = mkdtempSync(path.join(tmpdir(), 'tenon-release-'));
  rmSync(worktree, { recursive: true, force: true });
  git(['worktree', 'add', '--detach', worktree, fullSha], repoRoot);
  let buildOk = false;
  try {
    sh('gcloud', [
      'builds', 'submit', '--tag', image,
      '--project', PROJECT, '--region', REGION, worktree,
    ], { stream: true });
    buildOk = true;
  } finally {
    try { git(['worktree', 'remove', '--force', worktree], repoRoot); } catch { /* best effort */ }
    rmSync(worktree, { recursive: true, force: true });
  }
  if (!buildOk) throw new Error('build failed');
  const digest = imageDigest(image);
  console.log(`built ${image}${digest ? ` (${digest})` : ''}`);

  // --- update both services in place ---
  const deployStart = new Date().toISOString();
  for (const svc of [env.uiService, env.apiService]) {
    sh('gcloud', [
      'run', 'services', 'update', svc, '--image', image,
      '--project', PROJECT, '--region', REGION, '--quiet',
    ]);
  }
  let after;
  try {
    after = {
      ui: await waitForRevision(env.uiService, before.ui.revision),
      api: await waitForRevision(env.apiService, before.api.revision),
    };
  } catch (err) {
    status = 'FAILED (revision not ready)';
    failed = true;
    console.error(err.message);
    after = { ui: serviceState(env.uiService), api: serviceState(env.apiService) };
  }

  // --- smoke ---
  if (!failed) {
    const checks = [
      { name: 'api /health', url: `${env.apiBase}/health`, status: 200, json: (b) => b?.ok === true },
      { name: 'anon /api/queue', url: `${env.apiBase}/api/queue`, status: 401 },
      { name: 'ui /', url: `${env.uiBase}/`, status: 200 },
      { name: 'ui /login', url: `${env.uiBase}/login`, status: 200 },
      { name: 'ui /agents.md', url: `${env.uiBase}/agents.md`, status: 200 },
      ...args.routes.map((r) => {
        const [p, s] = r.split('=');
        return { name: `extra ${p}`, url: `${env.uiBase}${p}`, status: Number(s || 200) };
      }),
    ];
    for (const check of checks) {
      let result;
      try {
        result = await fetchCheck(check);
      } catch (err) {
        result = { ...check, ok: false, detail: err.message };
      }
      smoke.push(result);
      console.log(`${result.ok ? 'OK  ' : 'FAIL'} ${check.name}: ${result.detail}`);
      if (!result.ok) failed = true;
    }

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
      console.log(`warning: could not read logs: ${err.message}`);
      logErrors = null;
    }
  }
  if (failed) status = status.startsWith('FAILED') ? status : 'FAILED (smoke)';

  // --- rollback on failure if requested ---
  if (failed && args.rollbackOnFail) {
    console.log('rolling back both services to ' + rollbackImage);
    for (const svc of [env.uiService, env.apiService]) {
      sh('gcloud', [
        'run', 'services', 'update', svc, '--image', rollbackImage,
        '--project', PROJECT, '--region', REGION, '--quiet',
      ]);
    }
    status += ' — rolled back to ' + rollbackImage;
  }

  const recordDir = args.recordDir || process.env.TENON_RELEASES_DIR || path.join(homedir(), '.openclaw/workspace/devops/releases');
  const notes = failed
    ? `Release failed; ${args.rollbackOnFail ? 'rolled back automatically' : `rollback command: ${rollbackCommand(env, rollbackImage)}`}`
    : 'none recorded by script — fill in what was not verified.';
  writeRecord({
    recordDir, envName, env, args, fullSha, shortSha, subject, image, digest,
    before, after, smoke, logErrors, rollbackImage, dryRun, status, notes,
  });

  if (failed) {
    console.error(`release FAILED. rollback: ${rollbackCommand(env, rollbackImage)}`);
    return 2;
  }
  console.log(`release ${shortSha} to ${envName} OK`);
  return 0;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});
