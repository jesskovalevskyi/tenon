import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import {
  HttpSession,
  addTaskFormFields,
  answerRecordedInHtml,
  buildMultipartBody,
  extractCsrf,
  extractFormAction,
  extractHiddenInput,
  extractSlugFromLocation,
  extractTaskIdFromLocation,
  findActionItemIdByHeadline,
  firstFailure,
  formatFailure,
  hasEmptyFilePart,
  isHttpErrorStatus,
  main,
  parseArgs,
  parseAutoSubmitForm,
  parseCookieEnv,
  parseLocationQuery,
  responseFailure,
  runSynthetic,
  SyntheticFailure,
  taskExistsInHtml,
} from '../scripts/synthetic-forms.mjs';

test('parseArgs: base/workspace/dry-run and unknown options', () => {
  const args = parseArgs(['--base', 'https://tasks.tenon.page', '--workspace', 'main', '--dry-run']);
  assert.equal(args.base, 'https://tasks.tenon.page');
  assert.equal(args.workspace, 'main');
  assert.equal(args.dryRun, true);

  const eq = parseArgs(['--base=https://x.test', '--http']);
  assert.equal(eq.base, 'https://x.test');
  assert.equal(eq.http, true);

  assert.throws(() => parseArgs(['--dryrun']), /unknown option/);
  assert.throws(() => parseArgs(['--base']), /needs a value/);
  assert.throws(() => parseArgs(['positional']), /unexpected argument/);
  assert.throws(() => parseArgs(['--dry-run=1']), /does not take a value/);
});

test('CLI requires an explicit smoke workspace and refuses main/jess without --allow-nonsmoke', async () => {
  async function runCli(argv, env = {}) {
    const logs = [];
    const errors = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (line) => logs.push(String(line));
    console.error = (line) => errors.push(String(line));
    try {
      const code = await main(argv, env);
      return { code, logs, errors };
    } finally {
      console.log = origLog;
      console.error = origError;
    }
  }

  // Missing workspace (neither flag nor env) is a configuration error.
  const missing = await runCli(['--dry-run'], {});
  assert.equal(missing.code, 2);
  assert.match(missing.errors.join('\n'), /--workspace \(or TENON_SYNTHETIC_WORKSPACE\) is required/);

  // main via flag or env is refused.
  const mainFlag = await runCli(['--workspace', 'main', '--dry-run'], {});
  assert.equal(mainFlag.code, 2);
  assert.match(mainFlag.errors.join('\n'), /refusing to run in workspace "main"/);

  const mainEnv = await runCli(['--dry-run'], { TENON_WORKSPACE: 'main' });
  assert.equal(mainEnv.code, 2);
  assert.match(mainEnv.errors.join('\n'), /refusing to run in workspace "main"/);

  // jess is refused too.
  const jess = await runCli(['--workspace', 'jess', '--dry-run'], {});
  assert.equal(jess.code, 2);
  assert.match(jess.errors.join('\n'), /refusing to run in workspace "jess"/);

  // A dedicated smoke workspace is accepted (dry-run, no session needed).
  const smoke = await runCli(['--workspace', 'smoke', '--dry-run'], {});
  assert.equal(smoke.code, 0);
  assert.match(smoke.logs.join('\n'), /DRY RUN .*workspace=smoke/);

  // TENON_SYNTHETIC_WORKSPACE also satisfies the requirement.
  const smokeEnv = await runCli(['--dry-run'], { TENON_SYNTHETIC_WORKSPACE: 'smoke' });
  assert.equal(smokeEnv.code, 0);
  assert.match(smokeEnv.logs.join('\n'), /DRY RUN .*workspace=smoke/);

  // Legacy TENON_WORKSPACE still works, but main via it is refused.
  const legacyEnv = await runCli(['--dry-run'], { TENON_WORKSPACE: 'smoke' });
  assert.equal(legacyEnv.code, 0);
  assert.match(legacyEnv.logs.join('\n'), /DRY RUN .*workspace=smoke/);

  const syntheticMainEnv = await runCli(['--dry-run'], { TENON_SYNTHETIC_WORKSPACE: 'main' });
  assert.equal(syntheticMainEnv.code, 2);
  assert.match(syntheticMainEnv.errors.join('\n'), /refusing to run in workspace "main"/);

  // --allow-nonsmoke is the explicit override for main.
  const allowed = await runCli(['--workspace', 'main', '--dry-run', '--allow-nonsmoke'], {});
  assert.equal(allowed.code, 0);
  assert.match(allowed.logs.join('\n'), /DRY RUN .*workspace=main/);
});

