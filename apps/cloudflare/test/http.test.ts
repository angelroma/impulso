// The Worker over HTTP: public routes, the OAuth connection flow an MCP client goes through, and
// tool calls with the token it ends with. Sign-in uses the local development identity.
import { exports } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { toolLogEntry } from '../src/server.ts';

const ORIGIN = 'http://localhost:8787';
const REDIRECT = 'http://localhost:9999/callback';
const fetchWorker = (path: string, init?: RequestInit) =>
  exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { redirect: 'manual', ...init }),
  );

const base64url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

/** Reads an MCP reply, which may come as JSON or as a one-message event stream. */
async function rpcResult(response: Response) {
  const text = await response.text();
  const json = response.headers
    .get('content-type')
    ?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('')
    : text;
  return JSON.parse(json) as {
    result?: Record<string, unknown>;
    error?: unknown;
  };
}

function rpc(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
) {
  return fetchWorker('/mcp', {
    method: 'POST',
    headers: {
      // A real HTTP request always carries Host; an in-process Request does not.
      Host: new URL(ORIGIN).host,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

/** Goes through client registration, the approval page and the token exchange. */
async function connect(
  decision: 'approve' | 'deny',
  { register = '/oauth/register', scope = 'impulso' } = {},
) {
  const registered = await fetchWorker(register, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test <client>',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(registered.status).toBe(201);
  const { client_id } = await registered.json<{ client_id: string }>();

  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const challenge = base64url(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
  );
  const query = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'client-state',
    scope,
    resource: `${ORIGIN}/mcp`,
  });
  const page = await fetchWorker(`/authorize?${query}`);
  expect(page.status).toBe(200);
  expect(page.headers.get('x-frame-options')).toBe('DENY');
  // Browsers apply form-action to the redirects after the approval post, which
  // leave this origin for the sign-in and then the client's return address.
  expect(page.headers.get('content-security-policy')).not.toContain('form-action');
  const html = await page.text();
  // The client chose its own name, so it must reach the page escaped.
  expect(html).toContain('Test &#60;client&#62; wants to connect');
  expect(html).toContain('Allow connection');
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1];
  const cookie = page.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');

  const answered = await fetchWorker('/authorize', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: cookie,
      Origin: ORIGIN,
    },
    body: new URLSearchParams({ handle, decision }),
  });
  expect(answered.status).toBe(302);
  const back = new URL(answered.headers.get('location')!);
  expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
  expect(back.searchParams.get('state')).toBe('client-state');
  return { client_id, verifier, back };
}

describe('public routes', () => {
  it('reports health and shows the home page', async () => {
    const health = await fetchWorker('/health');
    expect(await health.json()).toEqual({ status: 'ok', service: 'Impulso' });
    const home = await fetchWorker('/');
    expect(home.headers.get('content-security-policy')).toContain(
      "frame-ancestors 'none'",
    );
    expect(await home.text()).toContain(`${ORIGIN}/mcp`);
  });

  it('points an unauthenticated MCP client at the authorization server', async () => {
    const refused = await fetchWorker('/mcp', { method: 'POST', body: '{}' });
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain(
      'resource_metadata=',
    );
    const forged = await rpc('not-a-real-token', 'tools/list');
    expect(forged.status).toBe(401);

    const resource = await fetchWorker(
      '/.well-known/oauth-protected-resource/mcp',
    );
    expect(await resource.json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: [ORIGIN],
    });
    const server = await fetchWorker('/.well-known/oauth-authorization-server');
    expect(await server.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
    });
  });
});

