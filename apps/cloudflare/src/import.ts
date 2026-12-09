// One-time import of a snapshot exported from the previous PostgreSQL database
// (scripts/export-supabase.mjs). Rows keep their ids and timestamps; decimals become whole cents.
import { z } from 'zod';
import { type Db, nameKey, q } from './db.ts';
import { ApiError } from './errors.ts';
import { toCents } from './money.ts';

const id = z.string().uuid();
const stamp = z.string().datetime({ offset: true });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const decimal = z.string().regex(/^-?\d{1,12}(\.\d{1,2})?$/);
const stamps = { created_at: stamp, updated_at: stamp };

export const snapshotSchema = z.object({
  version: z.literal(1),
  workspaces: z.array(
    z.object({
      id,
      name: z.string(),
      currency: z.string(),
      timezone: z.string(),
      is_default: z.boolean(),
      archived_at: stamp.nullable(),
      ...stamps,
    }),
  ),
  accounts: z.array(
    z.object({
      id,
      workspace_id: id,
      name: z.string(),
      type: z.string(),
      currency: z.string(),
      opening_balance: decimal,
      is_default: z.boolean(),
      archived_at: stamp.nullable(),
      ...stamps,
    }),
  ),
  categories: z.array(
    z.object({
      id,
      workspace_id: id,
      name: z.string(),
      parent_id: id.nullable(),
      kind: z.string(),
      archived_at: stamp.nullable(),
      ...stamps,
    }),
  ),
  payees: z.array(
    z.object({
      id,
      workspace_id: id,
      name: z.string(),
      default_category_id: id.nullable(),
      archived_at: stamp.nullable(),
      ...stamps,
    }),
  ),
  projects: z.array(
    z.object({
      id,
      workspace_id: id,
      name: z.string(),
      status: z.string(),
      budget: decimal.nullable(),
      start_date: day.nullable(),
      end_date: day.nullable(),
      notes: z.string().nullable(),
      ...stamps,
    }),
  ),
  transactions: z.array(
    z.object({
      id,
      workspace_id: id,
      account_id: id,
      to_account_id: id.nullable(),
      kind: z.string(),
      amount: decimal,
      occurred_on: day,
      payee_id: id.nullable(),
      category_id: id.nullable(),
      project_id: id.nullable(),
      notes: z.string().nullable(),
      request_id: id,
      deleted_at: stamp.nullable(),
      ...stamps,
    }),
  ),
});

export type Snapshot = z.infer<typeof snapshotSchema>;

/** Timestamps are stored in one canonical form so they sort as text. */
const iso = (value: string) => new Date(value).toISOString();
const isoOrNull = (value: string | null) =>
  value === null ? null : iso(value);

/**
 * Loads a snapshot and returns how many rows of each kind it wrote. The ledger must be empty,
 * unless `replace` is set: then everything in it is deleted first, to restore a backup. Run it
 * inside one transaction, so a snapshot that fails to load leaves the ledger as it was.
 */