test('status classification: 2xx/3xx pass, 4xx/5xx and network errors fail', () => {
  assert.equal(isHttpErrorStatus(200), false);
  assert.equal(isHttpErrorStatus(303), false);
  assert.equal(isHttpErrorStatus(399), false);
  assert.equal(isHttpErrorStatus(400), true);
  assert.equal(isHttpErrorStatus(500), true);
  assert.equal(isHttpErrorStatus(0), true);

  assert.equal(responseFailure({ method: 'GET', url: 'https://x.test/a', status: 200 }), null);
  assert.equal(responseFailure({ method: 'POST', url: 'https://x.test/a', status: 303 }), null);

  const failure = responseFailure({
    method: 'post',
    url: 'https://x.test/w/main/goals/goal_1/tasks?x=1',
    status: 400,
    requestId: 'req_abc',
  }, 'add task');
  assert.deepEqual(failure, {
    method: 'POST',
    path: '/w/main/goals/goal_1/tasks?x=1',
    status: 400,
    requestId: 'req_abc',
    detail: 'add task',
  });
  assert.equal(
    formatFailure(failure),
    'POST /w/main/goals/goal_1/tasks?x=1 -> 400 request-id=req_abc — add task',
  );
});

test('firstFailure returns the first 4xx/5xx response in a redirect chain', () => {
  const chain = [
    { method: 'POST', url: 'https://x.test/a', status: 303 },
    { method: 'GET', url: 'https://x.test/b', status: 200 },
    { method: 'GET', url: 'https://x.test/c', status: 404, requestId: 'req_404' },
  ];
  const failure = firstFailure(chain, 'final redirect');
  assert.equal(failure.status, 404);
  assert.equal(failure.path, '/c');
  assert.equal(failure.requestId, 'req_404');
  assert.equal(firstFailure(chain.slice(0, 2)), null);
});

test('multipart body includes the empty attachments file part exactly as Chrome sends it', () => {
  const fields = addTaskFormFields({ csrf: 'csrf123', title: 'Synthetic title' });
  const built = buildMultipartBody(fields, { boundary: 'BOUNDARY' });
  const text = built.body.toString('utf8');

  assert.equal(built.contentType, 'multipart/form-data; boundary=BOUNDARY');
  assert.ok(text.includes('Content-Disposition: form-data; name="_csrf"\r\n\r\ncsrf123\r\n'));
  assert.ok(text.includes('Content-Disposition: form-data; name="title"\r\n\r\nSynthetic title\r\n'));
  assert.ok(text.includes(
    'Content-Disposition: form-data; name="attachments"; filename=""\r\n'
    + 'Content-Type: application/octet-stream\r\n\r\n\r\n--BOUNDARY--',
  ));
  assert.equal(hasEmptyFilePart(built.body, 'attachments'), true);
  assert.equal(hasEmptyFilePart(built.body, 'other'), false);

  const noFile = buildMultipartBody({ title: 'x' }, { boundary: 'B', emptyFileField: '' });
  assert.equal(hasEmptyFilePart(noFile.body, 'attachments'), false);
});

