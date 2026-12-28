// Injected fake OIDC provider for tests: no network, validates PKCE/nonce/state
// bookkeeping the same way the real openid-client wrapper expects, and returns
// claims registered by the test for that state.

import crypto from 'node:crypto';

export function createFakeOidc() {
  const states = new Map();
  const claimsByState = new Map();
  let startCount = 0;
  let requireIssuer = null;
  const callbackUrls = [];

  const provider = {
    buildAuthorizationUrl({ redirectUri, state, nonce, codeChallenge, maxAge = null }) {
      startCount += 1;
      states.set(state, { nonce, codeChallenge, redirectUri });
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      if (maxAge !== null && maxAge !== undefined) url.searchParams.set('max_age', String(maxAge));
      url.searchParams.set('state', state);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', 'openid email profile');
      return url.href;
    },
    async exchangeCallback({ callbackUrl, state, nonce, codeVerifier }) {
      callbackUrls.push(callbackUrl);
      const pending = states.get(state);
      if (!pending) throw new Error('unknown state');
      if (pending.nonce !== nonce) throw new Error('nonce mismatch');
      const challenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      if (challenge !== pending.codeChallenge) throw new Error('pkce mismatch');
      const url = new URL(callbackUrl);
      if (!url.searchParams.get('code')) throw new Error('missing code');
      if (requireIssuer) {
        const iss = url.searchParams.get('iss');
        if (!iss) throw new Error('response parameter "iss" (issuer) missing');
        if (iss !== requireIssuer) throw new Error('unexpected "iss" (issuer)');
      }
      const claims = claimsByState.get(state);
      if (!claims) throw new Error('no claims registered for state');
      claimsByState.delete(state);
      return claims;
    },
  };

  return {
    provider,
    get startCount() {
      return startCount;
    },
    setClaimsForState(state, claims) {
      claimsByState.set(state, claims);
    },
    setRequireIssuer(issuer) {
      requireIssuer = issuer;
    },
    get lastCallbackUrl() {
      return callbackUrls.length ? callbackUrls[callbackUrls.length - 1] : null;
    },
  };
}

export function stateFromAuthUrl(authUrl) {
  return new URL(authUrl).searchParams.get('state');
}
