import type {
  RecordTransactionInput,
  UpdateTransactionInput,
} from '../contracts.ts';
import { assignments, nameKey, q } from '../db.ts';
import { toCents } from '../money.ts';
import {
  type Account,
  accountBalances,
  type Action,
  activeAccount,
  activeCategory,
  activeProject,
  checkDate,
  type Db,
  definedFields,
  fail,
  liabilityNotices,
  loadTransaction,
  mapCategory,
  mapPayee,
  notFound,
  payeeByName,
  required,
  resolveWorkspace,
  type Row,
  today,
  withNotices,
} from './common.ts';

interface Links {
  account_id: string;
  to_account_id: string | null;
  payee_id: string | null;
  category_id: string | null;
  project_id: string | null;
}

interface LinkRequest {
  kind: string;
  accountId?: string;
  toAccountId?: string | null;
  /** undefined keeps the current payee, null clears it, a name finds or creates it. */
  payeeName?: string | null;
  /** undefined falls back to the payee's default category, null clears it. */
  categoryId?: string | null;
  projectId?: string | null;
}

/**
 * Validates the account, payee, category and project for one transaction. Links that an edited
 * transaction already has may stay even if the account or category was archived or the project
 * closed since.
 */
function resolveLinks(
  db: Db,
  workspaceId: string,
  request: LinkRequest,
  current: Partial<Links> & { kind?: string } = {},
): Links {
  const { kind, accountId, toAccountId, payeeName, categoryId, projectId } =
    request;
  const account = activeAccount(
    db,
    workspaceId,
    accountId,
    accountId !== undefined && accountId === current.account_id,
  );
  let toAccount: Account | null = null;
  if (kind === 'transfer') {
    if (!toAccountId) throw required('to_account_id', 'record a transfer');
    toAccount = activeAccount(
      db,
      workspaceId,
      toAccountId,
      toAccountId === current.to_account_id,
    );
    if (toAccount.id === account.id) {
      throw fail(
        400,
        'same_account',
        'A transfer needs two different accounts.',
      );
    }
    if (toAccount.currency !== account.currency) {
      throw fail(
        409,
        'currency_mismatch',
        'Transfers need two accounts in the same currency.',
      );
    }
    if (categoryId)
      throw fail(
        400,
        'category_not_allowed',
        'Transfers do not use categories.',
      );
  } else if (toAccountId) {
    throw fail(
      400,
      'to_account_not_allowed',
      'Only transfers use to_account_id.',
    );
  }

  const payee =
    payeeName === undefined
      ? current.payee_id
        ? { id: current.payee_id, default_category_id: null }
        : null
      : payeeName === null
        ? null
        : payeeByName(db, workspaceId, payeeName);

  let category: string | null = null;
  if (kind !== 'transfer') {
    if (categoryId) {
      // A category belongs to one kind, so the current one stays only while the kind does.
      category =
        categoryId === current.category_id && kind === current.kind
          ? categoryId
          : activeCategory(db, workspaceId, categoryId, kind);
    } else if (categoryId === undefined && payee?.default_category_id) {
      const fallback = db.first<{ id: string }>(q`
        SELECT id FROM categories WHERE id = ${payee.default_category_id}
          AND kind = ${kind} AND archived_at IS NULL`);
      category = fallback?.id ?? null;
    }
  }

  const project = !projectId
    ? null
    : projectId === current.project_id
      ? projectId
      : activeProject(db, workspaceId, projectId);

  return {
    account_id: account.id,
    to_account_id: toAccount?.id ?? null,
    payee_id: payee?.id ?? null,
    category_id: category,
    project_id: project,
  };
}

