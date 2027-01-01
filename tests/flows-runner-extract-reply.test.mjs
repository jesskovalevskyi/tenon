// Unit tests for extractReply on the `openclaw agent --json` envelope.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractReply } from '../scripts/flows-runner.mjs';

test('extractReply reads result.payloads[].text from the openclaw --json envelope', () => {
  const envelope = JSON.stringify({
    runId: 'c8370397-087f-43f7-9f70-6f9145a2ef29',
    status: 'ok',
    summary: 'completed',
    result: {
      payloads: [{ text: 'Top story: one line' }],
      meta: { durationMs: 1234 },
    },
  });
  assert.equal(extractReply(envelope), 'Top story: one line');
});

test('extractReply joins multiple payload texts', () => {
  const envelope = JSON.stringify({
    status: 'ok',
    result: { payloads: [{ text: 'First payload' }, { text: 'Second payload' }] },
  });
  assert.equal(extractReply(envelope), 'First payload\n\nSecond payload');
});

test('extractReply falls back to top-level text/reply/result when payloads are absent or empty', () => {
  assert.equal(extractReply(JSON.stringify({ text: 'top text' })), 'top text');
  assert.equal(
    extractReply(JSON.stringify({ result: { payloads: [], text: 'nested text' } })),
    'nested text',
  );
  assert.equal(extractReply(JSON.stringify({ result: { content: 'nested content' } })), 'nested content');
});

test('extractReply returns plain stdout when it is not JSON', () => {
  assert.equal(extractReply('plain reply\n'), 'plain reply');
});
