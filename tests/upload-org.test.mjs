import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PUBLIC_AGENT_IDS,
  EXCLUDED_AGENT_IDS,
  buildPayloadFromOpenclaw,
} from '../scripts/upload-org.mjs';
import {
  buildPublicOrg,
  redactDeep,
  findDenylistHits,
} from '../lib/workforce-public.mjs';
import { createSqliteWorkforceStore } from '../lib/workforce-store-sqlite.mjs';

const scriptPath = fileURLToPath(new URL('../scripts/upload-org.mjs', import.meta.url));
const repoRoot = path.resolve(path.dirname(scriptPath), '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-org-test-'));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeFixture({ longAgent = null, prose = '' } = {}) {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'fixture-'));
  const workspaceRoot = path.join(root, 'workspace');
  const entries = {};
  for (const id of [...PUBLIC_AGENT_IDS, ...EXCLUDED_AGENT_IDS]) {
    const dir = path.join(workspaceRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'IDENTITY.md'), `# IDENTITY.md\n\n- **Name:** Name-${id}\n- **Role:** Role ${id}\n`);
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `# SOUL.md\n\nSoul of ${id}.\n`);
    const body = id === longAgent
      ? 'x'.repeat(16001)
      : `# AGENTS.md\n\nProgram for ${id}. ${id === 'jess' ? prose : ''}\n`;
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), body);
    entries[id] = {
      name: `${id} - Title ${id}`,
      identity: { name: `${id} - Title ${id}` },
      model: { primary: 'test/model-1' },
    };
  }
  const configPath = path.join(root, 'openclaw.json');
  fs.writeFileSync(configPath, JSON.stringify({
    agents: { defaults: { model: { primary: 'test/default-model' } }, entries },
  }, null, 2));
  return { root, workspaceRoot, configPath };
}

test('buildPayloadFromOpenclaw builds the 14-agent org with teams, seats, reporting edges and prompt headers', () => {
  const fx = makeFixture();
  const payload = buildPayloadFromOpenclaw({ configPath: fx.configPath, workspaceRoot: fx.workspaceRoot });
  assert.equal(payload.format, 'tenon-workforce-export');
  assert.equal(payload.org.name, 'Tenon Crew');
  assert.equal(payload.teams.length, 6);
  assert.equal(payload.positions.length, 14);
  assert.equal(payload.employees.length, 14);
  assert.equal(payload.reporting_edges.length, 13);
  assert.deepEqual(payload.employees.map((e) => e.agent_handle).sort(), [...PUBLIC_AGENT_IDS].sort());
  for (const excluded of EXCLUDED_AGENT_IDS) {
    assert.ok(!payload.employees.some((e) => e.agent_handle === excluded), `excluded agent ${excluded} must not be included`);
  }
  assert.deepEqual(payload.teams.map((t) => t.name).sort(), ['Engineering', 'Leadership', 'Operations', 'Product', 'Quality', 'Research']);

  const managerOf = Object.fromEntries(payload.employees.map((e) => [e.agent_handle, e.reports_to_employee_id]));
  assert.equal(managerOf.jess, null);
  assert.equal(managerOf.pm, 'emp_jess');
  assert.equal(managerOf.developer, 'emp_jess');
  assert.equal(managerOf.qa, 'emp_jess');
  assert.equal(managerOf.researcher, 'emp_jess');
  assert.equal(managerOf.people, 'emp_jess');
  assert.equal(managerOf.designer, 'emp_pm');
  assert.equal(managerOf.frontend, 'emp_developer');
  assert.equal(managerOf.devops, 'emp_developer');
  assert.equal(managerOf['cloud-architect'], 'emp_developer');
  assert.equal(managerOf.security, 'emp_developer');
  assert.equal(managerOf.writer, 'emp_researcher');
  assert.equal(managerOf.legal, 'emp_people');
  assert.equal(managerOf.cpa, 'emp_people');

  const jess = payload.employees.find((e) => e.agent_handle === 'jess');
  assert.equal(jess.display_name, 'Name-jess');
  assert.equal(jess.title, 'Title jess');
  assert.equal(jess.model, 'test/model-1');
  assert.ok(jess.instructions.startsWith('# IDENTITY.md\n\n# IDENTITY.md'));
  assert.ok(jess.instructions.includes('# SOUL.md\n\n# SOUL.md'));
  assert.ok(jess.instructions.includes('# AGENTS.md\n\n# AGENTS.md'));
  assert.ok(jess.instructions.indexOf('# IDENTITY.md') < jess.instructions.indexOf('# SOUL.md'));
  assert.ok(jess.instructions.indexOf('# SOUL.md') < jess.instructions.indexOf('# AGENTS.md'));
});

