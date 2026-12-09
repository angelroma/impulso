// Impulso on Cloudflare Workers. One Worker plays two OAuth roles:
//   - the authorization server: lets an MCP client register, shows the "allow this client?" page,
//     signs the person in through Cloudflare Access and issues tokens;
//   - the resource server: the /mcp endpoint, which only runs for a valid token.
import {
  AuthorizationError,
  authorizationErrorRedirect,
  type AuthRequest,
  CimdFetchError,
  insufficientScope,
  OAuthAuthorizationServer,
  OAuthResourceServer,
} from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp/server';
import { env as workerEnv } from 'cloudflare:workers';
import {
  accessAuthorizeUrl,
  exchangeAccessCode,
  SignInError,
} from './access.ts';
import type { Ledger } from './ledger.ts';
import { consentPage, homePage, htmlResponse, messagePage } from './pages.ts';
import { type AuthProps, createFinanceServer } from './server.ts';

export { Ledger } from './ledger.ts';

export interface Env {
  LEDGER: DurableObjectNamespace<Ledger>;
  OAUTH_KV: KVNamespace;
  /** Daily snapshots of each ledger; without the binding no backups are written. */
  BACKUPS?: R2Bucket;
  /** This Worker's public origin, for example https://impulso.example.workers.dev */
  PUBLIC_URL: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_CLIENT_ID?: string;
  ACCESS_CLIENT_SECRET?: string;
  /** Local development only: sign in as this email without Cloudflare Access. */
  DEV_USER_EMAIL?: string;
  /** Set only while migrating data in; without it the import route does not exist. */
  IMPORT_TOKEN?: string;
}

const env = workerEnv as unknown as Env;
const ISSUER = new URL(env.PUBLIC_URL).origin;
const MCP_URL = `${ISSUER}/mcp`;
const SCOPE = 'impulso';
const SCOPES = [SCOPE, 'offline_access'];
const LOCAL = ['localhost', '127.0.0.1'].includes(new URL(ISSUER).hostname);
// The MCP specification's default paths, used by clients that skip metadata discovery (Muse does).
// The advertised endpoints stay under /oauth so connected clients keep refreshing where they do.
const DEFAULT_PATHS: Record<string, string> = {
  '/register': '/oauth/register',
  '/token': '/oauth/token',
};

const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer: ISSUER,
  resources: [MCP_URL],
  scopesSupported: SCOPES,
  clientIdMetadataDocumentEnabled: true,
  // Dynamic Client Registration, for MCP clients that do not publish a metadata document yet.
  clientRegistrationEndpoint: '/oauth/register',
});

const mcpHandler = createMcpHandler(() =>
  createFinanceServer((userId, name, input) =>
    env.LEDGER.getByName(userId).run(name, input),
  ),
);

const resourceServer = new OAuthResourceServer<Env, AuthProps>({
  resourceMetadata: { resource: MCP_URL, authorization_servers: [ISSUER] },
  requiredScopes: [SCOPE],
  validateToken: (env) => (resource, token) =>
    authorizationServer.validateToken(resource, token, env),
  handler: {
    fetch(request, env, ctx) {
      if (!ctx.auth.scope.includes(SCOPE))
        return insufficientScope(ctx.auth, [SCOPE]);
      return mcpHandler(request, env, ctx);
    },
  },
});

function accessConfig(env: Env) {
  if (
    !env.ACCESS_TEAM_DOMAIN ||
    !env.ACCESS_CLIENT_ID ||
    !env.ACCESS_CLIENT_SECRET
  )
    return null;
  return {
    teamDomain: new URL(env.ACCESS_TEAM_DOMAIN).origin,
    clientId: env.ACCESS_CLIENT_ID,
    clientSecret: env.ACCESS_CLIENT_SECRET,
    redirectUri: `${ISSUER}/callback`,
  };
}

/**
 * The scopes a signed-in person's grant carries. A client that asks only for scopes this server
 * does not have (Muse asks for mcp:tools, mcp:resources and mcp:prompts) still gets the one scope
 * the tools need, as RFC 6749 §3.3 allows; otherwise its token could not call anything.
 */
function grantedScopes(requested: readonly string[]): string[] {
  const granted = requested.filter((scope) => SCOPES.includes(scope));
  return granted.includes(SCOPE) ? granted : [SCOPE, ...granted];
}

/** Issues the grant for a signed-in person. Their email names their Ledger. */
async function grant(
  env: Env,
  request: AuthRequest,
  email: string,
  headers: Headers,
) {
  const { redirectTo } = await authorizationServer
    .getOAuthApi(env)
    .completeAuthorization({
      request,
      userId: email,
      metadata: {},
      scope: grantedScopes(request.scope),
      props: { userId: email, email } satisfies AuthProps,
    });
  headers.set('Location', redirectTo);
  return new Response(null, { status: 302, headers });
}

