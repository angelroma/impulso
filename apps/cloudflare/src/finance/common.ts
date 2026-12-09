// Shared types, errors and lookups for the Finance tools. Every helper runs inside the caller's
// transaction, on the signed-in user's own ledger database.
import {
  type Db,
  Fragment,
  list,
  nameKey,
  nothing,
  q,
  type Row,
  withBooleans,
} from '../db.ts';
import { ApiError } from '../errors.ts';
import { withMoney } from '../money.ts';

export type { Db, Row };

/**
 * One action of a tool (create, update, archive...). Each tool maps its `action` field to one of
 * these, so every action is a short function of its own instead of a branch in a long one.
 */
export type Action<Input> = (db: Db, input: Input) => Row;

export interface Workspace {
  id: string;
  name: string;
  currency: string;
  timezone: string;
  is_default: boolean;
}

export interface Account {
  id: string;
  workspace_id: string;
  name: string;
  type: string;
  currency: string;
  archived_at: string | null;
}

export const fail = (status: number, code: string, message: string) =>
  new ApiError(status, code, message);
export const notFound = (thing: string) =>
  fail(404, 'not_found', `${thing} was not found.`);
export const required = (field: string, action: string) =>
  fail(400, 'missing_field', `${field} is required to ${action}.`);

/** Drops null fields so tool results stay short. */
export function compact(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row).filter(([, value]) => value !== null),
  );
}

/** Keeps only provided fields for an UPDATE; refuses an empty change. */
export function definedFields(
  values: Record<string, unknown>,
): Record<string, unknown> {
  const changes = Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(changes).length === 0) {
    throw fail(
      400,
      'nothing_to_change',
      'Provide at least one field to change.',
    );
  }
  // A renamed row keeps its case-insensitive key in step.
  if (typeof changes.name === 'string')
    changes.name_key = nameKey(changes.name);
  return changes;
}

/** Refuses calendar dates that do not exist, such as 2026-02-30. */
export function checkDate(date: string | null | undefined): void {
  if (date === null || date === undefined) return;
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
    throw fail(400, 'invalid_date', 'A date is invalid.');
  }
}

const WORKSPACE_COLUMNS = new Fragment(
  'id, name, currency, timezone, is_default',
  [],
);

export function workspaceRow(row: Row): Workspace {
  return withBooleans(row, 'is_default') as unknown as Workspace;
}

/** The active workspace by id, or the default workspace when no id is given. */
export function resolveWorkspace(
  db: Db,
  workspaceId: string | undefined,
): Workspace {
  const row = workspaceId
    ? db.first(q`
      SELECT ${WORKSPACE_COLUMNS} FROM workspaces
      WHERE id = ${workspaceId} AND archived_at IS NULL`)
    : db.first(q`
      SELECT ${WORKSPACE_COLUMNS} FROM workspaces
      WHERE is_default = 1 AND archived_at IS NULL`);
  if (row) return workspaceRow(row);
  if (workspaceId) throw notFound('The workspace');
  throw fail(
    409,
    'setup_required',
    'Create a workspace first with manage_workspace.',
  );
}

/** Today's date in a time zone, as YYYY-MM-DD. */
export function today(timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function validTimezone(timezone: string): void {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
  } catch {
    throw fail(
      400,
      'invalid_timezone',
      'Use an IANA time zone such as America/Mexico_City.',
    );
  }
}

export function validCurrency(db: Db, currency: string): void {
  if (!db.first(q`SELECT 1 FROM currencies WHERE code = ${currency}`)) {
    throw fail(
      400,
      'unsupported_currency',
      `The currency ${currency} is not supported.`,
    );
  }
}

export function findAccount(
  db: Db,
  workspaceId: string,
  accountId: string,
): Account {
  const account = db.first<Account>(q`
    SELECT id, workspace_id, name, type, currency, archived_at FROM accounts
    WHERE id = ${accountId} AND workspace_id = ${workspaceId}`);
  if (!account) throw notFound('The account');
  return account;
}

/** A usable account: the given one (optionally allowing archived) or the workspace default. */
export function activeAccount(
  db: Db,
  workspaceId: string,
  accountId?: string,
  allowArchived = false,
): Account {
  if (accountId) {
    const account = findAccount(db, workspaceId, accountId);
    if (account.archived_at && !allowArchived) {
      throw fail(409, 'account_archived', 'That account is archived.');
    }
    return account;
  }
  const account = db.first<Account>(q`
    SELECT id, workspace_id, name, type, currency, archived_at FROM accounts
    WHERE workspace_id = ${workspaceId} AND is_default = 1 AND archived_at IS NULL`);
  if (!account) {
    throw fail(
      409,
      'account_required',
      'Choose an account; this workspace has no default account.',
    );
  }
  return account;
}

