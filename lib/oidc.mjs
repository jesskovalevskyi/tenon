// Google OIDC provider wrapper (spec v2 §3.2).
//
// Production uses openid-client (pinned exact version) with Authorization Code + PKCE,
// state, and nonce. Tests inject a fake provider with setOidcProviderFactory() so no
// external network call is made. The provider surface is intentionally tiny:
//   buildAuthorizationUrl({ redirectUri, state, nonce, codeChallenge }) -> string URL
//   exchangeCallback({ callbackUrl, state, nonce, codeVerifier, redirectUri }) -> claims

import {
  discovery,
  buildAuthorizationUrl,
  authorizationCodeGrant,
  randomPKCECodeVerifier,
  calculatePKCECodeChallenge,
  randomState,
  randomNonce,
} from 'openid-client';

let providerFactoryOverride = null;

export function setOidcProviderFactory(fn) {
  providerFactoryOverride = fn;
}

export function resetOidcProviderFactory() {
  providerFactoryOverride = null;
}

export async function newPkce() {
  const codeVerifier = randomPKCECodeVerifier();
  const codeChallenge = await calculatePKCECodeChallenge(codeVerifier);
  return { codeVerifier, codeChallenge };
}

export function newOidcState() {
  return randomState();
}

export function newOidcNonce() {
  return randomNonce();
}

export async function createOidcProvider({
  clientId,
  clientSecret,
  publicUrl,
  issuer = 'https://accounts.google.com',
} = {}) {
  if (providerFactoryOverride) {
    return providerFactoryOverride({ clientId, clientSecret, publicUrl, issuer });
  }
  if (!clientId || !clientSecret || !publicUrl) {
    throw new Error('createOidcProvider requires clientId, clientSecret, and publicUrl');
  }
  const config = await discovery(new URL(issuer), clientId, clientSecret);
  return {
    buildAuthorizationUrl({ redirectUri, state, nonce, codeChallenge }) {
      const url = buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        nonce,
      });
      return url.href;
    },
    async exchangeCallback({ callbackUrl, state, nonce, codeVerifier }) {
      const tokens = await authorizationCodeGrant(config, new URL(callbackUrl), {
        pkceCodeVerifier: codeVerifier,
        expectedState: state,
        expectedNonce: nonce,
        idTokenExpected: true,
      });
      const claims = typeof tokens.claims === 'function' ? tokens.claims() : null;
      if (!claims) throw new Error('OIDC response did not include ID token claims');
      return {
        sub: claims.sub,
        email: claims.email,
        email_verified: claims.email_verified,
        name: claims.name ?? null,
      };
    },
  };
}
