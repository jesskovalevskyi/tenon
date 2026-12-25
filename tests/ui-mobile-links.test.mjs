// Mobile overflow CSS + URL linkification for cards and action items.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkify } from '../lib/core.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenon-ui-mobile-links-'));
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

test('linkify wraps http(s) URLs in safe new-tab anchors and keeps text plain', () => {
  const html = linkify('See https://example.com/docs?a=1&b=2 now');
  assert.equal(
    html,
    'See <a href="https://example.com/docs?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">https://example.com/docs?a=1&amp;b=2</a> now'
  );
  assert.equal(linkify(null), '');
  assert.equal(linkify(''), '');
  assert.equal(linkify('ftp://example.com and example.com'), 'ftp://example.com and example.com');
});

test('linkify trims trailing punctuation but keeps balanced URL parentheses', () => {
  assert.equal(
    linkify('Read https://example.com/path.'),
    'Read <a href="https://example.com/path" target="_blank" rel="noopener noreferrer">https://example.com/path</a>.'
  );
  assert.equal(
    linkify('(https://example.com/a)'),
    '(<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>)'
  );
  assert.equal(
    linkify('https://example.com/a, and https://example.com/b!'),
    '<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">https://example.com/a</a>, and <a href="https://example.com/b" target="_blank" rel="noopener noreferrer">https://example.com/b</a>!'
  );
  assert.equal(
    linkify('https://en.wikipedia.org/wiki/Foo_(bar)'),
    '<a href="https://en.wikipedia.org/wiki/Foo_(bar)" target="_blank" rel="noopener noreferrer">https://en.wikipedia.org/wiki/Foo_(bar)</a>'
  );
});

test('linkify escapes HTML before linking and never creates nested links', () => {
  const html = linkify('<img src=x onerror=alert(1)> 5 < 6 & https://example.com/?a=1&b=2');
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('5 &lt; 6 &amp;'));
  assert.ok(html.includes('href="https://example.com/?a=1&amp;b=2"'));
  assert.ok(!html.includes('<script'));

  const injected = linkify('https://example.com/"><script>alert(1)</script>');
  assert.ok(!injected.includes('<script'));
  assert.equal((injected.match(/<a /g) || []).length, 1);

  const two = linkify('https://example.com/a https://example.com/b');
  assert.equal((two.match(/<a /g) || []).length, 2);
  assert.equal((two.match(/<\/a>/g) || []).length, 2);
  assert.ok(!two.includes('<a href="<a'));

  const existingMarkup = linkify('<a href="https://example.com">https://example.com</a>');
  assert.equal((existingMarkup.match(/<a /g) || []).length, 1);
  assert.ok(existingMarkup.includes('&lt;a href=&quot;'));
});

test('mobile CSS wraps long strings and prevents page-level horizontal overflow', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  const page = await res.text();
  const match = /<style>([\s\S]*?)<\/style>/.exec(page);
  assert.ok(match, 'expected inline PAGE_CSS');
  const css = match[1];
  for (const selector of ['.question', '.context', '.headline', '.meta', '.status-note', '.acceptance', '.rec', '.deadline']) {
    const rule = new RegExp(`${selector.replace('.', '\\.')}\\s*\\{[^}]*\\}`).exec(css);
    assert.ok(rule, `missing CSS rule for ${selector}`);
    assert.match(rule[0], /word-break:\s*break-word/, `${selector} word-break fallback`);
    assert.match(rule[0], /overflow-wrap:\s*anywhere/, `${selector} overflow-wrap`);
  }
  assert.match(css, /html,\s*body\s*\{[^}]*overflow-x:\s*hidden/);
  assert.match(css, /body\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.card\s*\{[^}]*min-width:\s*0/);
});

test('rendered goals, goal detail, and decisions pages linkify URLs', async () => {
  const goalRes = await api('POST', '/api/goals', {
    title: 'Mobile link goal',
    outcome: 'See https://example.com/outcome.',
    status_note: 'Waiting on https://docs.google.com/document/d/very-long-doc-id/edit?usp=sharing.',
    next_steps: 'Read https://example.com/plan and reply.',
  });
  assert.equal(goalRes.status, 201, goalRes.text);
  const goal = goalRes.json.goal;

  const taskRes = await api('POST', '/api/tasks', {
    title: 'Mobile link task',
    goal_id: goal.id,
    acceptance: 'Verified at https://example.com/acceptance.',
  });
  assert.equal(taskRes.status, 201, taskRes.text);
  const task = taskRes.json.task;

  const itemRes = await api('POST', `/api/tasks/${task.id}/action-items`, {
    kind: 'decision',
    headline: 'Pick a doc',
    question: 'Which doc? https://docs.google.com/document/d/question/edit.',
    context: 'Long URL https://docs.google.com/document/d/context-id/edit?usp=sharing and <b>not html</b>',
    options: ['A', 'B'],
  });
  assert.equal(itemRes.status, 201, itemRes.text);

  const goalsHtml = await (await fetch(base + '/')).text();
  assert.ok(goalsHtml.includes('href="https://docs.google.com/document/d/very-long-doc-id/edit?usp=sharing"'));
  assert.ok(goalsHtml.includes('href="https://example.com/plan"'));
  assert.ok(goalsHtml.includes('href="https://example.com/acceptance"'));

  const goalHtml = await (await fetch(`${base}/goals/${encodeURIComponent(goal.id)}`)).text();
  assert.ok(goalHtml.includes('href="https://example.com/outcome"'));
  assert.ok(goalHtml.includes('href="https://docs.google.com/document/d/very-long-doc-id/edit?usp=sharing"'));
  assert.ok(goalHtml.includes('href="https://example.com/plan"'));
  assert.ok(goalHtml.includes('href="https://example.com/acceptance"'));
  assert.ok(goalHtml.includes('href="https://docs.google.com/document/d/question/edit"'));
  assert.ok(goalHtml.includes('>https://docs.google.com/document/d/question/edit</a>.'));

  const decisionsHtml = await (await fetch(`${base}/decisions`)).text();
  assert.ok(decisionsHtml.includes('href="https://docs.google.com/document/d/question/edit"'));
  assert.ok(decisionsHtml.includes('href="https://docs.google.com/document/d/context-id/edit?usp=sharing"'));
  assert.ok(decisionsHtml.includes('&lt;b&gt;not html&lt;/b&gt;'));
  assert.ok(!decisionsHtml.includes('<b>not html</b>'));
});
