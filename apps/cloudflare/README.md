# Impulso on Cloudflare

One Worker that is both the MCP server and its OAuth authorization server.

- **Tools:** the ten Finance tools, served at `/mcp` with the Agents SDK (`createMcpHandler`).
- **Data:** one `Ledger` Durable Object per person, each with its own SQLite database. Money is
  stored as whole cents. A tool call is one transaction.
- **Sign-in:** the Worker shows an "Allow connection / Deny" page, then hands the browser to
  Cloudflare Access, which signs the person in and applies the Access policy. The verified email
  names the person's ledger.
- **Tokens:** clients, grants and tokens live in the `OAUTH_KV` namespace (Workers OAuth Provider).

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

## Differences from the Supabase version

- Amounts in replies always have two decimals (`"0.00"`, where the old server sometimes
  returned `"0"`).
- Same-workspace links (account, payee, category, project) are checked by the tool code and by
  single-column foreign keys, not by composite keys.
- Text search ignores case for every letter in names; in notes it ignores case for unaccented
  letters only.
- Lists sort names by code point, so accented initials come after `z`.
