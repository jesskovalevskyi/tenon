import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeWebhookUrl,
  isBlockedAddress,
  assertWebhookTargetAllowed,
  pinnedLookup,
} from '../lib/workforce-webhooks.mjs';

function isHttp400(err) {
  return err && err.status === 400;
}

test('webhook URL validation rejects loopback, private, link-local, CGNAT and internal targets', () => {
  const blocked = [
    'http://127.0.0.1/hook',
    'https://127.0.0.1/hook',
    'https://localhost/hook',
    'https://localhost.localdomain/hook',
    'https://10.0.0.1/hook',
    'https://172.16.5.4/hook',
    'https://192.168.1.1/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/hook',
    'https://[::1]/hook',
    'https://[fc00::1]/hook',
    'https://[fe80::1]/hook',
    'https://metadata.google.internal/hook',
    'https://service.local/hook',
    'https://singlelabel/hook',
    'http://example.com/hook',
  ];
  for (const url of blocked) {
    assert.throws(() => normalizeWebhookUrl(url), isHttp400, `expected rejection for ${url}`);
  }
});

test('webhook URL validation allows public https and loopback http only in dev mode', () => {
  assert.equal(normalizeWebhookUrl('https://hooks.example.com/tenon'), 'https://hooks.example.com/tenon');
  assert.equal(normalizeWebhookUrl('https://hooks.example.com:8443/tenon'), 'https://hooks.example.com:8443/tenon');
  assert.equal(
    normalizeWebhookUrl('http://127.0.0.1:9000/hook', { allowLoopback: true }),
    'http://127.0.0.1:9000/hook',
  );
  assert.equal(
    normalizeWebhookUrl('http://localhost:9000/hook', { allowLoopback: true }),
    'http://localhost:9000/hook',
  );
  assert.throws(() => normalizeWebhookUrl('https://10.0.0.1/hook', { allowLoopback: true }), isHttp400);
});

test('blocked address classification covers IPv4 and IPv6 special ranges', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.31.255.255',
    '192.0.2.10', '192.168.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', 'fc00::1', 'fd12:3456::1',
    'fe80::1', 'ff02::1', '2001:db8::1', '64:ff9b::7f00:1',
    '::ffff:0:127.0.0.1', '::ffff:0:10.0.0.1', '2002:7f00:1::',
  ]) {
    assert.equal(isBlockedAddress(address), true, `${address} should be blocked`);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isBlockedAddress(address), false, `${address} should be allowed`);
  }
});

test('delivery-time DNS check rejects hostnames resolving to private addresses', async () => {
  const lookupPrivate = async () => [{ address: '10.0.0.5', family: 4 }];
  await assert.rejects(
    () => assertWebhookTargetAllowed('https://hooks.example.com/x', { lookup: lookupPrivate }),
    /blocked_target/,
  );
  const lookupMixed = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '192.168.1.7', family: 4 },
  ];
  await assert.rejects(
    () => assertWebhookTargetAllowed('https://hooks.example.com/x', { lookup: lookupMixed }),
    /blocked_target/,
  );
  const lookupPublic = async () => [{ address: '93.184.216.34', family: 4 }];
  await assertWebhookTargetAllowed('https://hooks.example.com/x', { lookup: lookupPublic });
  // Loopback is still rejected unless explicitly allowed (dev mode).
  const lookupLoopback = async () => [{ address: '127.0.0.1', family: 4 }];
  await assert.rejects(
    () => assertWebhookTargetAllowed('http://localhost:9000/x', { lookup: lookupLoopback }),
    /blocked_target/,
  );
  await assertWebhookTargetAllowed('http://localhost:9000/x', { lookup: lookupLoopback, allowLoopback: true });
});

test('delivery pins the validated address so a rebinding lookup cannot redirect the connection', async () => {
  let calls = 0;
  const alternating = async () => {
    calls += 1;
    return calls === 1
      ? [{ address: '93.184.216.34', family: 4 }]
      : [{ address: '127.0.0.1', family: 4 }];
  };
  const target = await assertWebhookTargetAllowed('https://rebind.example.com/hook', { lookup: alternating });
  assert.equal(target.address, '93.184.216.34');
  assert.equal(calls, 1, 'validation resolves once');

  // The connection-time lookup is pinned and never calls DNS again.
  const lookup = pinnedLookup(target.address);
  const resolved = await new Promise((resolve, reject) => {
    lookup('rebind.example.com', { all: true }, (err, list) => (err ? reject(err) : resolve(list)));
  });
  assert.deepEqual(resolved, [{ address: '93.184.216.34', family: 4 }]);
  assert.equal(calls, 1, 'no second DNS resolution after validation');

  // A later rebinding answer is irrelevant: the pinned lookup still returns the checked IP.
  const secondAnswer = await alternating();
  assert.equal(secondAnswer[0].address, '127.0.0.1');
  const again = await new Promise((resolve, reject) => {
    lookup('rebind.example.com', {}, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
  });
  assert.deepEqual(again, { address: '93.184.216.34', family: 4 });
});