describe('connecting an MCP client', () => {
  it('answers a malformed approval with a page, not a crash', async () => {
    const response = await fetchWorker('/authorize', { method: 'POST' });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Start the connection again');
  });

  it('returns access_denied when the person declines', async () => {
    const { back } = await connect('deny');
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('code')).toBeNull();
  });

  it('issues a token after approval and serves the tools with it', async () => {
    const { client_id, verifier, back } = await connect('approve');
    const code = back.searchParams.get('code')!;
    expect(code).toBeTruthy();
    const exchanged = await fetchWorker('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id,
        redirect_uri: REDIRECT,
        resource: `${ORIGIN}/mcp`,
      }),
    });
    expect(exchanged.status).toBe(200);
    const { access_token } = await exchanged.json<{ access_token: string }>();

    const listed = await rpcResult(await rpc(access_token, 'tools/list'));
    const tools = listed.result!.tools as { name: string }[];
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_context',
      'get_summary',
      'list_transactions',
      'manage_account',
      'manage_category',
      'manage_payee',
      'manage_project',
      'manage_workspace',
      'record_transaction',
      'update_transaction',
    ]);

    const context = await rpcResult(
      await rpc(access_token, 'tools/call', {
        name: 'get_context',
        arguments: {},
      }),
    );
    expect(context.result!.structuredContent).toEqual({
      setup_required: true,
      workspaces: [],
    });

    const invalid = await rpcResult(
      await rpc(access_token, 'tools/call', {
        name: 'manage_workspace',
        arguments: {
          action: 'create',
          name: 'Yo',
          currency: 'MXN',
          timezone: 'Mars/Olympus',
        },
      }),
    );
    expect(invalid.result!.isError).toBe(true);
    expect(JSON.stringify(invalid.result!.content)).toContain(
      'invalid_timezone',
    );
  });

  it('serves a client that skips discovery and asks for other scopes', async () => {
    // Muse registers at /register, exchanges at /token and asks for mcp:* scopes.
    const { client_id, verifier, back } = await connect('approve', {
      register: '/register',
      scope: 'mcp:tools mcp:resources mcp:prompts',
    });
    const exchanged = await fetchWorker('/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        code_verifier: verifier,
        client_id,
        redirect_uri: REDIRECT,
      }),
    });
    expect(exchanged.status).toBe(200);
    const { access_token, scope } = await exchanged.json<{
      access_token: string;
      scope: string;
    }>();
    expect(scope).toBe('impulso');
    const listed = await rpcResult(await rpc(access_token, 'tools/list'));
    expect(listed.result!.tools).toHaveLength(10);
  });

  it('logs each tool call without its input or result', async () => {
    const { client_id, verifier, back } = await connect('approve');
    const exchanged = await fetchWorker('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code')!,
        code_verifier: verifier,
        client_id,
        redirect_uri: REDIRECT,
        resource: `${ORIGIN}/mcp`,
      }),
    });
    const { access_token } = await exchanged.json<{ access_token: string }>();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await rpcResult(
        await rpc(access_token, 'tools/call', {
          name: 'manage_workspace',
          arguments: {
            action: 'create',
            name: 'Secret workspace name',
            currency: 'MXN',
            timezone: 'Mars/Olympus',
          },
        }),
      );
      const entries = log.mock.calls
        .map(([entry]) => entry as Record<string, unknown>)
        .filter((entry) => entry?.event === 'tool_call');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        tool: 'manage_workspace',
        action: 'create',
        ok: false,
        code: 'invalid_timezone',
        status: 400,
      });
      expect(entries[0]!.ms).toEqual(expect.any(Number));
      expect(JSON.stringify(entries)).not.toContain('Secret');
    } finally {
      log.mockRestore();
    }
  });
});

describe('the tool call log entry', () => {
  it('records a success with its duration and nothing else', () => {
    expect(
      toolLogEntry('get_context', {}, { ok: true, result: '{"a":1}' }, 12),
    ).toEqual({ event: 'tool_call', tool: 'get_context', ok: true, ms: 12 });
  });

  it('drops an action that is not a short lowercase word', () => {
    const entry = toolLogEntry(
      'manage_payee',
      { action: 'Pay Hugo 500' },
      { ok: true, result: '{}' },
      3,
    );
    expect(entry).not.toHaveProperty('action');
  });
});
