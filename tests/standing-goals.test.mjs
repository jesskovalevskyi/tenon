import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isStandingGoalDue } from '../lib/core.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-standing-goals-test-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
delete process.env.NODE_ENV;
delete process.env.K_SERVICE;
delete process.env.TENON_SURFACE;
process.env.TENON_DEV_INSECURE = '1';

const { server, db } = await import('../server.mjs');
if (!server.listening) await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function uniq(prefix) {
  seq += 1;
  return `${prefix}-${seq}-${Date.now()}`;
}

async function api(method, pathname, body) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: payload,
    redirect: 'manual',
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function makeStanding(extra = {}) {
  const r = await api('POST', '/api/goals', {
    title: uniq('Standing goal'),
    outcome: 'Invariant stays true',
    kind: 'standing',
    condition: 'The deployed build is never more than one month behind the latest release.',
    cadence_days: 7,
    ...extra,
  });
  return r;
}

test('due-rule helper: null last_checked_at or last_checked_at + cadence_days <= now', () => {
  const now = new Date('2026-12-29T12:00:00.000Z');
  const base = { kind: 'standing', state: 'active', cadence_days: 7 };
  assert.equal(isStandingGoalDue({ ...base, last_checked_at: null }, now), true);
  assert.equal(isStandingGoalDue({ ...base, last_checked_at: '2026-12-22T12:00:00.000Z' }, now), true, 'exactly due');
  assert.equal(isStandingGoalDue({ ...base, last_checked_at: '2026-12-22T12:00:00.001Z' }, now), false, 'one ms before due');
  assert.equal(isStandingGoalDue({ ...base, last_checked_at: '2026-12-23T12:00:00.000Z' }, now), false);
  assert.equal(isStandingGoalDue({ ...base, state: 'paused', last_checked_at: null }, now), false);
  assert.equal(isStandingGoalDue({ ...base, kind: 'dated', last_checked_at: null }, now), false);
  assert.equal(isStandingGoalDue({ ...base, cadence_days: 0, last_checked_at: null }, now), false);
  assert.equal(isStandingGoalDue({ ...base, cadence_days: 91, last_checked_at: null }, now), false);
  assert.equal(isStandingGoalDue({ ...base, last_checked_at: null }, '2026-12-29T12:00:00.000Z'), true);
});

test('standing goal create: kind/condition/cadence fields, no target_date, last_* null', async () => {
  const r = await makeStanding({
    condition: '  Pre-OpenClaw deployment is never more than one month behind the latest release.  ',
    cadence_days: 7,
  });
  assert.equal(r.status, 201, r.text);
  const g = r.json.goal;
  assert.equal(g.kind, 'standing');
  assert.equal(g.condition, 'Pre-OpenClaw deployment is never more than one month behind the latest release.');
  assert.equal(g.cadence_days, 7);
  assert.equal(g.target_date, null);
  assert.equal(g.last_checked_at, null);
  assert.equal(g.last_result, null);
  assert.equal(g.last_check_note, null);

  const detail = await api('GET', `/api/goals/${g.id}`);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.json.goal.kind, 'standing');
  assert.equal(detail.json.goal.cadence_days, 7);

  const list = await api('GET', '/api/goals');
  const listed = list.json.goals.find((x) => x.id === g.id);
  assert.ok(listed);
  assert.equal(listed.kind, 'standing');
  assert.equal(listed.condition, g.condition);
});

test('dated goals keep current behavior and default kind=dated', async () => {
  const withDate = await api('POST', '/api/goals', {
    title: uniq('Dated goal'),
    outcome: 'Dated outcome',
    target_date: '2027-03-04',
  });
  assert.equal(withDate.status, 201, withDate.text);
  assert.equal(withDate.json.goal.kind, 'dated');
  assert.equal(withDate.json.goal.target_date, '2027-03-04');
  assert.equal(withDate.json.goal.condition, null);
  assert.equal(withDate.json.goal.cadence_days, null);

  const withoutDate = await api('POST', '/api/goals', {
    title: uniq('Dated no target'),
    outcome: 'Dated outcome',
  });
  assert.equal(withoutDate.status, 201, withoutDate.text);
  assert.equal(withoutDate.json.goal.kind, 'dated');
  assert.equal(withoutDate.json.goal.target_date, null);
});

