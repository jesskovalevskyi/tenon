// Unit tests for the runner's connection handling and network retry policy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { api, fetchWithRetry, isRetryableNetworkError } from '../scripts/flows-runner.mjs';

function epipeError() {
  const err = new TypeError('fetch failed');
  err.cause = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  return err;
}

function okResponse(body = { ok: true }) {
  return { status: 200, text: async () => JSON.stringify(body) };
}

test('api sends connection: close and authorization on each request', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return okResponse();
  };
  const res = await api('PUT', '/api/flows/flw_1/executions/ex_1', { state: 'running' }, {
    baseUrl: 'http://tenon.test', apiKey: 'k', fetchImpl,
  });
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.connection, 'close');
  assert.equal(calls[0].init.headers.authorization, 'Bearer k');
  assert.equal(calls[0].init.method, 'PUT');
});

test('fetchWithRetry retries EPIPE once and succeeds', async () => {
  let calls = 0;
  const delays = [];
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) throw epipeError();
    return okResponse();
  };
  const res = await fetchWithRetry(fetchImpl, 'http://tenon.test/x', { method: 'PUT' }, {
    sleep: async (ms) => { delays.push(ms); },
  });
  assert.equal(res.status, 200);
  assert.equal(calls, 2);
  assert.deepEqual(delays, [1000]);
});

test('fetchWithRetry gives up after 3 attempts with 1s and 3s backoff', async () => {
  let calls = 0;
  const delays = [];
  const fetchImpl = async () => {
    calls += 1;
    throw epipeError();
  };
  await assert.rejects(
    () => fetchWithRetry(fetchImpl, 'http://tenon.test/x', { method: 'PUT' }, {
      sleep: async (ms) => { delays.push(ms); },
    }),
    (err) => err.cause?.code === 'EPIPE',
  );
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 3000]);
});

test('fetchWithRetry does not retry a non-network error', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error('bad request');
  };
  await assert.rejects(() => fetchWithRetry(fetchImpl, 'http://tenon.test/x', { method: 'PUT' }, {
    sleep: async () => {},
  }));
  assert.equal(calls, 1);
});

test('socket hang up and reset errors are retryable', () => {
  assert.equal(isRetryableNetworkError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), true);
  assert.equal(isRetryableNetworkError(new Error('socket hang up')), true);
  assert.equal(isRetryableNetworkError(new Error('ETIMEDOUT')), true);
  assert.equal(isRetryableNetworkError(new Error('bad request')), false);
});
