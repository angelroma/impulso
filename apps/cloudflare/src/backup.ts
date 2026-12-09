// Backups: a ledger writes itself to the BACKUPS bucket as one JSON snapshot per day, in the same
// format the import reads (import.ts), so any backup can be loaded back with /admin/import.
import { type Db, q, withBooleans } from './db.ts';
import type { Snapshot } from './import.ts';
import { withMoney } from './money.ts';

/** How long after a change the backup is written; later changes in that time ride along. */
export const BACKUP_DELAY_MS = 5 * 60 * 1000;
/** Daily files kept per ledger. A day without changes writes no file. */
export const BACKUPS_KEPT = 90;

/** Reads the whole ledger as a snapshot. Run it inside one transaction. */
export function exportSnapshot(db: Db): Snapshot {
  const flags = <T extends Record<string, unknown>>(rows: T[]) =>
    rows.map((row) => withBooleans(row, 'is_default'));
  return {
    version: 1,
    workspaces: flags(
      db.all<Snapshot['workspaces'][number]>(q`
        SELECT id, name, currency, timezone, is_default, archived_at, created_at, updated_at
        FROM workspaces ORDER BY created_at, id`),
    ),
    accounts: flags(
      db.all<Snapshot['accounts'][number]>(q`
        SELECT id, workspace_id, name, type, currency, opening_balance, is_default, archived_at,
          created_at, updated_at
        FROM accounts ORDER BY created_at, id`),
    ).map((row) => withMoney(row, 'opening_balance')),
    categories: db.all<Snapshot['categories'][number]>(q`
      SELECT id, workspace_id, name, parent_id, kind, archived_at, created_at, updated_at
      FROM categories ORDER BY created_at, id`),
    payees: db.all<Snapshot['payees'][number]>(q`
      SELECT id, workspace_id, name, default_category_id, archived_at, created_at, updated_at
      FROM payees ORDER BY created_at, id`),
    projects: db
      .all<Snapshot['projects'][number]>(
        q`
      SELECT id, workspace_id, name, status, budget, start_date, end_date, notes, created_at,
        updated_at
      FROM projects ORDER BY created_at, id`,
      )
      .map((row) => withMoney(row, 'budget')),
    transactions: db
      .all<Snapshot['transactions'][number]>(
        q`
      SELECT id, workspace_id, account_id, to_account_id, kind, amount, occurred_on, payee_id,
        category_id, project_id, notes, request_id, deleted_at, created_at, updated_at
      FROM transactions ORDER BY created_at, id`,
      )
      .map((row) => withMoney(row, 'amount')),
  };
}

/** "ledgers/<ledger>/" - every backup of one ledger lives under this prefix. */
export function backupPrefix(ledger: string): string {
  return `ledgers/${encodeURIComponent(ledger)}/`;
}

/** One file per UTC day; a second backup on the same day replaces the first. */
export function backupKey(ledger: string, at: Date): string {
  return `${backupPrefix(ledger)}${at.toISOString().slice(0, 10)}.json`;
}

/** Writes the snapshot and drops the oldest files beyond BACKUPS_KEPT. Returns the key written. */
export async function saveBackup(
  bucket: R2Bucket,
  ledger: string,
  snapshot: Snapshot,
  at: Date,
): Promise<string> {
  const key = backupKey(ledger, at);
  await bucket.put(key, JSON.stringify(snapshot), {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: {
      saved_at: at.toISOString(),
      transactions: String(snapshot.transactions.length),
    },
  });
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: backupPrefix(ledger), cursor });
    keys.push(...page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  // Keys end in an ISO date, so text order is date order.
  const expired = keys.sort().slice(0, Math.max(0, keys.length - BACKUPS_KEPT));
  if (expired.length > 0) await bucket.delete(expired);
  return key;
}