test('HTML helpers: csrf, hidden input, form action, SSO auto-submit, action item id', () => {
  const html = `
    <form method="post" action="/w/main/goals/goal_1/tasks" class="add-task-form">
      <input type="hidden" name="_csrf" value="tok_1">
      <input type="text" name="title" value="">
    </form>
    <form id="public-crew-import-form" method="post" action="/w/public/import">
      <input type="hidden" name="_csrf" value="tok_2">
      <input type="hidden" name="_idempotency_key" value="imp_1">
    </form>
    <div class="inline-item" id="item-act_42">
      <div class="headline">Synthetic answer smoke</div>
      <form method="post" action="/w/main/ui/action-items/act_42/answer" class="action-form">
        <textarea name="answer"></textarea>
      </form>
    </div>
  `;
  assert.equal(extractCsrf(html), 'tok_1');
  assert.equal(extractHiddenInput(html, '_idempotency_key'), 'imp_1');
  assert.equal(extractFormAction(html, 'public-crew-import-form'), '/w/public/import');
  assert.equal(findActionItemIdByHeadline(html, 'Synthetic answer smoke'), 'act_42');
  assert.equal(findActionItemIdByHeadline(html, 'missing headline'), '');
  assert.equal(taskExistsInHtml('<div id="progress-task-tsk_1"></div>', 'tsk_1'), true);
  assert.equal(taskExistsInHtml('<div id="task-tsk_1"></div>', 'tsk_1'), true);
  assert.equal(taskExistsInHtml('<div id="task-tsk_2"></div>', 'tsk_1'), false);
  assert.equal(
    answerRecordedInHtml('<div id="closed-act_1"><div>Answered: yes</div></div>', 'act_1', 'yes'),
    true,
  );
  assert.equal(
    answerRecordedInHtml('<div id="closed-act_1"><div>Answered: no</div></div>', 'act_1', 'yes'),
    false,
  );

  const sso = parseAutoSubmitForm(`
    <form id="spaces-sso-form" method="post" action="https://spaces.tenon.page/auth/sso">
      <input type="hidden" name="token" value="sp1.token">
      <input type="hidden" name="redirect_to" value="/w/public">
    </form>
  `);
  assert.deepEqual(sso, {
    id: 'spaces-sso-form',
    action: 'https://spaces.tenon.page/auth/sso',
    method: 'POST',
    fields: { token: 'sp1.token', redirect_to: '/w/public' },
  });
  assert.equal(parseAutoSubmitForm('<form id="other"></form>'), null);
});

test('redirect Location parsing resolves relative URLs and extracts task/slug', () => {
  const taskResp = {
    url: 'https://tasks.tenon.page/w/main/goals/goal_1/tasks',
    headers: { location: '/w/main/goals/goal_1?flash=task_created&task=tsk_abc' },
  };
  const parsed = parseLocationQuery(taskResp);
  assert.equal(parsed.url.pathname, '/w/main/goals/goal_1');
  assert.equal(parsed.query.get('flash'), 'task_created');
  assert.equal(extractTaskIdFromLocation(taskResp), 'tsk_abc');

  const importResp = {
    url: 'https://spaces.tenon.page/w/public/import',
    headers: { location: 'https://tasks.tenon.page/w/synthetic-crew-1?flash=crew_imported' },
  };
  assert.equal(extractSlugFromLocation(importResp), 'synthetic-crew-1');
});

test('parseCookieEnv and HttpSession accept a bare cookie value with the default name', () => {
  assert.deepEqual(parseCookieEnv('bare-value', '__Host-tenon_session'), {
    name: '__Host-tenon_session',
    value: 'bare-value',
  });
  assert.deepEqual(parseCookieEnv('custom=value; other=x', '__Host-tenon_session'), {
    name: 'custom',
    value: 'value',
  });

  const bare = new HttpSession({
    base: 'https://tasks.tenon.page',
    cookie: 'dummy',
    spacesCookie: 'spaces-dummy',
  });
  assert.equal(bare.cookieHeaderFor('https://tasks.tenon.page/w/main'), '__Host-tenon_session=dummy');
  assert.equal(bare.cookieHeaderFor('https://spaces.tenon.page/w/public'), '__Host-spaces_session=spaces-dummy');

  const named = new HttpSession({
    base: 'https://tasks.tenon.page',
    cookie: '__Host-tenon_session=explicit',
  });
  assert.equal(named.cookieHeaderFor('https://tasks.tenon.page/w/main'), '__Host-tenon_session=explicit');
});

// --- end-to-end HTTP transport against a tiny mock server -----------------