export function recordTransaction(db: Db, input: RecordTransactionInput): Row {
  checkDate(input.date);
  // One call runs at a time on a ledger, so a retry can never race this check.
  const existing = db.first<{ id: string }>(q`
    SELECT id FROM transactions WHERE request_id = ${input.request_id}`);
  if (existing) {
    const differs = retryDifferences(db, existing.id, input);
    return withNotices(
      {
        status: 'already_processed',
        transaction: loadTransaction(db, existing.id),
      },
      differs.length === 0
        ? []
        : [
            `This request_id was already used for a different transaction (differs in: ${differs.join(
              ', ',
            )}). Nothing new was recorded; use a new request_id to record a new one.`,
          ],
    );
  }
  const workspace = resolveWorkspace(db, input.workspace_id);
  const links = resolveLinks(db, workspace.id, {
    kind: input.kind,
    accountId: input.account_id,
    toAccountId: input.to_account_id,
    payeeName: input.payee,
    categoryId: input.category_id,
    projectId: input.project_id,
  });
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO transactions (id, workspace_id, account_id, to_account_id, kind, amount,
      occurred_on, payee_id, category_id, project_id, notes, request_id, created_at, updated_at)
    VALUES (${id}, ${workspace.id}, ${links.account_id}, ${links.to_account_id}, ${input.kind},
      ${toCents(input.amount)}, ${input.date ?? today(workspace.timezone)}, ${links.payee_id},
      ${links.category_id}, ${links.project_id}, ${input.notes ?? null}, ${input.request_id},
      ${db.now}, ${db.now})`);
  const [balance] = accountBalances(db, workspace.id, links.account_id);
  return withNotices(
    {
      status: 'created',
      transaction: loadTransaction(db, id),
      account_balance: balance?.balance,
    },
    notices(db, workspace.id, input.kind, links),
  );
}

/** The fields a retried request sent that do not match the transaction stored under its id. */
function retryDifferences(
  db: Db,
  transactionId: string,
  input: RecordTransactionInput,
): string[] {
  const stored = db.first<{
    kind: string;
    amount: number;
    occurred_on: string;
    account_id: string;
    category_id: string | null;
    payee_key: string | null;
  }>(q`
    SELECT t.kind, t.amount, t.occurred_on, t.account_id, t.category_id, p.name_key AS payee_key
    FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id
    WHERE t.id = ${transactionId}`)!;
  const differs: Record<string, boolean> = {
    kind: stored.kind !== input.kind,
    amount: stored.amount !== toCents(input.amount),
    date: input.date !== undefined && stored.occurred_on !== input.date,
    account:
      input.account_id !== undefined && stored.account_id !== input.account_id,
    payee:
      input.payee !== undefined && stored.payee_key !== nameKey(input.payee),
    category:
      input.category_id !== undefined &&
      stored.category_id !== input.category_id,
  };
  return Object.entries(differs)
    .filter(([, different]) => different)
    .map(([field]) => field);
}

const TRANSFER_IN_PROJECT =
  'Transfers do not count toward a project; record it as an expense ' +
  'or an income to count it.';

/** What the user should hear about after a change: odd card or loan balances, unused tags. */
function notices(
  db: Db,
  workspaceId: string,
  kind: string,
  links: Pick<Links, 'account_id' | 'to_account_id' | 'project_id'>,
  alsoAccounts: (string | null)[] = [],
): string[] {
  const accounts = [
    ...new Set([links.account_id, links.to_account_id, ...alsoAccounts]),
  ];
  return [
    ...liabilityNotices(db, workspaceId, accounts),
    ...(kind === 'transfer' && links.project_id ? [TRANSFER_IN_PROJECT] : []),
  ];
}

export function updateTransaction(db: Db, input: UpdateTransactionInput): Row {
  checkDate(input.date);
  return TRANSACTION_ACTIONS[input.action](db, input);
}

interface CurrentTransaction extends Links {
  id: string;
  workspace_id: string;
  kind: string;
  deleted_at: string | null;
}

/** Edit: start from the current links and apply only what the caller changed. */
const editTransaction: Action<UpdateTransactionInput> = (db, input) => {
  const current = ownedTransaction(db, input, { notDeleted: true });
  const kind = input.kind ?? current.kind;
  const kindChanged = kind !== current.kind;
  const links = resolveLinks(
    db,
    current.workspace_id,
    {
      kind,
      accountId: input.account_id ?? current.account_id,
      toAccountId:
        input.to_account_id !== undefined
          ? input.to_account_id
          : kind === 'transfer'
            ? current.to_account_id
            : null,
      payeeName: input.payee,
      // A category belongs to one kind, so it is cleared when the kind changes.
      categoryId:
        input.category_id !== undefined
          ? input.category_id
          : kindChanged || kind === 'transfer'
            ? null
            : current.category_id,
      projectId:
        input.project_id !== undefined ? input.project_id : current.project_id,
    },
    current,
  );
  const changes = definedFields({
    kind: input.kind,
    amount: input.amount === undefined ? undefined : toCents(input.amount),
    occurred_on: input.date,
    notes: input.notes,
    ...links,
  });
  db.run(q`
    UPDATE transactions SET ${assignments(changes)}, updated_at = ${db.now}
    WHERE id = ${current.id}`);
  // A changed payee never replaces the category on its own; its default is only suggested.
  const payeeChanged =
    typeof input.payee === 'string' && links.payee_id !== current.payee_id;
  const suggested =
    payeeChanged && input.category_id === undefined && kind !== 'transfer'
      ? db.first<{ id: string; name: string }>(q`
      SELECT c.id, c.name FROM payees p
      JOIN categories c ON c.id = p.default_category_id
      WHERE p.id = ${links.payee_id} AND c.kind = ${kind} AND c.archived_at IS NULL`)
      : undefined;
  return withNotices(
    {
      status: 'updated',
      transaction: loadTransaction(db, current.id),
      ...(suggested && suggested.id !== links.category_id
        ? { suggested_category: suggested }
        : {}),
    },
    notices(db, current.workspace_id, kind, links, [
      current.account_id,
      current.to_account_id,
    ]),
  );
};

/** Delete and restore differ only in the deleted_at value they set. */
function setDeleted(deleted: boolean): Action<UpdateTransactionInput> {
  return (db, input) => {
    const current = ownedTransaction(db, input, { notDeleted: false });
    db.run(q`
      UPDATE transactions SET deleted_at = ${deleted ? db.now : null}, updated_at = ${db.now}
      WHERE id = ${current.id}`);
    return withNotices(
      {
        status: deleted ? 'deleted' : 'restored',
        transaction: loadTransaction(db, current.id),
      },
      liabilityNotices(db, current.workspace_id, [
        current.account_id,
        current.to_account_id,
      ]),
    );
  };
}

/** Moves a transaction to another workspace, matching its category and payee there by name. */
const moveTransaction: Action<UpdateTransactionInput> = (db, input) => {
  const current = ownedTransaction(db, input, { notDeleted: true });
  if (!input.to_workspace_id)
    throw required('to_workspace_id', 'move a transaction');
  if (input.to_workspace_id === current.workspace_id) {
    throw fail(
      400,
      'same_workspace',
      'The transaction is already in that workspace.',
    );
  }
  const target = resolveWorkspace(db, input.to_workspace_id);
  const account = activeAccount(db, target.id, input.account_id);
  const source = db.first<{ currency: string }>(q`
    SELECT currency FROM accounts WHERE id = ${current.account_id}`)!;
  if (source.currency !== account.currency) {
    throw fail(
      409,
      'currency_mismatch',
      'Choose an account with the same currency.',
    );
  }
  let toAccount: string | null = null;
  if (current.kind === 'transfer') {
    if (!input.to_account_id) {
      throw required(
        'to_account_id',
        'move a transfer (choose the destination in the new workspace)',
      );
    }
    const destination = activeAccount(db, target.id, input.to_account_id);
    if (
      destination.currency !== account.currency ||
      destination.id === account.id
    ) {
      throw fail(
        409,
        'currency_mismatch',
        'Choose two different accounts in the same currency.',
      );
    }
    toAccount = destination.id;
  }
  const category = mapCategory(db, current.category_id, target.id);
  const payee = mapPayee(db, current.payee_id, target.id);
  db.run(q`
    UPDATE transactions SET workspace_id = ${target.id}, account_id = ${account.id},
      to_account_id = ${toAccount}, category_id = ${category}, payee_id = ${payee},
      project_id = NULL, updated_at = ${db.now}
    WHERE id = ${current.id}`);
  return { status: 'moved', transaction: loadTransaction(db, current.id) };
};

const TRANSACTION_ACTIONS: Record<
  UpdateTransactionInput['action'],
  Action<UpdateTransactionInput>
> = {
  edit: editTransaction,
  delete: setDeleted(true),
  restore: setDeleted(false),
  move: moveTransaction,
};

/** A transaction in an active workspace. */
function ownedTransaction(
  db: Db,
  input: UpdateTransactionInput,
  { notDeleted }: { notDeleted: boolean },
): CurrentTransaction {
  const current = db.first<CurrentTransaction>(q`
    SELECT t.id, t.workspace_id, t.account_id, t.to_account_id, t.kind, t.payee_id,
      t.category_id, t.project_id, t.deleted_at
    FROM transactions t
    JOIN workspaces w ON w.id = t.workspace_id AND w.archived_at IS NULL
    WHERE t.id = ${input.transaction_id}`);
  if (!current) throw notFound('The transaction');
  if (notDeleted && current.deleted_at) {
    throw fail(
      409,
      'transaction_deleted',
      'Restore the transaction before changing it.',
    );
  }
  return current;
}
