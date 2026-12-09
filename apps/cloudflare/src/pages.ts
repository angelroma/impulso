// The two pages this Worker serves: the home page and the "allow this client?" page. Client
// names, domains and scopes come from the connecting client, so everything is escaped.
import type { ConsentDescription } from '@cloudflare/workers-oauth-provider';

const escape = (value: string) =>
  value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

const STYLES = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.5; }
  body { margin: 0; display: grid; place-items: center; min-height: 100vh; padding: 1.5rem; }
  main { max-width: 34rem; }
  .brand { font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; opacity: 0.7; }
  h1 { font-size: 1.6rem; line-height: 1.25; margin: 0.25rem 0 1rem; }
  h2 { font-size: 1.15rem; margin: 1.5rem 0 0.5rem; }
  code { display: block; padding: 0.6rem 0.8rem; border: 1px solid currentColor; border-radius: 0.4rem;
    overflow-wrap: anywhere; opacity: 0.85; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 0.25rem 1rem; }
  dt { opacity: 0.7; } dd { margin: 0; overflow-wrap: anywhere; }
  .warning { border-left: 3px solid currentColor; padding-left: 0.8rem; }
  .actions { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
  button { font: inherit; padding: 0.6rem 1.1rem; border-radius: 0.4rem; border: 1px solid currentColor;
    background: CanvasText; color: Canvas; cursor: pointer; }
  button.secondary { background: transparent; color: inherit; }
`;

const SECURITY_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  // No form-action directive: browsers apply it to every redirect that follows
  // a form post, and approving a connection redirects to Cloudflare Access and
  // then to the client's own return address.
  'Content-Security-Policy':
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escape(title)}</title>
    <style>${STYLES}</style>
  </head>
  <body>
    <main>
      <p class="brand">Impulso</p>
      ${body}
    </main>
  </body>
</html>`;
}

/** Adds the page headers to any the OAuth helpers already set (cookies, no framing). */
export function htmlResponse(
  html: string,
  status = 200,
  headers = new Headers(),
): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    headers.set(name, value);
  return new Response(html, { status, headers });
}

export function homePage(mcpUrl: string): string {
  return page(
    'Impulso — Connect your client',
    `<h1>Connect. Then continue in your conversation.</h1>
      <p>Use Impulso from an MCP client that supports OAuth. Account setup happens in your
        conversation.</p>
      <h2>MCP server</h2>
      <code>${escape(mcpUrl)}</code>
      <p>Add this server in a compatible MCP client. When it asks to connect, review its access
        and sign in.</p>`,
  );
}

export function consentPage(
  details: ConsentDescription,
  handle: string,
): string {
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : 'This client registered itself; its name is not verified.';
  return page(
    `Impulso — Allow ${details.clientName}`,
    `<h1>${escape(details.clientName)} wants to connect</h1>
      <p>Only approve a client whose connection you just started. ${origin}</p>
      <dl>
        <dt>Return address</dt>
        <dd>${escape(details.redirectHost)}</dd>
      </dl>
      ${
        details.redirectIsLoopback
          ? `<p class="warning"><strong>This sends access to an app on your computer.</strong>
            Continue only if you just started connecting from it.</p>`
          : ''
      }
      <p>This connection can read and update your Impulso workspaces, accounts and transactions
        when you ask in the conversation.</p>
      <form method="post" class="actions">
        <input type="hidden" name="handle" value="${escape(handle)}" />
        <button name="decision" value="approve">Allow connection</button>
        <button name="decision" value="deny" class="secondary">Deny</button>
      </form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return page(
    `Impulso — ${title}`,
    `<h1>${escape(title)}</h1><p>${escape(message)}</p>`,
  );
}
