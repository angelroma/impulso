// Read-only views: transaction listing and period summaries.
import type { GetSummaryInput, ListTransactionsInput } from '../contracts.ts';
import { Fragment, nameKey, nothing, q, withBooleans } from '../db.ts';
import { withMoney } from '../money.ts';
import {
  checkDate,
  compact,
  type Db,
  fail,
  findAccount,
  resolveWorkspace,
  type Row,
  today,
  withNotices,
  type Workspace,
} from './common.ts';

const MAX_GROUPS = 100;
const MAX_STATEMENT_ROWS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const invalidCursor = () =>
  fail(400, 'invalid_cursor', 'Use next_cursor exactly as returned.');

/** Reads a next_cursor ("YYYY-MM-DD|transaction id"): the last row of the previous page. */
export function parseCursor(cursor: string): { date: string; id: string } {
  const parts = cursor.split('|');
  const [date, id] = parts;
  const day = new Date(`${date}T00:00:00Z`);
  if (
    parts.length !== 2 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !UUID.test(id) ||
    Number.isNaN(day.getTime()) ||
    day.toISOString().slice(0, 10) !== date
  )
    throw invalidCursor();
  return { date, id };
}

export function listTransactions(db: Db, input: ListTransactionsInput): Row {
  checkDate(input.from);
  checkDate(input.to);
  const workspace = resolveWorkspace(db, input.workspace_id);
  const limit = input.limit ?? 25;
  // Newest first; transactions of the same day go by when they were recorded, the reverse of the
  // period report. The cursor row's creation time places the next page among same-day rows.
  let cursorFilter = nothing;
  if (input.cursor) {
    const cursor = parseCursor(input.cursor);
    const anchor = db.first<{ created_at: string }>(q`
      SELECT created_at FROM transactions WHERE id = ${cursor.id}`);
    if (!anchor) throw invalidCursor();
    cursorFilter = q`
      AND (t.occurred_on, t.created_at, t.id) < (${cursor.date}, ${anchor.created_at}, ${cursor.id})`;
  }
  // Names match through their case-insensitive key; notes rely on LIKE (ASCII case-insensitive).
  const escaped = input.search?.replace(/[\\%_]/g, (match) => `\\${match}`);
  const pattern = escaped ? `%${escaped}%` : null;
  const keyPattern = escaped ? `%${nameKey(escaped)}%` : null;
  const accountFilter = input.account_id
    ? q`AND (t.account_id = ${input.account_id} OR t.to_account_id = ${input.account_id})`
    : nothing;
  const rows = db.all(q`
    SELECT t.id, t.kind, t.amount, a.currency, t.occurred_on AS date,
      a.name AS account, ta.name AS to_account, p.name AS payee, c.name AS category,
      pr.name AS project, t.notes, CASE WHEN t.deleted_at IS NOT NULL THEN 1 END AS deleted
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN accounts ta ON ta.id = t.to_account_id
    LEFT JOIN payees p ON p.id = t.payee_id
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN projects pr ON pr.id = t.project_id
    WHERE t.workspace_id = ${workspace.id}
      ${input.include_deleted ? nothing : q`AND t.deleted_at IS NULL`}
      ${input.from ? q`AND t.occurred_on >= ${input.from}` : nothing}
      ${input.to ? q`AND t.occurred_on <= ${input.to}` : nothing}
      ${accountFilter}
      ${input.category_id ? q`AND t.category_id = ${input.category_id}` : nothing}
      ${input.payee_id ? q`AND t.payee_id = ${input.payee_id}` : nothing}
      ${input.project_id ? q`AND t.project_id = ${input.project_id}` : nothing}
      ${input.kind ? q`AND t.kind = ${input.kind}` : nothing}
      ${
        pattern
          ? q`AND (p.name_key LIKE ${keyPattern} ESCAPE '\\' OR t.notes LIKE ${pattern} ESCAPE '\\'
          OR c.name_key LIKE ${keyPattern} ESCAPE '\\' OR a.name_key LIKE ${keyPattern} ESCAPE '\\'
          OR ta.name_key LIKE ${keyPattern} ESCAPE '\\')`
          : nothing
      }
      ${cursorFilter}
    ORDER BY t.occurred_on DESC, t.created_at DESC, t.id DESC
    LIMIT ${limit + 1}`);
  const page = rows
    .slice(0, limit)
    .map((row) => compact(withBooleans(withMoney(row, 'amount'), 'deleted')));
  const last = page[page.length - 1];
  return {
    workspace: workspace.name,
    transactions: page,
    next_cursor: rows.length > limit && last ? `${last.date}|${last.id}` : null,
  };
}

