// Structured request-failure logging: schema, severity, one-line-per-request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  startRequestLog,
  setRequestErrorCode,
  setRequestWorkspace,
  defaultErrorCode,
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
  assert.equal(defaultErrorCode(418), 'request_failed');
});