test('upload redaction removes emails, paths, tokens, project ids and surnames from prompts', () => {
  const prose = [
    'Mail jess@kovalevskyi.com, path /home/node/.openclaw/bin/gog, IP 192.168.1.125.',
    'Keys sk-abcdefghijklmnop ghp_abcdefghijkl xoxb-1234567890 tnn_abcdefghijkl wfe_abcdefghijkl.',
    'Project gen-lang-client-0666974601, number 154943889340, repo jesskovalevskyi/tenon.',
    'Write reports/<task-id>.md; Risk-based review.',
  ].join('\n');
  const fx = makeFixture({ prose });
  const payload = redactDeep(buildPayloadFromOpenclaw({ configPath: fx.configPath, workspaceRoot: fx.workspaceRoot }));
  const jess = payload.employees.find((e) => e.agent_handle === 'jess');
  assert.ok(jess.instructions.includes('[redacted-email]'));
  assert.ok(jess.instructions.includes('[openclaw-path]'));
  assert.ok(jess.instructions.includes('[private-ip]'));
  assert.ok(jess.instructions.includes('[redacted-token]'));
  assert.ok(jess.instructions.includes('[redacted-project]'));
  assert.ok(jess.instructions.includes('task_id'));
  assert.ok(jess.instructions.includes('risk based'));
  assert.deepEqual(findDenylistHits(JSON.stringify(payload)), []);
  const envelope = redactDeep(buildPublicOrg({
    slug: 'crew-test',
    org: payload.org,
    teams: payload.teams,
    positions: payload.positions,
    employees: payload.employees,
    edges: payload.reporting_edges,
  }));
  assert.deepEqual(findDenylistHits(envelope), []);
});

test('over-16k prompts are rejected, never truncated', () => {
  const fx = makeFixture({ longAgent: 'jess' });
  assert.throws(
    () => buildPayloadFromOpenclaw({ configPath: fx.configPath, workspaceRoot: fx.workspaceRoot }),
    /exceeding the 16000 char limit/
  );
});