test('standing rejects target_date, missing condition, and cadence outside 1-90', async () => {
  const withTarget = await makeStanding({ target_date: '2027-01-01' });
  assert.equal(withTarget.status, 400, withTarget.text);
  assert.equal(withTarget.json.code, 'target_date_forbidden_for_standing');

  const missingCondition = await api('POST', '/api/goals', {
    title: uniq('No condition'),
    outcome: 'x',
    kind: 'standing',
    cadence_days: 7,
  });
  assert.equal(missingCondition.status, 400, missingCondition.text);
  assert.equal(missingCondition.json.code, 'condition_required');

  const blankCondition = await makeStanding({ condition: '   ' });
  assert.equal(blankCondition.status, 400, blankCondition.text);
  assert.equal(blankCondition.json.code, 'condition_required');

  const longCondition = await makeStanding({ condition: 'c'.repeat(501) });
  assert.equal(longCondition.status, 400, longCondition.text);
  assert.equal(longCondition.json.code, 'condition_too_long');

  const missingCadence = await api('POST', '/api/goals', {
    title: uniq('No cadence'),
    outcome: 'x',
    kind: 'standing',
    condition: 'A testable condition.',
  });
  assert.equal(missingCadence.status, 400, missingCadence.text);
  assert.equal(missingCadence.json.code, 'cadence_days_required');

  for (const cadence of [0, 91, -1, 1.5, '7', true]) {
    const bad = await makeStanding({ cadence_days: cadence });
    assert.equal(bad.status, 400, `cadence ${cadence}: ${bad.text}`);
    assert.equal(bad.json.code, 'cadence_days_invalid');
  }

  const low = await makeStanding({ cadence_days: 1 });
  assert.equal(low.status, 201, low.text);
  const high = await makeStanding({ cadence_days: 90 });
  assert.equal(high.status, 201, high.text);
});

test('kind is validated and immutable; standing fields rejected on dated goals', async () => {
  const badKind = await api('POST', '/api/goals', {
    title: uniq('Bad kind'),
    outcome: 'x',
    kind: 'recurring',
  });
  assert.equal(badKind.status, 400, badKind.text);
  assert.equal(badKind.json.code, 'invalid_kind');

  const datedWithStandingFields = await api('POST', '/api/goals', {
    title: uniq('Dated with condition'),
    outcome: 'x',
    condition: 'Should not be allowed',
    cadence_days: 7,
  });
  assert.equal(datedWithStandingFields.status, 400, datedWithStandingFields.text);
  assert.equal(datedWithStandingFields.json.code, 'standing_fields_forbidden_for_dated');

  const standing = await makeStanding();
  assert.equal(standing.status, 201, standing.text);
  const id = standing.json.goal.id;
  const changeKind = await api('PATCH', `/api/goals/${id}`, { kind: 'dated' });
  assert.equal(changeKind.status, 400, changeKind.text);
  assert.equal(changeKind.json.code, 'kind_immutable');

  const targetOnPatch = await api('PATCH', `/api/goals/${id}`, { target_date: '2027-01-01' });
  assert.equal(targetOnPatch.status, 400, targetOnPatch.text);
  assert.equal(targetOnPatch.json.code, 'target_date_forbidden_for_standing');

  const cadencePatch = await api('PATCH', `/api/goals/${id}`, { cadence_days: 3 });
  assert.equal(cadencePatch.status, 200, cadencePatch.text);
  assert.equal(cadencePatch.json.goal.cadence_days, 3);

  const badCadencePatch = await api('PATCH', `/api/goals/${id}`, { cadence_days: 91 });
  assert.equal(badCadencePatch.status, 400, badCadencePatch.text);
  assert.equal(badCadencePatch.json.code, 'cadence_days_invalid');

  const blankConditionPatch = await api('PATCH', `/api/goals/${id}`, { condition: '  ' });
  assert.equal(blankConditionPatch.status, 400, blankConditionPatch.text);
  assert.equal(blankConditionPatch.json.code, 'condition_required');
});

