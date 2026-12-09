// Sign-in through Cloudflare Access (an "Access for SaaS" OIDC application). Access shows the
// sign-in screen, sends the person to the identity provider and applies the Access policy; this
// module only starts that redirect and verifies what comes back.

export interface AccessConfig {
  /** For example https://my-team.cloudflareaccess.com */
  teamDomain: string;
  clientId: string;
  clientSecret: string;
  /** This Worker's /callback URL, registered as the redirect URL in the Access application. */
  redirectUri: string;
}

export interface AccessIdentity {
  subject: string;
  email: string;
}

export class SignInError extends Error {}

const endpoint = (
  config: AccessConfig,
  name: 'authorization' | 'token' | 'jwks',
) => `${config.teamDomain}/cdn-cgi/access/sso/oidc/${config.clientId}/${name}`;

/** Where to send the browser to sign in. `state` and `nonce` are checked when it returns. */
export function accessAuthorizeUrl(
  config: AccessConfig,
  state: string,
  nonce: string,
): string {
  const url = new URL(endpoint(config, 'authorization'));
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  return url.href;
}

function decodeSegment(segment: string): Uint8Array {
  const base64 = segment.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function decodeJson(segment: string): Record<string, unknown> {
  const value: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      decodeSegment(segment),
    ),
  );
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new SignInError('The identity token is malformed.');
  }
  return value as Record<string, unknown>;
}

/** Verifies an Access ID token: signature, issuer, audience, expiry and nonce. */
export async function verifyIdToken(
  token: string,
  config: AccessConfig,
  nonce: string,
  keys: readonly JsonWebKey[],
  now = Date.now(),
): Promise<AccessIdentity> {
  const parts = token.split('.');
  if (parts.length !== 3)
    throw new SignInError('The identity token is malformed.');
  const [headerPart, payloadPart, signaturePart] = parts;
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = decodeJson(headerPart);
    claims = decodeJson(payloadPart);
  } catch {
    throw new SignInError('The identity token is malformed.');
  }
  const jwk = keys.find((key) => (key as { kid?: string }).kid === header.kid);
  if (header.alg !== 'RS256' || !jwk)
    throw new SignInError('The identity token is not trusted.');
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  if (
    !(await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      decodeSegment(signaturePart),
      signed,
    ))
  )
    throw new SignInError('The identity token is not trusted.');

  const seconds = Math.floor(now / 1000);
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  let issuerOrigin = '';
  try {
    issuerOrigin = new URL(String(claims.iss)).origin;
  } catch {
    /* An unreadable issuer fails the check below. */
  }
  if (
    issuerOrigin !== new URL(config.teamDomain).origin ||
    !audience.includes(config.clientId) ||
    typeof claims.exp !== 'number' ||
    claims.exp <= seconds ||
    (typeof claims.nbf === 'number' && claims.nbf > seconds + 60) ||
    claims.nonce !== nonce
  )
    throw new SignInError('The identity token is not valid for this sign-in.');
  if (
    typeof claims.sub !== 'string' ||
    typeof claims.email !== 'string' ||
    !claims.email
  ) {
    throw new SignInError(
      'The identity provider did not share an email address.',
    );
  }
  return { subject: claims.sub, email: claims.email.trim().toLowerCase() };
}

/** Exchanges the code Access sent to /callback for the signed-in person's verified identity. */
export async function exchangeAccessCode(
  config: AccessConfig,
  code: string,
  nonce: string,
): Promise<AccessIdentity> {
  const response = await fetch(endpoint(config, 'token'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
    }),
  });
  if (!response.ok)
    throw new SignInError('Cloudflare Access did not complete the sign-in.');
  const tokens = (await response.json()) as { id_token?: unknown };
  if (typeof tokens.id_token !== 'string') {
    throw new SignInError('Cloudflare Access did not return an identity.');
  }
  const jwks = await fetch(endpoint(config, 'jwks'));
  if (!jwks.ok)
    throw new SignInError('Cloudflare Access keys are unavailable.');
  const { keys } = (await jwks.json()) as { keys?: JsonWebKey[] };
  return await verifyIdToken(tokens.id_token, config, nonce, keys ?? []);
}