test('upload-org CLI imports the crew into SQLite, publishes the slug, and fails closed on denylist hits', async () => {
  const fx = makeFixture();
  const dbPath = path.join(fx.root, 'workforce.sqlite');
  const out = execFileSync(process.execPath, [
    scriptPath,
    '--store', 'sqlite',
    '--db', dbPath,
    '--workspace', 'wf_default',
    '--mode', 'replace',
    '--from-openclaw',
    '--openclaw-config', fx.configPath,
    '--workspace-root', fx.workspaceRoot,
    '--public-slug', 'crew-test',
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.match(out, /employees=14/);
  assert.match(out, /reporting_edges=13/);
  assert.match(out, /denylist: clean/);
  assert.match(out, /published slug=crew-test/);

  const store = createSqliteWorkforceStore({ dbPath });
  await store.init();
  const wf = store.forWorkspace('wf_default');
  const chart = await wf.getChart();
  assert.deepEqual(chart.counts, { teams: 6, positions: 14, employees: 14, reporting_edges: 13 });
  const employees = await wf.listEmployees();
  assert.ok(employees.every((e) => typeof e.instructions === 'string' && e.instructions.length > 0));
  assert.equal((await wf.getOrg()).name, 'Tenon Crew');
  const pub = await store.getPublication('wf_default');
  assert.equal(pub.slug, 'crew-test');
  assert.equal((await store.getPublicOrgBySlug('crew-test')).workspace_id, 'wf_default');
  await store.close();

  // Idempotent re-run replaces the org and keeps one publication.
  const rerun = execFileSync(process.execPath, [
    scriptPath,
    '--store', 'sqlite',
    '--db', dbPath,
    '--workspace', 'wf_default',
    '--mode', 'replace',
    '--from-openclaw',
    '--openclaw-config', fx.configPath,
    '--workspace-root', fx.workspaceRoot,
    '--public-slug', 'crew-test',
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.match(rerun, /employees=14/);
  const store2 = createSqliteWorkforceStore({ dbPath });
  await store2.init();
  assert.equal((await store2.forWorkspace('wf_default').getChart()).counts.employees, 14);
  assert.equal((await store2.listPublicOrgs()).length, 1);
  await store2.close();

  // Dry-run writes nothing.
  const dryDb = path.join(fx.root, 'dry.sqlite');
  const dry = execFileSync(process.execPath, [
    scriptPath,
    '--store', 'sqlite',
    '--db', dryDb,
    '--workspace', 'wf_default',
    '--mode', 'replace',
    '--from-openclaw',
    '--openclaw-config', fx.configPath,
    '--workspace-root', fx.workspaceRoot,
    '--public-slug', 'crew-test',
    '--dry-run',
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.match(dry, /dry-run: no store writes/);
  assert.equal(fs.existsSync(dryDb), false);

  // A non-token-shaped denylist hit in a --file payload fails closed with non-zero exit.
  const badPayload = {
    format: 'tenon-workforce-export',
    format_version: 1,
    org: { name: 'Bad Co', timezone: 'UTC', currency: 'USD' },
    teams: [{ id: 't1', name: 'Team', slug: 'team' }],
    positions: [],
    employees: [{ id: 'e1', display_name: 'Bad', team_id: 't1', instructions: 'This leaves xoxb- in the payload.' }],
    reporting_edges: [],
  };
  const badFile = path.join(fx.root, 'bad.json');
  fs.writeFileSync(badFile, JSON.stringify(badPayload));
  const bad = spawnSync(process.execPath, [
    scriptPath, '--store', 'sqlite', '--db', path.join(fx.root, 'bad.sqlite'),
    '--workspace', 'wf_default', '--mode', 'replace', '--file', badFile,
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /denylist/i);

  // --file input is also redacted before storage.
  const filePayload = {
    format: 'tenon-workforce-export',
    format_version: 1,
    org: { name: 'File Co', timezone: 'UTC', currency: 'USD' },
    teams: [{ id: 't1', name: 'Team', slug: 'team' }],
    positions: [],
    employees: [{ id: 'e1', display_name: 'File Agent', team_id: 't1', instructions: 'Email jane@example.com at /home/node/x.' }],
    reporting_edges: [],
  };
  const filePath = path.join(fx.root, 'good.json');
  fs.writeFileSync(filePath, JSON.stringify(filePayload));
  const fileDb = path.join(fx.root, 'file.sqlite');
  execFileSync(process.execPath, [
    scriptPath, '--store', 'sqlite', '--db', fileDb,
    '--workspace', 'wf_default', '--mode', 'replace', '--file', filePath,
  ], { cwd: repoRoot, encoding: 'utf8' });
  const store3 = createSqliteWorkforceStore({ dbPath: fileDb });
  await store3.init();
  const imported = (await store3.forWorkspace('wf_default').listEmployees())[0];
  assert.ok(imported.instructions.includes('[redacted-email]'));
  assert.ok(imported.instructions.includes('[openclaw-path]'));
  assert.deepEqual(findDenylistHits(imported.instructions), []);
  await store3.close();
});
