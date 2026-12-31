// Shared hosted-UI assertions for Work log / Next work. Used by both the SQLite
// auth suite and the Firestore emulator auth suite so both stores cover the same
// ordering, filtering, completion-time, bump, CSRF and membership rules.

const T0 = '2026-12-01T09:00:00.000Z';

function rowHtml(assert, html, id) {
  const start = html.indexOf(`id="next-${id}"`);
  assert.ok(start >= 0, `expected row for ${id}`);
  const next = html.indexOf('<div class="card next-work-item"', start + 1);
  return html.slice(start, next === -1 ? undefined : next);
}

function taskFields(extra) {
  return {
    title: 'Task', outcome: null, acceptance: null, state: 'scheduled', project: null,
    goal_id: null, owner_agent: null, next_check_at: null, condition: null,
    timeout_at: null, needs_by: null, links: '[]', last_checked_at: null, created_by: 'seed',
    ...extra,
  };
}

export function registerWorkLogSuite({
  test, assert, req, loginCookie, store, csrfFrom,
  wsId = 'ws_acme', slug = 'acme', ownerEmail = 'alice@example.com',
}) {
  const base = `/w/${slug}`;
  let ready = null;

  async function setup() {
    if (ready) return ready;
    ready = (async () => {
      if (!(await store.resolveWorkspace(wsId))) {
        await store.createWorkspace({
          id: wsId, name: 'Acme', slug, ownerEmail, createdBy: 'cli', now: new Date().toISOString(),
        });
      }
      const ws = store.forWorkspace(wsId);
      await ws.createGoal({
        id: 'goal_alpha', title: 'Alpha launch', outcome: 'Ship alpha', status_note: null,
        next_steps: null, state: 'active', owner_agent: 'agent-a', target_date: null,
        actor: 'seed', now: T0,
      });
      await ws.createGoal({
        id: 'goal_beta', title: 'Beta polish', outcome: 'Polish beta', status_note: null,
        next_steps: null, state: 'active', owner_agent: 'agent-b', target_date: null,
        actor: 'seed', now: T0,
      });

      const createTask = async (id, fields, at = T0) => {
        await ws.createTask({ id, fields: taskFields(fields), actor: 'seed', now: at });
      };
      const finish = async (id, at) => {
        await ws.transitionTask(id, {
          target: 'done', actor: 'agent-a', reason: 'shipped', evidence: 'artifact verified', now: at,
        });
      };

      await createTask('tsk_done_early', {
        title: 'Done early', goal_id: 'goal_alpha', owner_agent: 'agent-a', next_check_at: T0,
      });
      await finish('tsk_done_early', '2026-12-20T10:00:00.000Z');

      await createTask('tsk_done_later', {
        title: 'Done later', goal_id: 'goal_beta', owner_agent: 'agent-b', next_check_at: T0,
      });
      await finish('tsk_done_later', '2026-12-21T09:00:00.000Z');

      await createTask('tsk_done_same_day', {
        title: 'Done same day', goal_id: 'goal_alpha', owner_agent: 'agent-c', next_check_at: T0,
      });
      await finish('tsk_done_same_day', '2026-12-21T15:00:00.000Z');

      await createTask('tsk_next_later', {
        title: 'Next later', goal_id: 'goal_alpha', owner_agent: 'agent-a',
        next_check_at: '2030-01-03T10:00:00.000Z', needs_by: '2030-01-10T10:00:00.000Z',
      });
      await createTask('tsk_next_sooner', {
        title: 'Next sooner', goal_id: 'goal_beta', owner_agent: 'agent-b',
        state: 'waiting_on_condition', next_check_at: '2030-01-02T10:00:00.000Z',
        needs_by: '2030-01-09T10:00:00.000Z', condition: '{"text":"waiting on CI"}',
      });
      await createTask('tsk_next_alpha_second', {
        title: 'Next alpha second', goal_id: 'goal_alpha', owner_agent: 'agent-c',
        next_check_at: '2030-01-04T10:00:00.000Z',
      });
      await createTask('tsk_blocked', {
        title: 'Blocked task', goal_id: 'goal_alpha', owner_agent: 'agent-a',
        next_check_at: '2030-01-01T10:00:00.000Z',
      });
      await ws.createActionItem('tsk_blocked', {
        id: 'act_blocked', headline: 'Need a decision', question: 'Which?', context: null,
        options: '[]', kind: 'info', recommendation: null, needs_by: null, if_missed: null,
        amount: null, links: '[]', dedupeKey: null, queue_task_id: null, source: 'seed',
        actor: 'seed', now: T0,
      });

      await createTask('tsk_decisions', {
        title: 'Decision task', goal_id: 'goal_alpha', owner_agent: 'agent-a',
        next_check_at: '2030-01-01T10:00:00.000Z',
      });
      await ws.createActionItem('tsk_decisions', {
        id: 'act_decisions_overdue', headline: 'Pick the release date',
        question: 'When should we ship?', context: 'One line of context.',
        options: JSON.stringify([
          { key: 'friday', label: 'Friday', recommended: true },
          { key: 'monday', label: 'Monday' },
        ]),
        kind: 'decision', recommendation: 'Friday', needs_by: '2020-01-01T00:00:00.000Z',
        if_missed: 'Ship without a date', amount: null, links: '[]', dedupeKey: null,
        queue_task_id: null, source: 'seed', actor: 'seed', now: T0,
      });

      const cookie = await loginCookie(ownerEmail);
      assert.ok(cookie, 'owner login produced a session cookie');
      return { ws, cookie };
    })();
    return ready;
  }

  test('hosted work log: auth, nav, day grouping, done time, goal filter, empty state', async () => {
    await setup();
    const anon = await req('GET', `${base}/work-log`);
    assert.equal(anon.status, 303);
    assert.match(anon.location, /^\/login\?redirect_to=/);

    const { cookie } = await setup();
    const page = await req('GET', `${base}/work-log`, { cookie });
    assert.equal(page.status, 200, page.text);
    assert.match(page.text, /<h1>Work log<\/h1>/);
    assert.match(page.text, new RegExp(`href="${base}/work-log"`));
    assert.match(page.text, new RegExp(`href="${base}/next-work"`));
    assert.match(page.text, new RegExp(`<a href="${base}/work-log" aria-current="page">Work log</a>`));
    assert.match(page.text, /<details class="overflow-menu">/);
    assert.match(page.text, /<a href="\/agents\.md">Agent docs<\/a>/);
    assert.match(page.text, /Dec 21, 2026/);
    assert.match(page.text, /Dec 20, 2026/);
    assert.match(page.text, /Dec 21 15:00 UTC/);
    assert.match(page.text, /Dec 21 09:00 UTC/);
    assert.match(page.text, /Dec 20 10:00 UTC/);
    assert.match(page.text, /Alpha launch/);
    assert.match(page.text, /Beta polish/);
    assert.match(page.text, /agent-c/);

    const sameDay = page.text.indexOf('Done same day');
    const later = page.text.indexOf('Done later');
    const early = page.text.indexOf('Done early');
    assert.ok(sameDay > 0 && later > 0 && early > 0, 'all done tasks render');
    assert.ok(sameDay < later && later < early, 'most recent completion first');
    assert.ok(page.text.indexOf('Dec 21, 2026') < page.text.indexOf('Dec 20, 2026'));

    const alpha = await req('GET', `${base}/work-log?goal=goal_alpha`, { cookie });
    assert.equal(alpha.status, 200);
    assert.match(alpha.text, /Done same day/);
    assert.match(alpha.text, /Done early/);
    assert.doesNotMatch(alpha.text, /Done later/);
    assert.match(alpha.text, /class="goal-chip active" href="\/w\/acme\/work-log\?goal=goal_alpha"/);

    const none = await req('GET', `${base}/work-log?goal=goal_missing`, { cookie });
    assert.equal(none.status, 200);
    assert.match(none.text, /No completed tasks for this goal\./);
  });

  test('hosted next work: ordering, fields, goal filter, excludes blocked/done', async () => {
    await setup();
    const { cookie } = await setup();
    const page = await req('GET', `${base}/next-work`, { cookie });
    assert.equal(page.status, 200, page.text);
    assert.match(page.text, /<h1>Next work<\/h1>/);
    assert.match(page.text, new RegExp(`<a href="${base}/next-work" aria-current="page">Next work</a>`));
    assert.match(page.text, /Do it now/);
    assert.match(page.text, /Jan 2 10:00 UTC/);
    assert.match(page.text, /Jan 3 10:00 UTC/);
    assert.match(page.text, /Jan 10 10:00 UTC/);
    assert.match(page.text, /agent-b/);
    assert.match(page.text, /Beta polish/);
    assert.doesNotMatch(page.text, /Blocked task/);
    assert.doesNotMatch(page.text, /Done same day/);

    const sooner = page.text.indexOf('Next sooner');
    const later = page.text.indexOf('Next later');
    const alphaSecond = page.text.indexOf('Next alpha second');
    assert.ok(sooner > 0 && later > 0 && alphaSecond > 0);
    assert.ok(sooner < later && later < alphaSecond, 'soonest next_check_at first');

    const alpha = await req('GET', `${base}/next-work?goal=goal_alpha`, { cookie });
    assert.equal(alpha.status, 200);
    assert.match(alpha.text, /Next later/);
    assert.match(alpha.text, /Next alpha second/);
    assert.doesNotMatch(alpha.text, /Next sooner/);

    const none = await req('GET', `${base}/next-work?goal=goal_missing`, { cookie });
    assert.equal(none.status, 200);
    assert.match(none.text, /Nothing scheduled or waiting for this goal\./);
  });

  test('hosted Do it now: CSRF, same-origin, bump event, ordering change, flash', async () => {
    await setup();
    const { ws, cookie } = await setup();
    const before = await ws.getTaskRow('tsk_next_later');
    assert.equal(before.next_check_at, '2030-01-03T10:00:00.000Z');

    const page = await req('GET', `${base}/next-work?goal=goal_alpha`, { cookie });
    assert.equal(page.status, 200);
    const csrf = csrfFrom(page.text);
    assert.match(page.text, /action="\/w\/acme\/ui\/tasks\/tsk_next_later\/bump"/);
    assert.match(page.text, /name="goal" value="goal_alpha"/);

    const noCsrf = await req('POST', `${base}/ui/tasks/tsk_next_later/bump`, {
      cookie, form: { goal: 'goal_alpha' },
    });
    assert.equal(noCsrf.status, 403);

    const badCsrf = await req('POST', `${base}/ui/tasks/tsk_next_later/bump`, {
      cookie, form: { _csrf: 'wrong', goal: 'goal_alpha' },
    });
    assert.equal(badCsrf.status, 403);

    const crossOrigin = await req('POST', `${base}/ui/tasks/tsk_next_later/bump`, {
      cookie,
      headers: { origin: 'https://evil.example' },
      form: { _csrf: csrf, goal: 'goal_alpha' },
    });
    assert.equal(crossOrigin.status, 403);

    const anon = await req('POST', `${base}/ui/tasks/tsk_next_later/bump`, {
      form: { goal: 'goal_alpha' },
    });
    assert.equal(anon.status, 401);

    const beforeBump = Date.now();
    const ok = await req('POST', `${base}/ui/tasks/tsk_next_later/bump`, {
      cookie, form: { _csrf: csrf, goal: 'goal_alpha' },
    });
    assert.equal(ok.status, 303, ok.text);
    assert.equal(ok.location, `${base}/next-work?flash=bumped&task=tsk_next_later&goal=goal_alpha`);

    const after = await ws.getTaskRow('tsk_next_later');
    const bumpedMs = Date.parse(after.next_check_at);
    assert.ok(Number.isFinite(bumpedMs), 'next_check_at is an ISO timestamp');
    assert.ok(bumpedMs >= beforeBump - 5000 && bumpedMs <= Date.now() + 5000, 'next_check_at is now');
    assert.ok(after.next_check_at < before.next_check_at, 'bump moves next_check_at earlier');

    const events = await ws.listTaskEvents({ taskId: 'tsk_next_later', type: 'bumped', limit: 10 });
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'bumped');
    const data = JSON.parse(events[0].data);
    assert.equal(data.previous_next_check_at, '2030-01-03T10:00:00.000Z');
    assert.equal(data.next_check_at, after.next_check_at);

    const afterPage = await req('GET', `${base}/next-work?goal=goal_alpha&flash=bumped&task=tsk_next_later`, { cookie });
    assert.equal(afterPage.status, 200);
    assert.match(afterPage.text, /Bumped to now: Next later/);
    const later = afterPage.text.indexOf('Next later');
    const alphaSecond = afterPage.text.indexOf('Next alpha second');
    assert.ok(later > 0 && alphaSecond > 0 && later < alphaSecond, 'bumped row moves to the top');

    const queuedRow = rowHtml(assert, afterPage.text, 'tsk_next_later');
    assert.match(queuedRow, /Queued for the agent's next check-in/);
    assert.match(queuedRow, /next check: due now/);
    assert.match(queuedRow, new RegExp(`goal: <a href="${base}/goals/goal_alpha">Alpha launch</a>`));
    assert.match(queuedRow, /Agent: agent-a/);
    assert.match(queuedRow, /needs by: Jan 10 10:00 UTC/);
    assert.match(queuedRow, new RegExp(`href="${base}/goals/goal_alpha#progress-task-tsk_next_later"`));
    assert.doesNotMatch(queuedRow, new RegExp(`action="${base}/ui/tasks/tsk_next_later/bump"`));
    assert.doesNotMatch(queuedRow, /Do it now/);

    const futureRow = rowHtml(assert, afterPage.text, 'tsk_next_alpha_second');
    assert.match(futureRow, /next check: Jan 4 10:00 UTC/);
    assert.match(futureRow, /Do it now/);
    assert.match(futureRow, new RegExp(`action="${base}/ui/tasks/tsk_next_alpha_second/bump"`));

    const reload = await req('GET', `${base}/next-work?goal=goal_alpha&flash=bumped&task=tsk_next_later`, { cookie });
    assert.equal(reload.status, 200);
    const reloadRow = rowHtml(assert, reload.text, 'tsk_next_later');
    assert.match(reloadRow, /Queued for the agent's next check-in/);
    assert.match(reloadRow, /next check: due now/);
    assert.doesNotMatch(reloadRow, new RegExp(`action="${base}/ui/tasks/tsk_next_later/bump"`));
    assert.doesNotMatch(reloadRow, /Do it now/);
  });

  test('hosted decisions tab: nav order, active state, queue item fields and answer controls', async () => {
    await setup();
    const { cookie } = await setup();

    const page = await req('GET', `${base}/decisions`, { cookie });
    assert.equal(page.status, 200, page.text);
    assert.match(page.text, /<h1>Decisions<\/h1>/);

    const navStart = page.text.indexOf('<nav class="site-tabs"');
    const navEnd = page.text.indexOf('</nav>', navStart);
    const nav = page.text.slice(navStart, navEnd);
    const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(hrefs.slice(0, 4), [
      `${base}/`, `${base}/decisions`, `${base}/work-log`, `${base}/next-work`,
    ]);
    assert.match(nav, new RegExp(`<a href="${base}/decisions" aria-current="page">Decisions(?:<span class="nav-badge">\\d+</span>)?</a>`));
    assert.doesNotMatch(nav, new RegExp(`<a href="${base}/" aria-current="page">Goals</a>`));

    assert.match(page.text, /id="item-act_decisions_overdue"/);
    assert.match(page.text, /Pick the release date/);
    assert.match(page.text, /task: Decision task/);
    assert.match(page.text, /Due 2020-01-01 00:00 UTC/);
    assert.match(page.text, /class="badge overdue-badge">Overdue<\/span>/);
    assert.match(page.text, new RegExp(`/w/${slug}/ui/action-items/act_decisions_overdue/answer`));
    assert.match(page.text, /name="option" value="friday"/);
    assert.match(page.text, new RegExp(`name="return" value="${base}/decisions"`));
    assert.match(page.text, /Other answer…/);

    // Goals is the goals list now, with a compact link to Decisions instead of the full queue.
    const goals = await req('GET', `${base}/`, { cookie });
    assert.equal(goals.status, 200, goals.text);
    assert.match(goals.text, new RegExp(`href="${base}/decisions"`));
    assert.match(goals.text, /2 open items waiting on you/);
    assert.doesNotMatch(goals.text, /id="item-act_decisions_overdue"/);
    assert.doesNotMatch(goals.text, new RegExp(`/w/${slug}/ui/action-items/act_decisions_overdue/answer`));

    // Answering from Decisions returns to the Decisions tab with a flash and removes the item.
    const csrf = csrfFrom(page.text);
    const answered = await req('POST', `${base}/ui/action-items/act_decisions_overdue/answer`, {
      cookie,
      form: { _csrf: csrf, option: 'friday', return: `${base}/decisions` },
    });
    assert.equal(answered.status, 303, answered.text);
    assert.equal(answered.location, `${base}/decisions?flash=answered&item=act_decisions_overdue`);
    const after = await req('GET', answered.location, { cookie });
    assert.equal(after.status, 200, after.text);
    assert.match(after.text, /Answered: Pick the release date — Friday/);
    assert.doesNotMatch(after.text, /id="item-act_decisions_overdue"/);
  });

  test('hosted work log / next work: membership only, member allowed, non-member 404', async () => {
    await setup();
    const { ws } = await setup();

    // Non-member Carol has her own workspace but no membership in Acme.
    await store.createWorkspace({
      id: 'ws_carol', name: 'Carol Co', slug: 'carolco', ownerEmail: 'carol@example.com',
      createdBy: 'cli', now: new Date().toISOString(),
    });
    const carolCookie = await loginCookie('carol@example.com');
    assert.ok(carolCookie);
    const carolWorkLog = await req('GET', `${base}/work-log`, { cookie: carolCookie });
    assert.equal(carolWorkLog.status, 404);
    const carolNext = await req('GET', `${base}/next-work`, { cookie: carolCookie });
    assert.equal(carolNext.status, 404);
    const carolBump = await req('POST', `${base}/ui/tasks/tsk_next_alpha_second/bump`, {
      cookie: carolCookie, form: { goal: 'goal_alpha' },
    });
    assert.equal(carolBump.status, 404);
    const unchanged = await ws.getTaskRow('tsk_next_alpha_second');
    assert.equal(unchanged.next_check_at, '2030-01-04T10:00:00.000Z');

    // Member Dave is invited to Acme and can view and bump.
    await store.createInvite(wsId, {
      id: 'inv_dave', email: 'dave@example.com', role: 'member', invitedBy: 'alice',
      now: new Date().toISOString(),
    });
    const daveCookie = await loginCookie('dave@example.com');
    assert.ok(daveCookie);
    const davePage = await req('GET', `${base}/next-work`, { cookie: daveCookie });
    assert.equal(davePage.status, 200, davePage.text);
    const csrf = csrfFrom(davePage.text);
    const daveBump = await req('POST', `${base}/ui/tasks/tsk_next_alpha_second/bump`, {
      cookie: daveCookie, form: { _csrf: csrf, goal: 'goal_alpha' },
    });
    assert.equal(daveBump.status, 303, daveBump.text);
    const bumped = await ws.getTaskRow('tsk_next_alpha_second');
    assert.ok(Date.parse(bumped.next_check_at) > Date.parse('2026-01-01T00:00:00.000Z'));
  });
}
