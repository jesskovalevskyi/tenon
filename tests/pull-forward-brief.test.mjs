// Pull forward brief line: short, capped summary without touching run.moved[].
import test from 'node:test';
import assert from 'node:assert/strict';
import { briefLineForRun, PULL_FORWARD_BRIEF_MAX } from '../lib/pull-forward.mjs';

test('briefLineForRun keeps the exact single-task wording', () => {
  const line = briefLineForRun({
    moved: [{ task_id: 'tsk_1', title: 'Eligible work' }],
  });
  assert.equal(line, 'Pull forward: started 1 task early (Eligible work).');
});

test('briefLineForRun caps 40 moved tasks at 2 examples + count + 160 chars', () => {
  const moved = Array.from({ length: 40 }, (_, i) => ({
    task_id: `tsk_${i}`,
    title: i === 0 ? 'Daily GitHub bug check' : i === 1 ? 'Flows backend: start node' : `Extra task title ${i}`,
  }));
  const run = { moved };
  const line = briefLineForRun(run);
  assert.ok(line.length <= PULL_FORWARD_BRIEF_MAX, `length ${line.length}: ${line}`);
  assert.match(line, /^Pull forward: started 40 tasks early — /);
  assert.ok(line.includes('Daily GitHub bug check'));
  assert.ok(line.includes('Flows backend: start node'));
  assert.ok(line.includes(', +38 more.'));
  assert.equal(line, 'Pull forward: started 40 tasks early — Daily GitHub bug check, Flows backend: start node, +38 more.');
  assert.equal(run.moved.length, 40, 'full moved[] stays on the run');
});

test('briefLineForRun truncates long titles to stay within the hard cap', () => {
  const moved = Array.from({ length: 40 }, (_, i) => ({
    task_id: `tsk_${i}`,
    title: `A very long moved task title number ${i} that would otherwise blow past the brief line budget `.repeat(3),
  }));
  const line = briefLineForRun({ moved });
  assert.ok(line.length <= PULL_FORWARD_BRIEF_MAX, `length ${line.length}: ${line}`);
  assert.match(line, /^Pull forward: started 40 tasks early — /);
  assert.ok(line.endsWith(', +38 more.'));
  assert.equal(moved.length, 40);
});

test('briefLineForRun caps two long titles without losing the old format', () => {
  const line = briefLineForRun({
    moved: [
      { task_id: 'tsk_1', title: 'Long title '.repeat(20) },
      { task_id: 'tsk_2', title: 'Another long title '.repeat(20) },
    ],
  });
  assert.ok(line.length <= PULL_FORWARD_BRIEF_MAX, `length ${line.length}: ${line}`);
  assert.match(line, /^Pull forward: started 2 tasks early \(/);
  assert.ok(line.endsWith(').'));
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('briefLineForRun never splits a surrogate pair at the 160-char boundary', () => {
  const prefix = 'Pull forward: started 1 task early (';
  const suffix = ').';
  const budget = PULL_FORWARD_BRIEF_MAX - prefix.length - suffix.length;
  // Place an emoji so the naive cut (budget - 1) falls between its two surrogates.
  const title = `${'a'.repeat(budget - 2)}😀${'b'.repeat(20)}`;
  const line = briefLineForRun({ moved: [{ task_id: 'tsk_1', title }] });
  assert.ok(line.length <= PULL_FORWARD_BRIEF_MAX, `length ${line.length}: ${line}`);
  assert.equal(LONE_SURROGATE.test(line), false, 'no lone surrogate in the line');
  assert.ok(line.startsWith(prefix));
  assert.ok(line.endsWith(`…${suffix}`), line);
  assert.ok(line.includes('a'.repeat(budget - 2)));
});

test('briefLineForRun truncates emoji titles in the two-example form without breaking pairs', () => {
  const line = briefLineForRun({
    moved: [
      { task_id: 'tsk_1', title: '😀'.repeat(60) },
      { task_id: 'tsk_2', title: '🚀'.repeat(60) },
    ],
  });
  assert.ok(line.length <= PULL_FORWARD_BRIEF_MAX, `length ${line.length}: ${line}`);
  assert.equal(LONE_SURROGATE.test(line), false, 'no lone surrogate in the line');
  assert.match(line, /^Pull forward: started 2 tasks early \(/);
  assert.ok(line.endsWith(').'));
});

test('briefLineForRun ignores moved rows with neither title nor task_id', () => {
  assert.equal(briefLineForRun({ moved: [{}] }), null);
  assert.equal(briefLineForRun({ moved: [{}, {}, {}] }), null);
  assert.equal(briefLineForRun({ moved: [{ title: '', task_id: '' }] }), null);

  assert.equal(
    briefLineForRun({ moved: [{ title: 'Real task' }, {}, { task_id: '' }] }),
    'Pull forward: started 1 task early (Real task).',
  );
  assert.equal(
    briefLineForRun({
      moved: [
        { task_id: 'tsk_1', title: 'A' },
        {},
        { task_id: 'tsk_2', title: 'B' },
        { title: '' },
        { task_id: 'tsk_3' },
      ],
    }),
    'Pull forward: started 3 tasks early — A, B, +1 more.',
  );
});