const INCOME = new Fragment(
  `COALESCE(SUM(t.amount) FILTER (WHERE t.kind = 'income'), 0)`,
  [],
);
const EXPENSE = new Fragment(
  `COALESCE(SUM(t.amount) FILTER (WHERE t.kind = 'expense'), 0)`,
  [],
);
const MEASURES = q`${INCOME} AS income, ${EXPENSE} AS expense, ${INCOME} - ${EXPENSE} AS net,
  count(*) AS count`;
const measured = (row: Row) => withMoney(row, 'income', 'expense', 'net');

/** Income, expense and net per currency for a period; transfers are never counted. */
export function getSummary(db: Db, input: GetSummaryInput): Row {
  checkDate(input.from);
  checkDate(input.to);
  const workspace = resolveWorkspace(db, input.workspace_id);
  const to = input.to ?? today(workspace.timezone);
  const from = input.from ?? `${to.slice(0, 7)}-01`;
  if (from > to)
    throw fail(400, 'invalid_period', 'from must not be after to.');
  if (input.statement) {
    if (input.group_by) {
      throw fail(
        400,
        'invalid_input',
        'A statement cannot be grouped; omit group_by.',
      );
    }
    return statement(db, workspace, from, to, input.account_id);
  }
  if (input.account_id) {
    throw fail(
      400,
      'invalid_input',
      'account_id applies only with statement: true.',
    );
  }
  const base = q`
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN payees p ON p.id = t.payee_id
    LEFT JOIN categories c ON c.id = t.category_id
    LEFT JOIN categories pc ON pc.id = c.parent_id
    LEFT JOIN projects pr ON pr.id = t.project_id
    WHERE t.workspace_id = ${workspace.id} AND t.deleted_at IS NULL AND t.kind <> 'transfer'
      AND t.occurred_on BETWEEN ${from} AND ${to}`;
  const totals = db
    .all(
      q`
    SELECT a.currency, ${MEASURES} ${base} GROUP BY a.currency ORDER BY a.currency`,
    )
    .map(measured);
  if (!input.group_by) return { workspace: workspace.name, from, to, totals };

  const byCategory = input.group_by === 'category';
  const key = {
    category: q`c.name`,
    top_category: q`COALESCE(pc.name, c.name)`,
    payee: q`p.name`,
    project: q`pr.name`,
    account: q`a.name`,
    month: q`substr(t.occurred_on, 1, 7)`,
  }[input.group_by];
  const order =
    input.group_by === 'month'
      ? q`1`
      : q`SUM(t.amount) FILTER (WHERE t.kind = 'expense') DESC NULLS LAST`;
  const groups = db.all(q`
    SELECT ${key} AS key, ${byCategory ? q`pc.name AS parent,` : nothing} a.currency,
      ${MEASURES}
    ${base}
    GROUP BY 1, ${byCategory ? q`pc.name,` : nothing} a.currency
    ORDER BY ${order}
    LIMIT ${MAX_GROUPS + 1}`);
  return withNotices(
    {
      workspace: workspace.name,
      from,
      to,
      totals,
      groups: groups
        .slice(0, MAX_GROUPS)
        .map((group) => compact(measured(group))),
    },
    groups.length > MAX_GROUPS
      ? [`Only the first ${MAX_GROUPS} groups are shown; narrow the period.`]
      : [],
  );
}

