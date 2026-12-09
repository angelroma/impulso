// Verification of the identity token Cloudflare Access returns after sign-in.
import { describe, expect, it } from 'vitest';
import {
  accessAuthorizeUrl,
  SignInError,
  verifyIdToken,
} from '../src/access.ts';

const config = {
  teamDomain: 'https://team.cloudflareaccess.com',
  clientId: 'client-123',
  clientSecret: 'unused-here',
  redirectUri: 'https://impulso.example.workers.dev/callback',
};
const NOW = Date.UTC(2026, 11, 1);

const encode = (value: unknown) =>
  btoa(JSON.stringify(value))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

async function signingKey(kid: string) {
  const pair = (await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = {
    ...((await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey),
    kid,
  };
  const sign = async (
    claims: Record<string, unknown>,
    header: Record<string, unknown> = {},
  ) => {
    const body = `${encode({ alg: 'RS256', kid, ...header })}.${encode(claims)}`;
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      pair.privateKey,
      new TextEncoder().encode(body),
    );
    const text = btoa(String.fromCharCode(...new Uint8Array(signature)))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
    return `${body}.${text}`;
  };
  return { jwk, sign };
}

const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: 'https://team.cloudflareaccess.com',
  aud: ['client-123'],
  sub: 'access-user-1',
  email: 'Person@Example.com ',
  exp: NOW / 1000 + 300,
  nonce: 'nonce-1',
  ...overrides,
});

describe('Cloudflare Access sign-in', () => {
  it('builds the sign-in redirect with state and nonce', () => {
    const url = new URL(accessAuthorizeUrl(config, 'state-1', 'nonce-1'));
    expect(url.origin + url.pathname).toBe(
      'https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client-123/authorization',
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'client-123',
      redirect_uri: config.redirectUri,
      response_type: 'code',
      state: 'state-1',
      nonce: 'nonce-1',
    });
  });

  it('accepts a valid token and normalizes the email', async () => {
    const { jwk, sign } = await signingKey('key-1');
    const identity = await verifyIdToken(
      await sign(claims()),
      config,
      'nonce-1',
      [jwk],
      NOW,
    );
    expect(identity).toEqual({
      subject: 'access-user-1',
      email: 'person@example.com',
    });
  });

  it('refuses tokens that are forged, stale or meant for someone else', async () => {
    const { jwk, sign } = await signingKey('key-1');
    const other = await signingKey('key-1');
    const refused = async (token: string, nonce = 'nonce-1') =>
      await expect(
        verifyIdToken(token, config, nonce, [jwk], NOW),
      ).rejects.toBeInstanceOf(SignInError);
    await refused(await other.sign(claims()));
    await refused(await sign(claims(), { alg: 'none' }));
    await refused(await sign(claims(), { kid: 'unknown' }));
    await refused(await sign(claims({ exp: NOW / 1000 - 1 })));
    await refused(await sign(claims({ aud: 'another-client' })));
    await refused(await sign(claims({ iss: 'https://evil.example.com' })));
    await refused(await sign(claims()), 'a-different-nonce');
    await refused(await sign(claims({ email: undefined })));
    await refused('not.a.token');
    const [header, payload, signature] = (await sign(claims())).split('.');
    await refused(
      `${header}.${encode(claims({ email: 'attacker@example.com' }))}.${signature}`,
    );
    expect(payload).toBeTruthy();
  });
});
