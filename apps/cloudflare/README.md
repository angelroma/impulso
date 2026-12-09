# Impulso on Cloudflare

One Worker that is both the MCP server and its OAuth authorization server.

- **Tools:** the ten Finance tools, served at `/mcp` with the Agents SDK (`createMcpHandler`).
- **Data:** one `Ledger` Durable Object per person, each with its own SQLite database. Money is
  stored as whole cents. A tool call is one transaction.
- **Sign-in:** the Worker shows an "Allow connection / Deny" page, then hands the browser to
  Cloudflare Access, which signs the person in and applies the Access policy. The verified email
  names the person's ledger.
- **Tokens:** clients, grants and tokens live in the `OAUTH_KV` namespace (Workers OAuth Provider).
- **Backups:** each ledger writes a daily snapshot to the `impulso-backups` R2 bucket.

## Local development

```sh
cp apps/cloudflare/.dev.vars.example apps/cloudflare/.dev.vars
npx nx serve cloudflare        # http://localhost:8790
npx nx run-many -t typecheck test -p cloudflare
```

Locally there is no Cloudflare Access: approving the connection signs you in as `DEV_USER_EMAIL`.
That shortcut only works when `PUBLIC_URL` is a localhost address.

## First deployment

1. **KV namespace.** `npx wrangler kv namespace create OAUTH_KV`, then put the id in
   `wrangler.jsonc`.
   Also create the backup bucket: `npx wrangler r2 bucket create impulso-backups`.
2. **Public URL.** Set `PUBLIC_URL` in `wrangler.jsonc` to the Worker's origin, for example
   `https://impulso.<subdomain>.workers.dev`.
3. **Access application.** In Zero Trust, create a **SaaS application** with **OIDC**:
   - Redirect URL: `<PUBLIC_URL>/callback`
   - Policy: allow only the email addresses that may use Impulso.
   - Identity provider: Google (turn on instant authentication to skip the provider picker).
4. **Secrets.** From the Access application:
   ```sh
   npx wrangler secret put ACCESS_TEAM_DOMAIN     # https://<team>.cloudflareaccess.com
   npx wrangler secret put ACCESS_CLIENT_ID
   npx wrangler secret put ACCESS_CLIENT_SECRET
   ```
5. **Deploy.** `npx nx deploy cloudflare`, then open `<PUBLIC_URL>/health`.
6. **Connect a client** to `<PUBLIC_URL>/mcp` and check `get_context` answers.

## Moving the data from Supabase

The import only works on an empty ledger, so do it before recording anything new.

1. Export (reads only; the file holds personal data and `backups/` is git-ignored):
   ```sh
   IMPULSO_EXPORT_DATABASE_URL=postgres://... \
     node apps/cloudflare/scripts/export-supabase.mjs backups/cloudflare/snapshot.json
   ```
2. Open the import route by setting a long random secret (32+ characters):
   ```sh
   npx wrangler secret put IMPORT_TOKEN
   ```
3. Import into the ledger of the email you sign in with:
   ```sh
   node -e "const fs=require('fs');process.stdout.write(JSON.stringify({email:process.argv[1],snapshot:JSON.parse(fs.readFileSync(process.argv[2],'utf8'))}))" \
     you@example.com backups/cloudflare/snapshot.json > backups/cloudflare/import-body.json
   curl -X POST <PUBLIC_URL>/admin/import \
     -H "Authorization: Bearer <IMPORT_TOKEN>" -H "Content-Type: application/json" \
     --data-binary @backups/cloudflare/import-body.json
   ```
   The reply lists how many rows of each kind were imported.
4. Close the route again: `npx wrangler secret delete IMPORT_TOKEN`.
5. Compare `get_context` balances and a `get_summary` period report with the old server.

## Backups

Each ledger copies itself to the private R2 bucket `impulso-backups`.

- **When:** five minutes after a change; changes made in that time go into the same backup. A
  ledger that has never been backed up is also scheduled the first time it is used.
- **What:** one JSON file per ledger per UTC day, `ledgers/<email, URL-encoded>/<YYYY-MM-DD>.json`.
  A later backup on the same day replaces the file. Days without changes write nothing.
- **How long:** the newest 90 files of each ledger are kept, so a ledger that stops changing keeps
  its last backups for good.
- **Format:** the same snapshot the import reads, including deleted transactions.

The files hold financial data in plain text. Keep the bucket private.

The Durable Object also has Cloudflare's own point-in-time recovery for the last 30 days; the
bucket is the copy that survives losing the object or the Worker.

### Restoring a backup

Restoring replaces everything in the ledger with the file's contents. Anything recorded after
that backup is lost, so download today's file first if the ledger still works.

1. Find the file in the dashboard under R2 → `impulso-backups`, then download it:
   ```sh
   npx wrangler r2 object get "impulso-backups/ledgers/you%40example.com/2026-12-09.json" \
     --remote --file backups/cloudflare/restore.json
   ```
2. Open the import route with a long random secret: `npx wrangler secret put IMPORT_TOKEN`.
3. Send the file with `replace` set:
   ```sh
   node -e "const fs=require('fs');process.stdout.write(JSON.stringify({email:process.argv[1],replace:true,snapshot:JSON.parse(fs.readFileSync(process.argv[2],'utf8'))}))" \
     you@example.com backups/cloudflare/restore.json > backups/cloudflare/import-body.json
   curl -X POST <PUBLIC_URL>/admin/import \
     -H "Authorization: Bearer <IMPORT_TOKEN>" -H "Content-Type: application/json" \
     --data-binary @backups/cloudflare/import-body.json
   ```
   A file that fails to load changes nothing. Without `replace` the route refuses a ledger that
   already has data.