export function importSnapshot(
  db: Db,
  raw: unknown,
  options: { replace?: boolean } = {},
): Record<string, number> {
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(
      400,
      'invalid_snapshot',
      `${issue?.path.join('.') || 'snapshot'}: ${issue?.message ?? 'invalid value'}`,
    );
  }
  const snapshot = parsed.data;
  if (options.replace) {
    // Children before the rows they point at.
    db.run(q`DELETE FROM transactions`);
    db.run(q`DELETE FROM projects`);
    db.run(q`DELETE FROM payees`);
    db.run(q`DELETE FROM categories WHERE parent_id IS NOT NULL`);
    db.run(q`DELETE FROM categories`);
    db.run(q`DELETE FROM accounts`);
    db.run(q`DELETE FROM workspaces`);
  } else if (db.first(q`SELECT 1 FROM workspaces LIMIT 1`)) {
    throw new ApiError(
      409,
      'ledger_not_empty',
      'This ledger already has data; nothing was imported.',
    );
  }
  for (const row of snapshot.workspaces) {
    db.run(q`
      INSERT INTO workspaces (id, name, name_key, currency, timezone, is_default, archived_at,
        created_at, updated_at)
      VALUES (${row.id}, ${row.name}, ${nameKey(row.name)}, ${row.currency}, ${row.timezone},
        ${row.is_default}, ${isoOrNull(row.archived_at)}, ${iso(row.created_at)},
        ${iso(row.updated_at)})`);
  }
  for (const row of snapshot.accounts) {
    db.run(q`
      INSERT INTO accounts (id, workspace_id, name, name_key, type, currency, opening_balance,
        is_default, archived_at, created_at, updated_at)
      VALUES (${row.id}, ${row.workspace_id}, ${row.name}, ${nameKey(row.name)}, ${row.type},
        ${row.currency}, ${toCents(row.opening_balance)}, ${row.is_default},
        ${isoOrNull(row.archived_at)}, ${iso(row.created_at)}, ${iso(row.updated_at)})`);
  }
  // Parents first, so every subcategory finds the category it hangs on.
  const categories = [...snapshot.categories].sort(
    (a, b) => Number(a.parent_id !== null) - Number(b.parent_id !== null),
  );
  for (const row of categories) {
    db.run(q`
      INSERT INTO categories (id, workspace_id, name, name_key, parent_id, kind, archived_at,
        created_at, updated_at)
      VALUES (${row.id}, ${row.workspace_id}, ${row.name}, ${nameKey(row.name)}, ${row.parent_id},
        ${row.kind}, ${isoOrNull(row.archived_at)}, ${iso(row.created_at)},
        ${iso(row.updated_at)})`);
  }
  for (const row of snapshot.payees) {
    db.run(q`
      INSERT INTO payees (id, workspace_id, name, name_key, default_category_id, archived_at,
        created_at, updated_at)
      VALUES (${row.id}, ${row.workspace_id}, ${row.name}, ${nameKey(row.name)},
        ${row.default_category_id}, ${isoOrNull(row.archived_at)}, ${iso(row.created_at)},
        ${iso(row.updated_at)})`);
  }
  for (const row of snapshot.projects) {
    db.run(q`
      INSERT INTO projects (id, workspace_id, name, name_key, status, budget, start_date,
        end_date, notes, created_at, updated_at)
      VALUES (${row.id}, ${row.workspace_id}, ${row.name}, ${nameKey(row.name)}, ${row.status},
        ${row.budget === null ? null : toCents(row.budget)}, ${row.start_date}, ${row.end_date},
        ${row.notes}, ${iso(row.created_at)}, ${iso(row.updated_at)})`);
  }
  let newest = 0;
  for (const row of snapshot.transactions) {
    db.run(q`
      INSERT INTO transactions (id, workspace_id, account_id, to_account_id, kind, amount,
        occurred_on, payee_id, category_id, project_id, notes, request_id, deleted_at,
        created_at, updated_at)
      VALUES (${row.id}, ${row.workspace_id}, ${row.account_id}, ${row.to_account_id},
        ${row.kind}, ${toCents(row.amount)}, ${row.occurred_on}, ${row.payee_id},
        ${row.category_id}, ${row.project_id}, ${row.notes}, ${row.request_id},
        ${isoOrNull(row.deleted_at)}, ${iso(row.created_at)}, ${iso(row.updated_at)})`);
    newest = Math.max(newest, Date.parse(row.created_at));
  }
  // New transactions must sort after every imported one.
  db.run(q`UPDATE clock SET last_ms = max(last_ms, ${newest})`);
  return {
    workspaces: snapshot.workspaces.length,
    accounts: snapshot.accounts.length,
    categories: snapshot.categories.length,
    payees: snapshot.payees.length,
    projects: snapshot.projects.length,
    transactions: snapshot.transactions.length,
  };
}
