// Goals-page task table: mobile stacking CSS and data labels for the 390px layout.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-goals-table-mobile-'));
process.env.TASKS_DB = path.join(tmpDir, 'tasks.sqlite');
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.TENON_DEV_INSECURE = '1';
delete process.env.TENON_SURFACE;
delete process.env.TENON_AUTH;
delete process.env.K_SERVICE;
delete process.env.NODE_ENV;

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

async function api(method, pathname, body) {
  const headers = {};
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + pathname, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

test('goals-page task table carries mobile data labels and scoped stacking CSS', async () => {
  const goalRes = await api('POST', '/api/goals', {
    title: 'Mobile table goal',
    outcome: 'Table stays readable at 390px',
  });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goal = goalRes.json.goal;

  const title = 'Long task title that should wrap at word boundaries on a narrow screen';
  const taskRes = await api('POST', '/api/tasks', {
    title,
    goal_id: goal.id,
    owner_agent: 'agent-a',
    needs_by: '2026-12-30T17:00:00Z',
    next_check_at: '2026-12-28T09:00:00Z',
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const task = taskRes.json.task;

  const pageRes = await fetch(`${base}/goals/${goal.id}`);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();

  // Desktop table markup stays intact.
  assert.match(html, /<div class="table-wrap goal-task-wrap"><table class="task-table">/);
  assert.match(
    html,
    /<th>Task<\/th><th>State<\/th><th>Priority<\/th><th>Agent<\/th><th>Needs by<\/th><th>Next check<\/th><th>Updated<\/th>/
  );
  assert.match(html, new RegExp(`id="task-${task.id}"`));
  assert.match(html, new RegExp(`<td class="task-title" data-label="Task">${title}</td>`));
  for (const label of ['State', 'Priority', 'Agent', 'Needs by', 'Next check', 'Updated']) {
    assert.match(html, new RegExp(`<td data-label="${label}">`), `missing data-label for ${label}`);
  }

  // Mobile rules are scoped to the goal table and hidden above the breakpoint.
  const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(html);
  assert.ok(styleMatch, 'expected inline PAGE_CSS');
  const css = styleMatch[1];
  const mediaStart = css.indexOf('@media (max-width: 767px)');
  assert.ok(mediaStart > -1, 'expected 767px breakpoint for goal task table');
  assert.equal(css.indexOf('@media (max-width: 640px)'), -1, 'old 640px breakpoint should be gone');
  const mediaBlock = css.slice(mediaStart, css.indexOf('@media', mediaStart + 10));
  assert.match(mediaBlock, /\.goal-task-wrap\s*\{\s*overflow-x:\s*visible;/);
  assert.match(mediaBlock, /\.goal-task-wrap \.task-table thead\s*\{\s*display:\s*none;/);
  assert.match(mediaBlock, /\.goal-task-wrap \.task-table tr\s*\{[^}]*display:\s*block[^}]*min-height:\s*44px/);
  assert.match(
    mediaBlock,
    /\.goal-task-wrap \.task-table td\.task-title\s*\{[^}]*word-break:\s*normal[^}]*overflow-wrap:\s*break-word/
  );
  assert.match(
    mediaBlock,
    /\.goal-task-wrap \.task-table td\[data-label\]:not\(\.task-title\)\s*\{[^}]*display:\s*inline-flex/
  );
  assert.match(mediaBlock, /content:\s*attr\(data-label\)/);

  // Unscoped desktop table rules are still present.
  assert.match(css, /\.task-table\s*\{\s*width:\s*100%;\s*border-collapse:\s*collapse;/);
  assert.match(css, /\.task-table th\s*\{[^}]*white-space:\s*nowrap;/);
});

test('stacked goals table applies from 641px through 767px and stays a table at 768px', async () => {
  const goalRes = await api('POST', '/api/goals', {
    title: 'Breakpoint goal',
    outcome: 'Stacked rows cover phone landscape widths',
  });
  assert.equal(goalRes.status, 201, goalRes.text);
  const pageRes = await fetch(`${base}/goals/${goalRes.json.goal.id}`);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];

  // Collect every media block that mentions the goal task table.
  const mediaBlocks = [];
  const re = /@media\s*\(([^)]*)\)\s*\{/g;
  let match;
  while ((match = re.exec(css))) {
    const start = match.index + match[0].length;
    let depth = 1;
    let i = start;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    const body = css.slice(start, i - 1);
    if (body.includes('.goal-task-wrap')) {
      mediaBlocks.push({ condition: match[1], body });
    }
  }
  assert.equal(mediaBlocks.length, 1, 'goal task table stacking should live in one media block');
  const [{ condition, body }] = mediaBlocks;
  const maxWidth = Number(/max-width:\s*(\d+)px/.exec(condition)?.[1]);
  assert.equal(maxWidth, 767, 'goal task table stacking must apply at <=767px');
  assert.ok(maxWidth < 768, 'breakpoint must not reach 768px');
  assert.ok(maxWidth >= 667, 'breakpoint must cover 667px landscape phones');
  assert.match(body, /\.goal-task-wrap \.task-table, \.goal-task-wrap \.task-table tbody\s*\{\s*display:\s*block/);
  assert.match(body, /\.goal-task-wrap \.task-table thead\s*\{\s*display:\s*none/);
  // No unscoped rule turns the desktop table into blocks.
  const unscoped = css.slice(0, mediaBlocks.length ? css.indexOf('@media (max-width: 767px)') : css.length);
  assert.doesNotMatch(unscoped, /\.task-table[^}]*display:\s*block/);
});

test('long unbroken owner value can wrap inside its mobile chip', async () => {
  const goalRes = await api('POST', '/api/goals', {
    title: 'Long owner goal',
    outcome: 'Owner chips stay inside the card',
  });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goal = goalRes.json.goal;
  const owner = 'agent_with_a_very_long_unbroken_owner_identifier_0123456789';
  const taskRes = await api('POST', '/api/tasks', {
    title: 'Task with a long unbroken owner',
    goal_id: goal.id,
    owner_agent: owner,
  });
  assert.equal(taskRes.status, 201, taskRes.text);

  const pageRes = await fetch(`${base}/goals/${goal.id}`);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, new RegExp(`<td data-label="Agent"><span class="chip agent-chip">Agent: ${owner}</span></td>`));

  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const mediaStart = css.indexOf('@media (max-width: 767px)');
  const mediaBlock = css.slice(mediaStart, css.indexOf('@media', mediaStart + 10));
  const chipRule = /\.goal-task-wrap \.task-table td\[data-label\]:not\(\.task-title\)\s*\{([^}]*)\}/.exec(mediaBlock);
  assert.ok(chipRule, 'expected mobile chip rule');
  assert.match(chipRule[1], /overflow-wrap:\s*anywhere/, 'chip must shrink long unbroken values');
  assert.match(chipRule[1], /max-width:\s*100%/);
  assert.match(chipRule[1], /white-space:\s*normal/);
});