/** The day before a YYYY-MM-DD date. */
function dayBefore(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

/**
 * The period report: per currency, the balance carried over from before `from`, every transaction
 * of the period oldest first with a running balance, and the closing balance. It covers one
 * account or all active accounts together, so a report that reaches the last transaction closes
 * on the balances get_context shows. Everything is computed on read in whole cents.
 */
function statement(
  db: Db,
  workspace: Workspace,
  from: string,
  to: string,
  accountId: string | undefined,
): Row {
  const account = accountId ? findAccount(db, workspace.id, accountId) : null;
  const covered = q`
    SELECT id, currency, opening_balance FROM accounts
    WHERE workspace_id = ${workspace.id}
      ${account ? q`AND id = ${account.id}` : q`AND archived_at IS NULL`}`;
  // `change` is what a transaction does to the covered accounts: a transfer between two of them
  // changes nothing, and one that crosses the edge counts only on the covered side.
  const moves = q`
    SELECT t.id, t.occurred_on, t.created_at, t.kind, t.amount, t.notes, t.payee_id,
      t.category_id, t.account_id, t.to_account_id, COALESCE(src.currency, dst.currency) AS currency,
      (CASE WHEN src.id IS NULL THEN 0 WHEN t.kind = 'income' THEN t.amount ELSE -t.amount END
        + CASE WHEN dst.id IS NULL THEN 0 ELSE t.amount END) AS change
    FROM transactions t
    LEFT JOIN covered src ON src.id = t.account_id
    LEFT JOIN covered dst ON dst.id = t.to_account_id
    WHERE t.workspace_id = ${workspace.id} AND t.deleted_at IS NULL
      AND t.occurred_on <= ${to} AND (src.id IS NOT NULL OR dst.id IS NOT NULL)`;
  const opening = q`
    SELECT currency, SUM(opening_balance) AS opening FROM covered GROUP BY currency`;
  const inPeriod = q`m.occurred_on >= ${from}`;
  const totals = db
    .all(
      q`
    WITH covered AS (${covered}), moves AS (${moves}), opening AS (${opening})
    SELECT o.currency,
      o.opening + COALESCE(SUM(m.change) FILTER (WHERE NOT ${inPeriod}), 0) AS opening_balance,
      COALESCE(SUM(m.amount) FILTER (WHERE ${inPeriod} AND m.kind = 'income'), 0) AS income,
      COALESCE(SUM(m.amount) FILTER (WHERE ${inPeriod} AND m.kind = 'expense'), 0) AS expense,
      COALESCE(SUM(m.change) FILTER (WHERE ${inPeriod} AND m.kind = 'transfer'), 0) AS transfers,
      o.opening + COALESCE(SUM(m.change), 0) AS closing_balance,
      count(m.id) FILTER (WHERE ${inPeriod}) AS count
    FROM opening o LEFT JOIN moves m ON m.currency = o.currency
    GROUP BY o.currency, o.opening ORDER BY o.currency`,
    )
    .map((row) =>
      withMoney(
        row,
        'opening_balance',
        'income',
        'expense',
        'transfers',
        'closing_balance',
      ),
    );
  // The running balance adds up from the very first transaction, then only the period is kept.
  const rows = db
    .all(
      q`
    WITH covered AS (${covered}), moves AS (${moves}), opening AS (${opening}),
    running AS (
      SELECT m.*, o.opening + SUM(m.change) OVER (
        PARTITION BY m.currency ORDER BY m.occurred_on, m.created_at, m.id) AS balance
      FROM moves m JOIN opening o ON o.currency = m.currency
    )
    SELECT m.currency, m.occurred_on AS date, m.kind, p.name AS payee, c.name AS category,
      a.name AS account, ta.name AS to_account, m.notes, m.amount, m.change, m.balance
    FROM running m
    JOIN accounts a ON a.id = m.account_id
    LEFT JOIN accounts ta ON ta.id = m.to_account_id
    LEFT JOIN payees p ON p.id = m.payee_id
    LEFT JOIN categories c ON c.id = m.category_id
    WHERE ${inPeriod}
    ORDER BY m.occurred_on, m.created_at, m.id
    LIMIT ${MAX_STATEMENT_ROWS + 1}`,
    )
    .map((row) => withMoney(row, 'amount', 'change', 'balance'));
  const shown = rows.slice(0, MAX_STATEMENT_ROWS);
  return withNotices(
    {
      workspace: workspace.name,
      ...(account ? { account: account.name } : {}),
      from,
      to,
      opening_date: dayBefore(from),
      statements: totals.map((total) => ({
        ...total,
        rows: shown
          .filter((row) => row.currency === total.currency)
          .map(({ currency: _currency, ...row }) => compact(row)),
      })),
    },
    rows.length > MAX_STATEMENT_ROWS
      ? [
          `Only the first ${MAX_STATEMENT_ROWS} transactions are listed; the balances cover the ` +
            'whole period. Ask for a shorter period to list the rest.',
        ]
      : [],
  );
}