4. Close the route: `npx wrangler secret delete IMPORT_TOKEN`.
5. Check the balances with `get_context`.

## Moving your clients to this server

Every client holds its own connection, so each one has to be switched by hand. Until a client is
switched it keeps writing to Supabase, and those entries never reach this server.

The same three values apply everywhere:

| Setting        | Value                                                  |
| -------------- | ------------------------------------------------------ |
| Server URL     | `<PUBLIC_URL>/mcp`                                     |
| Authentication | OAuth. Leave client ID and secret empty.               |
| Scopes         | `impulso offline_access` (only if the client asks)     |

The client registers itself with the server, so there is nothing to create beforehand.

In every client the steps are the same:

1. **Remove the old Impulso connection** (the one whose address contains `supabase.co`). Editing
   the address is not enough in most clients, because they keep the old sign-in.
2. **Add a new connection** with the values above.
3. **Sign in.** The Impulso page names the client and where it returns to; choose "Allow
   connection". Cloudflare then asks for your email and sends a code. Type the code into that same
   browser window within 10 minutes. Opening the email's link on another device, or finishing
   later, ends with "This authorization was not started in this browser".
4. **Check it.** Ask for your balances. The accounts and totals must match another client that is
   already switched.

Where to find these settings changes with each client's releases; the paths below were right in
December 2026.

### Claude

- **Claude Code and this repository:** already switched in `.mcp.json`. Start a new session, open
  `/mcp`, choose `impulso` and sign in.
- **Claude desktop app and claude.ai:** Settings → Connectors → remove the old Impulso connector →
  Add custom connector → paste the server URL.

### ChatGPT

Custom MCP servers need Developer mode, which is limited to paid plans.

1. Settings → Apps (called Connectors in some versions) → Advanced settings → turn on
   Developer mode.
2. In the same place, delete the old Impulso app.
3. Create app → name it Impulso → paste the server URL → Authentication: OAuth → create.
4. ChatGPT opens the sign-in. Afterwards, enable the app in a chat from the tools menu.

ChatGPT asks for confirmation before tools that change data; that is its own setting, per app.

### Gemini

- **Gemini app (web):** Settings → Connected apps → add a custom app → paste the server URL, then
  sign in. Set it up on the web; it then also works in the mobile app. Google limits custom apps
  by region and account type, so the option may be missing.
- **Gemini CLI:** in `~/.gemini/settings.json` (or `.gemini/settings.json` in a project):

  ```json
  {
    "mcpServers": {
      "impulso": {
        "httpUrl": "<PUBLIC_URL>/mcp",
        "oauth": { "enabled": true, "scopes": ["impulso", "offline_access"] }
      }
    }
  }
  ```

  Then run `/mcp auth impulso` inside the CLI. Its tokens are kept in
  `~/.gemini/mcp-oauth-tokens.json`; delete the old `impulso` entry there if sign-in keeps going
  to Supabase.

### Muse (Meta)

- **Muse app:** there is no form for adding a server. Ask Muse in a chat to remove the old Impulso
  connector, then to add a custom connector for the remote MCP server at the server URL, using
  OAuth. Muse opens the sign-in in a separate prompt; never paste a code or token into the chat.
  Meta does not document this route, so it may not be offered on every account.
- **If Muse insists on a client ID:** Muse skips the server's metadata and goes to the default
  paths `/register`, `/authorize` and `/token`, which this server answers as aliases of its
  `/oauth/*` endpoints. If its form still will not continue without a client ID, register one and
  type the returned `client_id` (leave the secret empty):

  ```powershell
  Invoke-RestMethod -Method Post -Uri <PUBLIC_URL>/oauth/register -ContentType application/json -Body '{"client_name":"Muse","redirect_uris":["https://agent.meta.ai/api/hatch/oauth/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}'
  ```

  A registered client expires after 90 days; register again then. Muse asks for the scopes
  `mcp:tools mcp:resources mcp:prompts`, which this server does not have; it grants `impulso`
  instead, so the scopes need no change.
- **Muse Code:** replace the server URL in its MCP settings file and run its MCP login command
  again.

### If sign-in fails

| What you see                                          | Cause and fix                                                                                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| A page on `supabase.co` or another old address        | The client still has the old connection. Remove it and add the new one.                          |
| "This authorization was not started in this browser"  | More than 10 minutes passed, or the code was entered in another browser. Start again.            |
| Cloudflare says the account has no access             | The email is not in the Access policy. Add it in Zero Trust → Access → Policies.                 |
| The client says it cannot register or find the server | Check the URL ends in `/mcp`, and that `<PUBLIC_URL>/.well-known/oauth-authorization-server` opens. |
| "Invalid client_id"                                    | The client typed an ID this server never issued, or one older than 90 days. Register one as under Muse. |

A new email address gets its own empty ledger. To share one ledger, sign in everywhere with the
same email.

## Differences from the Supabase version

- Amounts in replies always have two decimals (`"0.00"`, where the old server sometimes
  returned `"0"`).
- Same-workspace links (account, payee, category, project) are checked by the tool code and by
  single-column foreign keys, not by composite keys.
- Text search ignores case for every letter in names; in notes it ignores case for unaccented
  letters only.
- Lists sort names by code point, so accented initials come after `z`.
