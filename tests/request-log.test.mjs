// Structured request-failure logging: schema, severity, one-line-per-request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  startRequestLog,
  setRequestErrorCode,
  setRequestWorkspace,
  defaultErrorCode,
  sanitizeProbeLabel,
} from '../lib/request-log.mjs';

function mockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.setHeader = () => {};
  return res;
}

function captureConsole() {
  const logs = [];
  const errors = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args) => { logs.push(args.map(String).join(' ')); };
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  return {
    logs,
    errors,
    restore() {
      console.log = origLog;
      console.error = origError;
    },
  };
}

const EXPECTED_KEYS = [
  'duration_ms',
  'error_code',
  'event',
  'method',
  'path',
  'request_id',
  'severity',
  'status',
  'workspace',
];

test('4xx emits one WARNING line with the required fields and no PII', () => {
  const cap = captureConsole();
  try {
    const req = {
      url: '/w/acme/goals/goal_1?email=alice%40example.com&token=secret#frag',
      method: 'POST',
      headers: {
        'user-agent': 'test-agent/1.0',
        'x-forwarded-for': '203.0.113.9',
        cookie: 'session=supersecret',
      },
    };
    const res = mockRes();
    startRequestLog(req, res, { requestId: 'req_test123456' });
    setRequestErrorCode(res, 'form_invalid');
    setRequestWorkspace(res, { slug: 'acme' });
    res.statusCode = 400;
    res.emit('finish');
    res.emit('close');

    assert.equal(cap.logs.length, 1);
    assert.equal(cap.errors.length, 0);
    const raw = cap.logs[0];
    const line = JSON.parse(raw);
    assert.deepEqual(Object.keys(line).sort(), EXPECTED_KEYS);
    assert.equal(line.severity, 'WARNING');
    assert.equal(line.event, 'request_failed');
    assert.equal(line.method, 'POST');
    assert.equal(line.path, '/w/acme/goals/goal_1');
    assert.equal(line.status, 400);
    assert.equal(line.error_code, 'form_invalid');
    assert.equal(line.request_id, 'req_test123456');
    assert.equal(line.workspace, 'acme');
    assert.equal(typeof line.duration_ms, 'number');
    assert.ok(line.duration_ms >= 0);

    assert.ok(!raw.includes('alice'), 'no email');
    assert.ok(!raw.includes('example.com'), 'no email domain');
    assert.ok(!raw.includes('secret'), 'no query token or cookie');
    assert.ok(!raw.includes('test-agent'), 'no user-agent');
    assert.ok(!raw.includes('203.0.113.9'), 'no IP');
    assert.ok(!raw.includes('?'), 'no query string');
  } finally {
    cap.restore();
  }
});

test('probe header adds the probe field to a failed request line', () => {
  const cap = captureConsole();
  try {
    const req = {
      url: '/api/goals',
      method: 'POST',
      headers: { 'x-tenon-probe': 'smoke-add-task' },
    };
    const res = mockRes();
    startRequestLog(req, res, { requestId: 'req_probe' });
    res.statusCode = 400;
    res.emit('finish');

    assert.equal(cap.logs.length, 1);
    const line = JSON.parse(cap.logs[0]);
    assert.equal(line.event, 'request_failed');
    assert.equal(line.probe, 'smoke-add-task');
  } finally {
    cap.restore();
  }
});

