// Unit checks for the shared activity ingest client: exact slice-1 payload,
// timeout bound, fail-open, and no secret logging.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildActivityEvent,
  createActivityEmitter,
} from '../lib/activity-ingest.mjs';
import { validateActivityEvent, ACTIVITY_EVENT_FIELDS } from '../lib/activity-events.mjs';

test('buildActivityEvent returns exactly the slice-1 six-field event', () => {
  const event = buildActivityEvent({
    userId: 'usr_abcdef123456',
    workspaceId: 'ws_abc',
    product: 'spaces',
    action: 'spaces_write',
    now: '2027-01-02T01:02:03.456Z',
  });
  assert.deepEqual(Object.keys(event).sort(), [...ACTIVITY_EVENT_FIELDS].sort());
  assert.deepEqual(validateActivityEvent(event), event);
  assert.equal(event.day, '2027-01-02');
  assert.equal(event.ts, '2027-01-02T01:02:03.456Z');
});

test('buildActivityEvent rejects PII-shaped ids', () => {
  assert.equal(buildActivityEvent({
    userId: 'alice@example.com', product: 'spaces', action: 'spaces_write',
  }), null);
  assert.equal(buildActivityEvent({
    userId: 'usr_abcdef123456', workspaceId: 'bad workspace', product: 'spaces', action: 'spaces_write',
  }), null);
});

test('emitter posts { event } with bearer token and validates', async () => {
  let seen = null;
  const fetchImpl = async (url, opts) => {
    seen = { url, opts };
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const emit = createActivityEmitter({
    url: 'https://tenon.test/api/service/activity-events',
    token: 'secret-token-value',
    product: 'workforce',
    action: 'workforce_write',
    fetchImpl,
    now: () => '2027-01-02T01:02:03.456Z',
  });
  const ok = await emit('usr_abcdef123456', 'ws_abc');
  assert.equal(ok, true);
  assert.equal(seen.url, 'https://tenon.test/api/service/activity-events');
  assert.equal(seen.opts.headers.authorization, 'Bearer secret-token-value');
  assert.equal(seen.opts.method, 'POST');
  const body = JSON.parse(seen.opts.body);
  assert.deepEqual(Object.keys(body), ['event']);
  assert.deepEqual(validateActivityEvent(body.event), body.event);
  assert.equal(body.event.product, 'workforce');
  assert.equal(body.event.action, 'workforce_write');
});

test('emitter is fail-open, bounded by timeout, and never logs the token', async () => {
  const logs = [];
  const logger = { warn: (...args) => logs.push(args.join(' ')) };
  const fetchImpl = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  const emit = createActivityEmitter({
    url: 'https://tenon.test/api/service/activity-events',
    token: 'super-secret-token',
    product: 'workforce',
    action: 'workforce_write',
    fetchImpl,
    timeoutMs: 30,
    logger,
  });
  const started = Date.now();
  const ok = await emit('usr_abcdef123456', null);
  assert.equal(ok, false);
  assert.ok(Date.now() - started < 1000, 'timeout must bound the request');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes('super-secret-token'), false);
  assert.equal(logs[0].includes('usr_abcdef123456'), false);
});

test('emitter skips invalid ids and unconfigured url/token', async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }; };
  const unconfigured = createActivityEmitter({
    url: '', token: 'x', product: 'spaces', action: 'spaces_write', fetchImpl,
  });
  assert.equal(await unconfigured('usr_abcdef123456', 'ws_abc'), false);
  const configured = createActivityEmitter({
    url: 'https://tenon.test/api/service/activity-events',
    token: 'x', product: 'spaces', action: 'spaces_write', fetchImpl,
  });
  assert.equal(await configured('alice@example.com', 'ws_abc'), false);
  assert.equal(called, 0);
});