function page({ tasks = [], items = [], answered = null, flash = '' } = {}) {
  const taskHtml = tasks.map((t) => `<div class="card task-item" id="progress-task-${t}"></div>`).join('');
  const openItems = items.map((it) => `
    <div class="inline-item" id="item-${it.id}">
      <div class="headline">${it.headline}</div>
      <form method="post" action="/w/main/ui/action-items/${it.id}/answer" class="action-form">
        <input type="hidden" name="_csrf" value="csrf123">
        <input type="hidden" name="return" value="/w/main/goals/goal_1">
        <textarea name="answer"></textarea>
        <button type="submit">Send answer</button>
      </form>
    </div>`).join('');
  const closed = answered
    ? `<div class="card closed-item" id="closed-${answered.id}">
         <div class="headline">${answered.headline}</div>
         <div class="closed-meta">Answered: ${answered.answer}</div>
       </div>`
    : '';
  const banner = flash ? `<div class="banner ok flash">${flash}</div>` : '';
  return `<!doctype html><html><body>
    <div class="product-toggle">Products</div>
    ${banner}
    <a href="/w/main/goals/goal_1">Goal</a>
    <form method="post" action="/w/main/goals/goal_1/tasks" class="add-task-form" enctype="multipart/form-data">
      <input type="hidden" name="_csrf" value="csrf123">
      <input type="text" name="title" value="">
      <input type="text" name="headline" value="">
      <textarea name="question"></textarea>
      <select name="kind"><option value="decision">decision</option><option value="info">info</option></select>
      <input type="file" name="attachments" multiple>
      <button type="submit">Add task</button>
    </form>
    ${taskHtml}${openItems}${closed}
  </body></html>`;
}