export function activeCategory(
  db: Db,
  workspaceId: string,
  categoryId: string,
  kind?: string,
): string {
  const category = db.first<{ id: string; kind: string }>(q`
    SELECT id, kind FROM categories
    WHERE id = ${categoryId} AND workspace_id = ${workspaceId} AND archived_at IS NULL`);
  if (!category) throw notFound('The category');
  if (kind && category.kind !== kind) {
    throw fail(
      409,
      'category_kind_mismatch',
      `That is not an ${kind} category.`,
    );
  }
  return category.id;
}

export function activeProject(
  db: Db,
  workspaceId: string,
  projectId: string,
): string {
  const project = db.first<{ status: string }>(q`
    SELECT status FROM projects WHERE id = ${projectId} AND workspace_id = ${workspaceId}`);
  if (!project) throw notFound('The project');
  if (project.status !== 'active')
    throw fail(409, 'project_closed', 'That project is closed.');
  return projectId;
}

export interface Payee {
  id: string;
  default_category_id: string | null;
}

/** Finds an active payee by name (case-insensitive) or creates it. */
export function payeeByName(db: Db, workspaceId: string, name: string): Payee {
  const existing = db.first<Payee>(q`
    SELECT id, default_category_id FROM payees
    WHERE workspace_id = ${workspaceId} AND name_key = ${nameKey(name)} AND archived_at IS NULL`);
  if (existing) return existing;
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO payees (id, workspace_id, name, name_key, created_at, updated_at)
    VALUES (${id}, ${workspaceId}, ${name}, ${nameKey(name)}, ${db.now}, ${db.now})`);
  return { id, default_category_id: null };
}

/**
 * Maps a category to the same name and kind in another workspace, creating it when missing. A new
 * subcategory keeps its parent when the target's category of that name is top-level.
 */
export function mapCategory(
  db: Db,
  categoryId: string | null,
  targetWorkspaceId: string,
): string | null {
  if (!categoryId) return null;
  const source = db.first<{
    name: string;
    kind: string;
    parent_id: string | null;
  }>(q`
    SELECT name, kind, parent_id FROM categories WHERE id = ${categoryId}`);
  if (!source) return null;
  const existing = db.first<{ id: string }>(q`
    SELECT id FROM categories
    WHERE workspace_id = ${targetWorkspaceId} AND kind = ${source.kind}
      AND name_key = ${nameKey(source.name)} AND archived_at IS NULL`);
  if (existing) return existing.id;
  const parentId = mapCategory(db, source.parent_id, targetWorkspaceId);
  const parent = parentId
    ? db.first<{ id: string }>(q`
      SELECT id FROM categories WHERE id = ${parentId} AND parent_id IS NULL`)
    : undefined;
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO categories (id, workspace_id, name, name_key, kind, parent_id, created_at,
      updated_at)
    VALUES (${id}, ${targetWorkspaceId}, ${source.name}, ${nameKey(source.name)}, ${source.kind},
      ${parent?.id ?? null}, ${db.now}, ${db.now})`);
  return id;
}

export function mapPayee(
  db: Db,
  payeeId: string | null,
  targetWorkspaceId: string,
) {
  if (!payeeId) return null;
  const source = db.first<{ name: string }>(
    q`SELECT name FROM payees WHERE id = ${payeeId}`,
  );
  return source ? payeeByName(db, targetWorkspaceId, source.name).id : null;
}

/**
 * Balance = opening balance + income - expenses - transfers out + transfers in, for the active
 * accounts of a workspace. Every balance and total is read through this one query, so they
 * cannot drift apart. Balances are in cents here.
 */
function balanceRows(workspaceId: string, accountIds?: string[]): Fragment {
  const only = accountIds ? q`AND a.id IN ${list(accountIds)}` : nothing;
  return q`
    SELECT a.id, a.name, a.name_key, a.type, a.currency, a.is_default,
      a.opening_balance + COALESCE(SUM(
        CASE
          WHEN t.kind = 'income' AND t.account_id = a.id THEN t.amount
          WHEN t.account_id = a.id THEN -t.amount
          WHEN t.to_account_id = a.id THEN t.amount
        END), 0) AS balance
    FROM accounts a
    LEFT JOIN transactions t ON t.workspace_id = a.workspace_id AND t.deleted_at IS NULL
      AND (t.account_id = a.id OR t.to_account_id = a.id)
    WHERE a.workspace_id = ${workspaceId} AND a.archived_at IS NULL ${only}
    GROUP BY a.id`;
}

export function accountBalances(
  db: Db,
  workspaceId: string,
  accountId?: string,
): Row[] {
  return db
    .all(
      q`
    SELECT b.id, b.name, b.type, b.currency, b.is_default, b.balance
    FROM (${balanceRows(workspaceId, accountId ? [accountId] : undefined)}) b
    ORDER BY b.is_default DESC, b.name_key`,
    )
    .map((row) => withMoney(withBooleans(row, 'is_default'), 'balance'));
}

