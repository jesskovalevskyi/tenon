// WF-M1-07 regression: when the IdP advertises
// authorization_response_iss_parameter_supported (as Google does), oauth4webapi
// rejects an authorization response that lacks `iss`. This exercises the real
// openid-client / oauth4webapi validation path against a local mock discovery
// document so no live network is used.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { discovery, allowInsecureRequests, authorizationCodeGrant } from 'openid-client';

const mockIdp = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${mockIdp.address().port}`;
  if (req.url === '/.well-known/openid-configuration') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      issuer: base,
      authorization_endpoint: `${base}/auth`,
      token_endpoint: `${base}/token`,
      jwks_uri: `${base}/jwks`,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    }));
    return;
  }
  if (req.url === '/token') {
    res.statusCode = 400;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'mock token endpoint' }));
    return;
  }
  res.statusCode = 404;
  res.end();
});

mockIdp.listen(0, '127.0.0.1');
await once(mockIdp, 'listening');
const issuer = `http://127.0.0.1:${mockIdp.address().port}`;

after(async () => {
  mockIdp.closeAllConnections?.();
  await new Promise((resolve) => mockIdp.close(resolve));
});

async function config() {
  return discovery(new URL(issuer), 'test-client', 'test-secret', undefined, {
    execute: [allowInsecureRequests],
  });
}

test('oauth4webapi rejects a callback URL missing Google-style iss', async () => {
  const cfg = await config();
  await assert.rejects(
    () => authorizationCodeGrant(cfg, new URL(`${issuer}/callback?state=S&code=C`), {
      expectedState: 'S',
      pkceCodeVerifier: 'test-verifier',
    }),
    (err) => {
      assert.match(String(err?.cause?.message || err?.message), /response parameter "iss" \(issuer\) missing/);
      return true;
    },
  );
});

test('oauth4webapi accepts a callback URL that preserves iss', async () => {
  const cfg = await config();
  // Passes auth-response validation and reaches the token endpoint, which fails
  // with a token error rather than the missing-iss validation error.
  await assert.rejects(
    () => authorizationCodeGrant(cfg, new URL(`${issuer}/callback?state=S&code=C&iss=${encodeURIComponent(issuer)}`), {
      expectedState: 'S',
      pkceCodeVerifier: 'test-verifier',
    }),
    (err) => {
      assert.doesNotMatch(String(err?.cause?.message || err?.message), /iss.*missing/);
      assert.equal(err.name, 'ResponseBodyError');
      return true;
    },
  );
});