function startMock({ failAddTask = false, failFinalGoal = false, failImportFinal = false } = {}) {
  const state = {
    tasks: [],
    items: [],
    answered: null,
    postedBodies: [],
    probes: [],
    imported: false,
    apiCalls: [],
    failAddTask,
    failFinalGoal,
    failImportFinal,
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const text = body.toString('utf8');
    const pathname = url.pathname;
    state.probes.push({
      method: req.method,
      path: pathname,
      probe: req.headers['x-tenon-probe'] || '',
    });

    if (req.method === 'GET' && pathname === '/w/main') {
      const flash = url.searchParams.get('flash') === 'crew_imported'
        ? 'Crew imported into your workspace.'
        : '';
      if (state.failImportFinal && url.searchParams.get('flash') === 'crew_imported') {
        res.writeHead(404, { 'content-type': 'text/html', 'x-request-id': 'req_import_404' });
        res.end('<h1>Not found</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page({ tasks: state.tasks, items: state.items, answered: state.answered, flash }));
      return;
    }
    if (req.method === 'GET' && pathname === '/w/main/goals/goal_1') {
      const flash = url.searchParams.get('flash') || '';
      if (state.failFinalGoal && url.searchParams.get('flash') === 'task_created') {
        res.writeHead(404, { 'content-type': 'text/html', 'x-request-id': 'req_final_404' });
        res.end('<h1>Not found</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page({
        tasks: state.tasks,
        items: state.items,
        answered: state.answered,
        flash: flash === 'answered_text' ? 'Answer sent' : flash,
      }));
      return;
    }
    if (req.method === 'POST' && pathname === '/w/main/goals/goal_1/tasks') {
      state.postedBodies.push({ path: pathname, contentType: req.headers['content-type'], text });
      const isTextOnly = /name="title"\r\n\r\nsynthetic add-task/.test(text);
      if (state.failAddTask && isTextOnly) {
        res.writeHead(400, { 'content-type': 'text/html', 'x-request-id': 'req_bad_add' });
        res.end('<h1>Bad request</h1>');
        return;
      }
      const headlineMatch = /name="headline"\r\n\r\n([^\r]*)/.exec(text);
      const headline = headlineMatch ? headlineMatch[1] : '';
      const blocked = headline.startsWith('Synthetic answer smoke');
      const taskId = blocked ? 'tsk_2' : 'tsk_1';
      state.tasks.push(taskId);
      if (blocked) {
        state.items.push({ id: 'act_1', headline });
      }
      res.writeHead(303, {
        location: `/w/main/goals/goal_1?flash=task_created&task=${taskId}`,
        'x-request-id': `req_${taskId}`,
      });
      res.end();
      return;
    }
    if (req.method === 'POST' && pathname === '/w/main/ui/action-items/act_1/answer') {
      state.postedBodies.push({ path: pathname, contentType: req.headers['content-type'], text });
      const params = new URLSearchParams(text);
      state.answered = { id: 'act_1', headline: 'Synthetic answer smoke', answer: params.get('answer') };
      state.items = [];
      res.writeHead(303, {
        location: '/w/main/goals/goal_1?flash=answered_text&item=act_1',
        'x-request-id': 'req_answer',
      });
      res.end();
      return;
    }
    if (req.method === 'GET' && pathname === '/w/public') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><body>
        <form method="post" action="/w/public/import" id="public-crew-import-form">
          <input type="hidden" name="_csrf" value="csrf123">
          <input type="hidden" name="_idempotency_key" value="imp_1">
          <select name="target_workspace_id"><option value="">Create a new workspace</option></select>
          <input name="name" value="My Crew">
          <button type="submit">Import this crew</button>
        </form>
      </body></html>`);
      return;
    }
    if (req.method === 'POST' && pathname === '/w/public/import') {
      state.postedBodies.push({ path: pathname, contentType: req.headers['content-type'], text });
      state.imported = true;
      res.writeHead(303, {
        location: '/w/main?flash=crew_imported',
        'x-request-id': 'req_import',
      });
      res.end();
      return;
    }
    if (req.method === 'POST' && pathname.startsWith('/api/tasks/')) {
      const id = decodeURIComponent(pathname.split('/')[3] || '');
      state.apiCalls.push(id);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  return { server, state };
}

test('runSynthetic passes end-to-end over HTTP and sends the empty attachments file part', async () => {
  const { server, state } = startMock();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = new HttpSession({ base, cookie: '__Host-tenon_session=dummy', csrf: '' });
  try {
    const logs = [];
    const result = await runSynthetic({
      session,
      workspace: 'main',
      goal: '',
      keep: true,
      log: (line) => logs.push(line),
    });
    assert.equal(result.ok, true, logs.join('\n'));
    assert.equal(result.cases.length, 3);
    assert.ok(result.cases.every((c) => c.ok));

    const addTask = state.postedBodies.find((b) => b.path === '/w/main/goals/goal_1/tasks');
    assert.ok(addTask, 'add-task POST was sent');
    assert.match(addTask.contentType, /^multipart\/form-data; boundary=/);
    assert.ok(addTask.text.includes('Content-Disposition: form-data; name="attachments"; filename=""'));
    assert.ok(addTask.text.includes('Content-Type: application/octet-stream\r\n\r\n\r\n--'));
    assert.equal(hasEmptyFilePart(addTask.text, 'attachments'), true);
    assert.equal(state.answered.answer.startsWith('Synthetic answer'), true);
    assert.equal(state.imported, true);

    const probeFor = (method, path) => state.probes
      .filter((p) => p.method === method && p.path === path)
      .map((p) => p.probe);
    assert.ok(state.probes.every((p) => p.probe), 'every synthetic request carries a probe label');
    assert.ok(probeFor('GET', '/w/main').includes('smoke-preflight'));
    assert.ok(probeFor('POST', '/w/main/goals/goal_1/tasks').includes('smoke-add-task'));
    assert.ok(probeFor('POST', '/w/main/goals/goal_1/tasks').includes('smoke-answer-action-item'));
    assert.ok(probeFor('POST', '/w/main/ui/action-items/act_1/answer').includes('smoke-answer-action-item'));
    assert.ok(probeFor('POST', '/w/public/import').includes('smoke-public-crew-import'));
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('HttpSession does not duplicate the probe header when the caller passes X-Tenon-Probe', async () => {
  const { server, state } = startMock();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = new HttpSession({ base, cookie: '__Host-tenon_session=dummy', csrf: '', probe: 'smoke-preflight' });
  try {
    await session.fetchManual('GET', `${base}/w/main`, { headers: { 'X-Tenon-Probe': 'smoke-add-task' } });
    assert.equal(state.probes.length, 1);
    assert.equal(state.probes[0].probe, 'smoke-add-task');
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('runSynthetic fails on a 4xx and reports method/path/status/request-id', async () => {
  const { server } = startMock({ failAddTask: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = new HttpSession({ base, cookie: '__Host-tenon_session=dummy', csrf: '' });
  try {
    const logs = [];
    const result = await runSynthetic({
      session,
      workspace: 'main',
      goal: '',
      keep: true,
      log: (line) => logs.push(line),
    });
    assert.equal(result.ok, false);
    const failedA = result.cases.find((c) => c.name.startsWith('a '));
    assert.equal(failedA.ok, false);
    assert.equal(failedA.failure.method, 'POST');
    assert.equal(failedA.failure.path, '/w/main/goals/goal_1/tasks');
    assert.equal(failedA.failure.status, 400);
    assert.equal(failedA.failure.requestId, 'req_bad_add');
    assert.ok(logs.some((l) => l.includes('FAIL a add-task text-only: POST /w/main/goals/goal_1/tasks -> 400 request-id=req_bad_add')));
    // Case b/c still run and pass; the overall verdict is still fail.
    assert.equal(result.cases.find((c) => c.name.startsWith('b ')).ok, true);
    assert.equal(result.cases.find((c) => c.name.startsWith('c ')).ok, true);
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('runSynthetic fails when the final redirect lands on a 4xx', async () => {
  const { server } = startMock({ failFinalGoal: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = new HttpSession({ base, cookie: '__Host-tenon_session=dummy', csrf: '' });
  try {
    const result = await runSynthetic({
      session,
      workspace: 'main',
      goal: '',
      keep: true,
      log: () => {},
    });
    assert.equal(result.ok, false);
    const failedA = result.cases.find((c) => c.name.startsWith('a '));
    assert.equal(failedA.ok, false);
    assert.equal(failedA.failure.method, 'GET');
    assert.equal(failedA.failure.path, '/w/main/goals/goal_1?flash=task_created&task=tsk_1');
    assert.equal(failedA.failure.status, 404);
    assert.equal(failedA.failure.requestId, 'req_final_404');
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('cleanup still runs when a later assertion fails after a 303', async () => {
  const { server, state } = startMock({ failFinalGoal: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = new HttpSession({ base, cookie: '__Host-tenon_session=dummy', csrf: '' });
  try {
    const logs = [];
    const result = await runSynthetic({
      session,
      workspace: 'main',
      goal: '',
      keep: false,
      apiUrl: base,
      apiKey: 'test-key',
      log: (line) => logs.push(line),
    });
    assert.equal(result.ok, false);
    const failedA = result.cases.find((c) => c.name.startsWith('a '));
    assert.equal(failedA.ok, false);
    // The task id came from the 303 even though the follow-up page was a 404.
    assert.ok(result.taskIds.includes('tsk_1'), `taskIds=${result.taskIds.join(',')}`);
    assert.ok(state.apiCalls.includes('tsk_1'), `apiCalls=${state.apiCalls.join(',')}`);
    assert.ok(logs.some((l) => l.includes('cleanup: dropped task tsk_1')));
    const cleanupProbe = state.probes.find((p) => p.path === '/api/tasks/tsk_1/transition');
    assert.ok(cleanupProbe, 'cleanup API call recorded');
    assert.equal(cleanupProbe.probe, 'smoke-cleanup');
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('imported workspace slug is recorded from the 303 even when the final page fails', async () => {
  const { server, state } = startMock({ failImportFinal: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = new HttpSession({ base, cookie: '__Host-tenon_session=dummy', csrf: '' });
  try {
    const logs = [];
    const result = await runSynthetic({
      session,
      workspace: 'main',
      goal: '',
      keep: false,
      apiUrl: base,
      apiKey: 'test-key',
      log: (line) => logs.push(line),
    });
    assert.equal(result.ok, false);
    const failedC = result.cases.find((c) => c.name.startsWith('c '));
    assert.equal(failedC.ok, false);
    assert.equal(failedC.failure.status, 404);
    assert.equal(result.importedSlug, 'main');
    assert.ok(logs.some((l) => l.includes('cleanup: could not archive workspace main'))
      || logs.some((l) => l.includes('cleanup: archived workspace main')),
    `logs=${logs.join('\n')}`);
    assert.equal(state.imported, true);
  } finally {
    server.closeAllConnections?.();
    server.close();
    await once(server, 'close');
  }
});

test('dry-run performs no mutations', async () => {
  const calls = [];
  const session = {
    base: 'https://tasks.tenon.page',
    async preflight() {
      return { goalId: 'goal_1', goalUrl: 'https://tasks.tenon.page/w/main/goals/goal_1' };
    },
    async addTaskTextOnly() { calls.push('a'); },
    async createSmokeActionItem() { calls.push('b'); },
    async answerActionItem() { calls.push('b2'); },
    async importPublicCrew() { calls.push('c'); },
  };
  const logs = [];
  const result = await runSynthetic({
    session, workspace: 'main', dryRun: true, log: (l) => logs.push(l),
  });
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.deepEqual(calls, []);
  assert.ok(logs.some((l) => l.startsWith('DRY RUN')));
  assert.ok(logs.some((l) => l.includes('No form was submitted.')));
});
