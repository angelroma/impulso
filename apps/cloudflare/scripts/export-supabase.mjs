// Exports the Finance data from the previous PostgreSQL database into one JSON snapshot that
// the Cloudflare Worker's /admin/import route can load. It only reads.
//
//   IMPULSO_EXPORT_DATABASE_URL=postgres://... node apps/cloudflare/scripts/export-supabase.mjs \
//     backups/cloudflare/snapshot.json [--owner <user uuid>]
//
// The snapshot holds personal financial data: keep it under backups/, which git ignores.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import postgres from 'postgres';
import { supabaseRoot2021Ca } from '../../supabase/functions/_shared/supabase_root_ca.ts';

const [output, ...flags] = process.argv.slice(2);
const ownerFlag = flags.indexOf('--owner');
const owner = ownerFlag === -1 ? undefined : flags[ownerFlag + 1];
const url = process.env.IMPULSO_EXPORT_DATABASE_URL;
if (
  !output ||
  output.startsWith('--') ||
  !url ||
  (ownerFlag !== -1 && !owner)
) {
  console.error(
    'Usage: IMPULSO_EXPORT_DATABASE_URL=... node export-supabase.mjs <output.json> [--owner <uuid>]',
  );
  process.exit(1);
}

const hostname = new URL(url).hostname;
const local = ['localhost', '127.0.0.1'].includes(hostname);
const sql = postgres(url, {
  max: 1,
  prepare: false,
  ssl: local ? false : { ca: supabaseRoot2021Ca, rejectUnauthorized: true },
  onnotice: () => {},
});

const stamp = (column) =>
  sql`to_char(${sql(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

try {
  const snapshot = await sql.begin('read only', async (tx) => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
    const owners =
      await tx`SELECT DISTINCT owner_user_id FROM finance.workspaces`;
    if (owners.length > 1 && !owner) {
      throw new Error(
        `The database has ${owners.length} owners; choose one with --owner <uuid>: ` +
          owners.map((row) => row.owner_user_id).join(', '),
      );
    }
    const ownerId = owner ?? owners[0]?.owner_user_id;
    if (!ownerId) throw new Error('The database has no workspaces to export.');
    const mine = tx`workspace_id IN (SELECT id FROM finance.workspaces WHERE owner_user_id = ${ownerId})`;
    const stamps = tx`${stamp('created_at')} AS created_at, ${stamp('updated_at')} AS updated_at`;
    return {
      version: 1,
      workspaces: await tx`
        SELECT id, name, currency, timezone, is_default, ${stamp('archived_at')} AS archived_at,
          ${stamps}
        FROM finance.workspaces WHERE owner_user_id = ${ownerId} ORDER BY created_at, id`,
      accounts: await tx`
        SELECT id, workspace_id, name, type, currency, opening_balance::text AS opening_balance,
          is_default, ${stamp('archived_at')} AS archived_at, ${stamps}
        FROM finance.accounts WHERE ${mine} ORDER BY created_at, id`,
      categories: await tx`
        SELECT id, workspace_id, name, parent_id, kind, ${stamp('archived_at')} AS archived_at,
          ${stamps}
        FROM finance.categories WHERE ${mine} ORDER BY created_at, id`,
      payees: await tx`
        SELECT id, workspace_id, name, default_category_id,
          ${stamp('archived_at')} AS archived_at, ${stamps}
        FROM finance.payees WHERE ${mine} ORDER BY created_at, id`,
      projects: await tx`
        SELECT id, workspace_id, name, status, budget::text AS budget,
          start_date::text AS start_date, end_date::text AS end_date, notes, ${stamps}
        FROM finance.projects WHERE ${mine} ORDER BY created_at, id`,
      transactions: await tx`
        SELECT id, workspace_id, account_id, to_account_id, kind, amount::text AS amount,
          occurred_on::text AS occurred_on, payee_id, category_id, project_id, notes, request_id,
          ${stamp('deleted_at')} AS deleted_at, ${stamps}
        FROM finance.transactions WHERE ${mine} ORDER BY created_at, id`,
    };
  });
  const path = resolve(output);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(snapshot));
  // Counts only: the rows themselves are personal data and stay out of the terminal.
  for (const [table, rows] of Object.entries(snapshot)) {
    if (Array.isArray(rows)) console.log(`${table}: ${rows.length}`);
  }
  console.log(`Snapshot written to ${path}`);
} finally {
  await sql.end();
}