/** GET shows the "allow this client?" page; POST acts on the answer. */
async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer.getOAuthApi(env);
  if (request.method === 'GET') {
    const authRequest = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    return htmlResponse(
      consentPage(details, consent.handle),
      200,
      consent.headers,
    );
  }
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return htmlResponse(
      messagePage(
        'This connection could not continue',
        'Start the connection again from your client.',
      ),
      400,
    );
  }
  const handle = String(form.get('handle') ?? '');
  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  // Local development has no Cloudflare Access in front of it.
  if (LOCAL && env.DEV_USER_EMAIL) {
    return await grant(
      env,
      approved.request,
      env.DEV_USER_EMAIL.toLowerCase(),
      approved.headers,
    );
  }
  const access = accessConfig(env);
  if (!access) {
    return htmlResponse(
      messagePage(
        'Sign-in is not set up',
        'Cloudflare Access is not configured for this server.',
      ),
      503,
    );
  }
  const nonce = crypto.randomUUID();
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { nonce },
    headers: approved.headers,
  });
  headers.set('Location', accessAuthorizeUrl(access, state, nonce));
  return new Response(null, { status: 302, headers });
}

/** Cloudflare Access sends the browser back here after sign-in. */
async function callback(request: Request, env: Env): Promise<Response> {
  const oauth = authorizationServer.getOAuthApi(env);
  const access = accessConfig(env);
  const {
    request: original,
    data,
    headers,
  } = await oauth.finishUpstream<{ nonce: string }>(request);
  const params = new URL(request.url).searchParams;
  const code = params.get('code');
  if (params.get('error') || !code || !access) {
    headers.set(
      'Location',
      authorizationErrorRedirect(original, 'access_denied'),
    );
    return new Response(null, { status: 302, headers });
  }
  const identity = await exchangeAccessCode(access, code, data.nonce);
  return await grant(env, original, identity.email, headers);
}

/** Runs a sign-in route, turning the failures a person can cause into a page or a redirect. */
async function signInRoute(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return htmlResponse(
        messagePage('This connection could not continue', error.description),
        400,
      );
    }
    if (error instanceof CimdFetchError) {
      return htmlResponse(
        messagePage(
          'This client could not be verified',
          'Start the connection again.',
        ),
        400,
      );
    }
    if (error instanceof SignInError) {
      return htmlResponse(
        messagePage('Sign-in did not complete', error.message),
        400,
      );
    }
    throw error;
  }
}

async function sameSecret(given: string, expected: string): Promise<boolean> {
  const digest = async (value: string) =>
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)),
    );
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let difference = 0;
  for (let index = 0; index < a.length; index++)
    difference |= a[index] ^ b[index];
  return difference === 0;
}

/**
 * One-time data migration: loads a snapshot into the empty ledger of the given email. The route
 * only exists while the IMPORT_TOKEN secret is set; delete the secret once the import is done.
 */
async function importRoute(request: Request, env: Env): Promise<Response> {
  if (!env.IMPORT_TOKEN || env.IMPORT_TOKEN.length < 32) {
    return new Response(null, { status: 404 });
  }
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const given =
    /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!(await sameSecret(given, env.IMPORT_TOKEN)))
    return new Response(null, { status: 401 });
  let body: { email?: unknown; snapshot?: unknown; replace?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: { code: 'invalid_json' } }, { status: 400 });
  }
  if (typeof body.email !== 'string' || !body.email.includes('@')) {
    return Response.json(
      { error: { code: 'email_required' } },
      { status: 400 },
    );
  }
  const email = body.email.trim().toLowerCase();
  // replace: true restores a backup over the ledger's current contents.
  const outcome = await env.LEDGER.getByName(email).importSnapshot(
    body.snapshot,
    { replace: body.replace === true },
  );
  return outcome.ok
    ? Response.json({ imported: JSON.parse(outcome.result), ledger: email })
    : Response.json({ error: outcome.error }, { status: outcome.error.status });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/health') {
      return Response.json(
        { status: 'ok', service: 'Impulso' },
        {
          headers: { 'Cache-Control': 'no-store' },
        },
      );
    }
    if (pathname === '/' && request.method === 'GET')
      return htmlResponse(homePage(MCP_URL));
    if (
      pathname === '/mcp' ||
      pathname.startsWith('/.well-known/oauth-protected-resource')
    ) {
      return resourceServer.fetch(request, env, ctx);
    }
    if (pathname === '/authorize')
      return signInRoute(() => authorize(request, env));
    if (pathname === '/callback')
      return signInRoute(() => callback(request, env));
    if (pathname === '/admin/import') return importRoute(request, env);
    const canonical = DEFAULT_PATHS[pathname];
    if (canonical) {
      const url = new URL(request.url);
      url.pathname = canonical;
      return authorizationServer.fetch(new Request(url, request), env, ctx);
    }
    // Discovery, client registration and the token endpoint.
    return authorizationServer.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
