// Google OIDC provider wrapper (spec v2 §3.2).
//
// Production uses openid-client (pinned exact version) with Authorization Code + PKCE,
// state, and nonce. Tests inject a fake provider with setOidcProviderFactory() so no
// external network call is made. The provider surface is intentionally tiny:
//   buildAuthorizationUrl({ redirectUri, state, nonce, codeChallenge }) -> string URL
//   exchangeCallback({ callbackUrl, state, nonce, codeVerifier, redirectUri }) -> claims
//
// openid-client is imported lazily so TENON_AUTH=off SQLite deployments (the NAS dogfood
// shape, no node_modules) start without it. Only auth-mode code paths load it.

let oidcClientPromise = null;

function loadOidcClient() {
  if (!oidcClientPromise) {
    oidcClientPromise = import('openid-client').catch((err) => {
      oidcClientPromise = null;
      throw err;
    });
  }
  return oidcClientPromise;
}

let providerFactoryOverride = null;

export function setOidcProviderFactory(fn) {
  providerFactoryOverride = fn;
}

export function resetOidcProviderFactory() {
  providerFactoryOverride = null;
}

export async function newPkce() {
  const { randomPKCECodeVerifier, calculatePKCECodeChallenge } = await loadOidcClient();
  const codeVerifier = randomPKCECodeVerifier();
  const codeChallenge = await calculatePKCECodeChallenge(codeVerifier);
  return { codeVerifier, codeChallenge };
}

export async function newOidcState() {
  const { randomState } = await loadOidcClient();
  return randomState();
}

export async function newOidcNonce() {
  const { randomNonce } = await loadOidcClient();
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
  const {
    discovery,
    buildAuthorizationUrl,
    authorizationCodeGrant,
  } = await loadOidcClient();
  const config = await discovery(new URL(issuer), clientId, clientSecret);
  return {
    buildAuthorizationUrl({ redirectUri, state, nonce, codeChallenge, maxAge = null }) {
      const params = {
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        nonce,
      };
      if (maxAge !== null && maxAge !== undefined) params.max_age = String(maxAge);
      const url = buildAuthorizationUrl(config, params);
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