/** The sum of the active account balances per currency; computed on read, never stored. */
export function balanceTotals(db: Db, workspaceId: string): Row[] {
  return db
    .all(
      q`
    SELECT b.currency, SUM(b.balance) AS balance, count(*) AS accounts
    FROM (${balanceRows(workspaceId)}) b GROUP BY b.currency ORDER BY b.currency`,
    )
    .map((row) => withMoney(row, 'balance'));
}

/** One notice per card or loan among `accountIds` whose balance is above zero. */
export function liabilityNotices(
  db: Db,
  workspaceId: string,
  accountIds: (string | null)[],
): string[] {
  const ids = accountIds.filter((id): id is string => id !== null);
  if (ids.length === 0) return [];
  const rows = db.all<{ name: string; balance: number; currency: string }>(q`
    SELECT b.name, b.balance, b.currency
    FROM (${balanceRows(workspaceId, ids)}) b
    JOIN account_types ty ON ty.code = b.type AND ty.is_liability = 1
    WHERE b.balance > 0 ORDER BY b.name_key`);
  return rows.map((row) => {
    const { balance } = withMoney(row, 'balance') as unknown as {
      balance: string;
    };
    return (
      `${row.name} is a card or loan and its balance is now above zero ` +
      `(${balance} ${row.currency}): check whether it is an overpayment or needs correcting.`
    );
  });
}

/** How many transactions (deleted ones included) carry a category or payee. */
export function transactionsUsing(
  db: Db,
  column: 'category_id' | 'payee_id',
  id: string,
): number {
  const query =
    column === 'category_id'
      ? q`SELECT count(*) AS count FROM transactions WHERE category_id = ${id}`
      : q`SELECT count(*) AS count FROM transactions WHERE payee_id = ${id}`;
  return db.first<{ count: number }>(query)!.count;
}

/** Adds `notices` to a reply only when there is something to tell the user. */
export function withNotices(reply: Row, notices: string[]): Row {
  return notices.length > 0 ? { ...reply, notices } : reply;
}

const SPENT = new Fragment(
  `(COALESCE(SUM(t.amount) FILTER (WHERE t.kind = 'expense'), 0)
    - COALESCE(SUM(t.amount) FILTER (WHERE t.kind = 'income'), 0))`,
  [],
);

/**
 * Spent = expenses - refunds; remaining = budget - spent. Counts accounts in `currency` only;
 * tagged transactions in other currencies are reported apart in `excluded`.
 */
export function projectProgress(
  db: Db,
  workspaceId: string,
  currency: string,
  activeOnly: boolean,
): Row[] {
  const status = activeOnly ? q`AND pr.status = 'active'` : nothing;
  const excluded = db.all<{
    project_id: string;
    currency: string;
    count: number;
    spent: number;
  }>(
    q`
    SELECT t.project_id, a.currency, count(*) AS count, ${SPENT} AS spent
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id AND a.currency <> ${currency}
    WHERE t.workspace_id = ${workspaceId} AND t.project_id IS NOT NULL AND t.deleted_at IS NULL
      AND t.kind <> 'transfer'
    GROUP BY t.project_id, a.currency ORDER BY a.currency`,
  );
  const rows = db.all(q`
    SELECT pr.id, pr.name, pr.status, pr.budget, pr.start_date, pr.end_date,
      ${SPENT} AS spent, pr.budget - ${SPENT} AS remaining
    FROM projects pr
    LEFT JOIN transactions t ON t.project_id = pr.id AND t.deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = t.account_id AND a.currency = ${currency})
    WHERE pr.workspace_id = ${workspaceId} ${status}
    GROUP BY pr.id ORDER BY pr.name_key`);
  return rows.map((row) => {
    const apart = excluded
      .filter((other) => other.project_id === row.id)
      .map(({ currency, count, spent }) =>
        withMoney({ currency, count, spent }, 'spent'),
      );
    const project = compact(withMoney(row, 'budget', 'spent', 'remaining'));
    return apart.length > 0 ? { ...project, excluded: apart } : project;
  });
}

/** One transaction with names instead of ids, ready to show the user. */
export function loadTransaction(db: Db, transactionId: string): Row {
  const row = db.first(q`
    SELECT t.id, t.kind, t.amount, a.currency, t.occurred_on AS date,
      w.name AS workspace, a.name AS account, ta.name AS to_account, p.name AS payee,
      c.name AS category, pr.name AS project, t.notes,
      CASE WHEN t.deleted_at IS NOT NULL THEN 1 END AS deleted
    FROM transactions t
    JOIN workspaces w ON w.id = t.workspace_id
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.to_account_id
    LEFT JOIN payees p ON p.id = t.payee_id
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN projects pr ON pr.id = t.project_id
    WHERE t.id = ${transactionId}`);
  return compact(withBooleans(withMoney(row!, 'amount'), 'deleted'));
}