test('probe field is omitted when the header is absent or invalid', () => {
  const cap = captureConsole();
  try {
    for (const headers of [
      {},
      { 'x-tenon-probe': 'token=supersecret' },
      { 'x-tenon-probe': '<script>alert(1)</script>' },
      { 'x-tenon-probe': 'a'.repeat(100) },
      { 'x-tenon-probe': 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8' },
      { 'x-tenon-probe': 'sk_live_' + '0123456789abcdefghijklmnop' },
      { 'x-tenon-probe': 'unknown-label' },
    ]) {
      const req = { url: '/api/goals', method: 'POST', headers };
      const res = mockRes();
      startRequestLog(req, res, { requestId: 'req_no_probe' });
      res.statusCode = 400;
      res.emit('finish');
      const line = JSON.parse(cap.logs.at(-1));
      assert.equal('probe' in line, false);
      assert.ok(!JSON.stringify(line).includes('supersecret'));
      assert.ok(!JSON.stringify(line).includes('script'));
    }
  } finally {
    cap.restore();
  }
});

test('sanitizeProbeLabel accepts only known smoke/release labels and rejects everything else', () => {
  // Known probe labels used by release.mjs and synthetic-forms.mjs.
  for (const label of [
    'smoke-preflight',
    'smoke-add-task',
    'smoke-answer-action-item',
    'smoke-public-crew-import',
    'smoke-cleanup',
    'release-abc1234',
    'release-abc1234-rollback',
    `release-${'a1b2c3d'.repeat(5)}`,
  ]) {
    assert.equal(sanitizeProbeLabel(label), label, label);
  }
  assert.equal(sanitizeProbeLabel(' release-abc1234 '), 'release-abc1234');
  assert.equal(sanitizeProbeLabel('smoke-add-task\nAuthorization: Bearer secret'), 'smoke-add-task');
  assert.equal(sanitizeProbeLabel('smoke-add-task token=secret'), 'smoke-add-task');

  // Token-shaped secrets and unknown labels are rejected (not logged).
  assert.equal(sanitizeProbeLabel('ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'), '');
  assert.equal(sanitizeProbeLabel('sk_live_' + '0123456789abcdefghijklmnop'), '');
  assert.equal(sanitizeProbeLabel('a'.repeat(64)), '');
  assert.equal(sanitizeProbeLabel('token=supersecret'), '');
  assert.equal(sanitizeProbeLabel('<script>'), '');
  assert.equal(sanitizeProbeLabel('unknown-label'), '');
  assert.equal(sanitizeProbeLabel('smoke'), '');
  assert.equal(sanitizeProbeLabel('release-'), '');
  assert.equal(sanitizeProbeLabel('smoke-' + 'a'.repeat(57)), '');
  assert.equal(sanitizeProbeLabel(''), '');
  assert.equal(sanitizeProbeLabel(undefined), '');
  assert.equal(sanitizeProbeLabel(['smoke-add-task', 'other']), 'smoke-add-task');
});

test('5xx emits one ERROR line via console.error', () => {
  const cap = captureConsole();
  try {
    const req = { url: '/api/goals?x=1', method: 'GET' };
    const res = mockRes();
    startRequestLog(req, res, { requestId: 'req_5xx' });
    res.statusCode = 500;
    res.emit('finish');

    assert.equal(cap.logs.length, 0);
    assert.equal(cap.errors.length, 1);
    const line = JSON.parse(cap.errors[0]);
    assert.equal(line.severity, 'ERROR');
    assert.equal(line.event, 'request_failed');
    assert.equal(line.status, 500);
    assert.equal(line.error_code, 'internal_error');
    assert.equal(line.path, '/api/goals');
    assert.equal(line.workspace, null);
  } finally {
    cap.restore();
  }
});

test('2xx emits nothing', () => {
  const cap = captureConsole();
  try {
    const req = { url: '/health', method: 'GET' };
    const res = mockRes();
    startRequestLog(req, res, { requestId: 'req_ok' });
    res.statusCode = 200;
    res.emit('finish');
    res.emit('close');
    assert.equal(cap.logs.length, 0);
    assert.equal(cap.errors.length, 0);
  } finally {
    cap.restore();
  }
});

test('defaultErrorCode maps common statuses to stable strings', () => {
  assert.equal(defaultErrorCode(400), 'bad_request');
  assert.equal(defaultErrorCode(403), 'forbidden');
  assert.equal(defaultErrorCode(404), 'not_found');
  assert.equal(defaultErrorCode(405), 'method_not_allowed');
  assert.equal(defaultErrorCode(409), 'conflict');
  assert.equal(defaultErrorCode(413), 'payload_too_large');
  assert.equal(defaultErrorCode(415), 'unsupported_media_type');
  assert.equal(defaultErrorCode(500), 'internal_error');
  assert.equal(defaultErrorCode(503), 'service_unavailable');
  assert.equal(defaultErrorCode(418), 'http_418');
});

test('token-bearing path segments are redacted to :token', () => {
  const cap = captureConsole();
  try {
    for (const [url, expected] of [
      ['/invite/supersecrettoken?x=1', '/invite/:token'],
      ['/invites/supersecrettoken/accept', '/invites/:token/accept'],
      ['/api/keys/key_secret_123/rotate', '/api/keys/:token/rotate'],
      ['/w/acme/settings/keys/key_secret_123/revoke', '/w/acme/settings/keys/:token/revoke'],
    ]) {
      const req = { url, method: 'GET' };
      const res = mockRes();
      startRequestLog(req, res, { requestId: 'req_redact' });
      res.statusCode = 404;
      res.emit('finish');
      const line = JSON.parse(cap.logs.at(-1));
      assert.equal(line.path, expected, url);
      assert.ok(!JSON.stringify(line).includes('supersecret'), 'no invite token');
      assert.ok(!JSON.stringify(line).includes('key_secret'), 'no key token');
    }
  } finally {
    cap.restore();
  }
});

test('emit() never throws even if logging fails', () => {
  const origLog = console.log;
  console.log = () => { throw new Error('log sink failed'); };
  try {
    const req = { url: '/boom', method: 'GET' };
    const res = mockRes();
    startRequestLog(req, res, { requestId: 'req_boom' });
    res.statusCode = 400;
    assert.doesNotThrow(() => res.emit('finish'));
    assert.doesNotThrow(() => res.emit('close'));
  } finally {
    console.log = origLog;
  }
});