test('check endpoint records history, caches last_*, and validates result/evidence', async () => {
  const standing = await makeStanding();
  assert.equal(standing.status, 201, standing.text);
  const id = standing.json.goal.id;
  const checkedAt = '2026-12-29T10:00:00.000Z';

  const missingEvidence = await api('POST', `/api/goals/${id}/check`, { result: 'ok' });
  assert.equal(missingEvidence.status, 400, missingEvidence.text);
  assert.equal(missingEvidence.json.code, 'evidence_required');

  for (const evidence of ['', '   ', [], ['   ']]) {
    const bad = await api('POST', `/api/goals/${id}/check`, { result: 'ok', evidence });
    assert.equal(bad.status, 400, `evidence ${JSON.stringify(evidence)}: ${bad.text}`);
    assert.equal(bad.json.code, 'evidence_required');
  }

  for (const evidence of [42, { link: 'x' }, ['ok', 42]]) {
    const bad = await api('POST', `/api/goals/${id}/check`, { result: 'ok', evidence });
    assert.equal(bad.status, 400, `evidence ${JSON.stringify(evidence)}: ${bad.text}`);
    assert.equal(bad.json.code, 'invalid_evidence');
  }

  const missingResult = await api('POST', `/api/goals/${id}/check`, { evidence: 'build 1' });
  assert.equal(missingResult.status, 400, missingResult.text);
  assert.equal(missingResult.json.code, 'invalid_result');

  const badResult = await api('POST', `/api/goals/${id}/check`, { result: 'green', evidence: 'build 1' });
  assert.equal(badResult.status, 400, badResult.text);
  assert.equal(badResult.json.code, 'invalid_result');

  const badCheckedAt = await api('POST', `/api/goals/${id}/check`, {
    result: 'ok', evidence: 'build 1', checked_at: 'not-a-date',
  });
  assert.equal(badCheckedAt.status, 400, badCheckedAt.text);
  assert.equal(badCheckedAt.json.code, 'invalid_checked_at');

  const ok = await api('POST', `/api/goals/${id}/check`, {
    result: 'ok',
    note: 'Deployed build is current.',
    evidence: ['https://example.test/releases/v1.4.2', 'build 2026-12-05'],
    checked_at: checkedAt,
  });
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.json.goal.last_checked_at, checkedAt);
  assert.equal(ok.json.goal.last_result, 'ok');
  assert.equal(ok.json.goal.last_check_note, 'Deployed build is current.');
  assert.equal(ok.json.check.type, 'goal_checked');
  assert.equal(ok.json.check.goal_id, id);
  assert.equal(ok.json.check.data.result, 'ok');
  assert.equal(ok.json.check.data.note, 'Deployed build is current.');
  assert.deepEqual(ok.json.check.data.evidence, ['https://example.test/releases/v1.4.2', 'build 2026-12-05']);
  assert.equal(ok.json.check.data.checked_at, checkedAt);

  const secondAt = '2026-12-30T11:00:00.000Z';
  const atRisk = await api('POST', `/api/goals/${id}/check`, {
    result: 'at_risk',
    evidence: 'build 2026-12-05; release 2026-12-28',
    checked_at: secondAt,
  });
  assert.equal(atRisk.status, 201, atRisk.text);
  assert.equal(atRisk.json.goal.last_checked_at, secondAt);
  assert.equal(atRisk.json.goal.last_result, 'at_risk');
  assert.equal(atRisk.json.goal.last_check_note, null);
  assert.deepEqual(atRisk.json.check.data.evidence, ['build 2026-12-05; release 2026-12-28']);

  const detail = await api('GET', `/api/goals/${id}`);
  assert.equal(detail.status, 200, detail.text);
  const checks = detail.json.history.filter((e) => e.type === 'goal_checked');
  assert.equal(checks.length, 2);
  assert.equal(checks[0].data.result, 'at_risk', 'newest first');
  assert.equal(checks[1].data.result, 'ok');
  assert.equal(checks[1].data.note, 'Deployed build is current.');

  const readOnlyPatch = await api('PATCH', `/api/goals/${id}`, { last_result: 'broken' });
  assert.equal(readOnlyPatch.status, 400, readOnlyPatch.text);
  assert.equal(readOnlyPatch.json.code, 'check_fields_read_only');
});

test('check endpoint rejects dated goals and all three results are accepted', async () => {
  const dated = await api('POST', '/api/goals', {
    title: uniq('Dated for check'),
    outcome: 'x',
  });
  assert.equal(dated.status, 201, dated.text);
  const notStanding = await api('POST', `/api/goals/${dated.json.goal.id}/check`, {
    result: 'ok', evidence: 'x',
  });
  assert.equal(notStanding.status, 400, notStanding.text);
  assert.equal(notStanding.json.code, 'not_standing_goal');

  const standing = await makeStanding();
  assert.equal(standing.status, 201, standing.text);
  const id = standing.json.goal.id;
  for (const result of ['ok', 'at_risk', 'broken']) {
    const r = await api('POST', `/api/goals/${id}/check`, { result, evidence: `evidence-${result}` });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.goal.last_result, result);
  }
});
