import type { ManageAccountInput } from '../contracts.ts';
import { assignments, nameKey, q } from '../db.ts';
import { toCents } from '../money.ts';
import {
  type Account,
  accountBalances,
  type Action,
  type Db,
  definedFields,
  fail,
  findAccount,
  mapCategory,
  mapPayee,
  notFound,
  required,
  resolveWorkspace,
  type Row,
  validCurrency,
  type Workspace,
} from './common.ts';

/** Money owed on a liability type (card, loan) is recorded as a negative balance. */
function checkOpeningBalance(
  db: Db,
  type: string,
  openingCents: number | undefined,
): void {
  if (openingCents === undefined || openingCents <= 0) return;
  const { is_liability } = db.first<{ is_liability: number }>(q`
    SELECT is_liability FROM account_types WHERE code = ${type}`)!;
  if (is_liability === 1) {
    throw fail(
      400,
      'debt_must_be_negative',
      'Use a negative opening balance for money owed on a card or loan, for example -5000.',
    );
  }
}

const cents = (amount: string | undefined) =>
  amount === undefined ? undefined : toCents(amount);

export function manageAccount(db: Db, input: ManageAccountInput): Row {
  return ACCOUNT_ACTIONS[input.action](db, input);
}

const createAccount: Action<ManageAccountInput> = (db, input) => {
  const workspace = resolveWorkspace(db, input.workspace_id);
  if (!input.name) throw required('name', 'create an account');
  const type = input.type ?? 'checking';
  const opening = cents(input.opening_balance) ?? 0;
  checkOpeningBalance(db, type, opening);
  if (input.currency) validCurrency(db, input.currency);
  const { count } = db.first<{ count: number }>(q`
    SELECT count(*) AS count FROM accounts
    WHERE workspace_id = ${workspace.id} AND archived_at IS NULL`)!;
  const isDefault = count === 0 || input.is_default === true;
  if (isDefault) clearDefaultAccount(db, workspace.id);
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO accounts (id, workspace_id, name, name_key, type, currency, opening_balance,
      is_default, created_at, updated_at)
    VALUES (${id}, ${workspace.id}, ${input.name}, ${nameKey(input.name)}, ${type},
      ${input.currency ?? workspace.currency}, ${opening}, ${isDefault}, ${db.now}, ${db.now})`);
  return {
    status: 'created',
    account: accountBalances(db, workspace.id, id)[0],
  };
};

const updateAccount: Action<ManageAccountInput> = (db, input) => {
  const { workspace, account } = ownedAccount(db, input, { active: true });
  const opening = cents(input.opening_balance);
  checkOpeningBalance(db, input.type ?? account.type, opening);
  if (input.type && opening === undefined) {
    const current = db.first<{ opening_balance: number }>(q`
      SELECT opening_balance FROM accounts WHERE id = ${account.id}`)!;
    checkOpeningBalance(db, input.type, current.opening_balance);
  }
  if (input.currency && input.currency !== account.currency) {
    validCurrency(db, input.currency);
    const used = db.first(q`
      SELECT 1 FROM transactions
      WHERE account_id = ${account.id} OR to_account_id = ${account.id} LIMIT 1`);
    if (used) {
      throw fail(
        409,
        'account_in_use',
        'The currency cannot change once the account has transactions.',
      );
    }
  }
  if (input.is_default === false) {
    throw fail(
      409,
      'default_account',
      'Set another account as default instead.',
    );
  }
  if (input.is_default === true) clearDefaultAccount(db, workspace.id);
  const changes = definedFields({
    name: input.name,
    type: input.type,
    currency: input.currency,
    opening_balance: opening,
    is_default: input.is_default,
  });
  db.run(q`
    UPDATE accounts SET ${assignments(changes)}, updated_at = ${db.now}
    WHERE id = ${account.id}`);
  return {
    status: 'updated',
    account: accountBalances(db, workspace.id, account.id)[0],
  };
};

const archiveAccount: Action<ManageAccountInput> = (db, input) => {
  const { workspace, account } = ownedAccount(db, input, { active: false });
  const summary = { id: account.id, name: account.name };
  if (account.archived_at)
    return { status: 'already_archived', account: summary };
  db.run(q`
    UPDATE accounts SET archived_at = ${db.now}, is_default = 0, updated_at = ${db.now}
    WHERE id = ${account.id}`);
  ensureDefaultAccount(db, workspace.id);
  return { status: 'archived', account: summary };
};

/** Brings an archived account back; it is found by id or, failing that, by name. */
const restoreAccount: Action<ManageAccountInput> = (db, input) => {
  if (!input.account_id && !input.name)
    throw required('account_id or name', 'restore an account');
  let accountId = input.account_id;
  if (!accountId) {
    const workspace = resolveWorkspace(db, input.workspace_id);
    const archived = db.first<{ id: string }>(q`
      SELECT id FROM accounts
      WHERE workspace_id = ${workspace.id} AND name_key = ${nameKey(input.name!)}
        AND archived_at IS NOT NULL
      ORDER BY archived_at DESC LIMIT 1`);
    if (!archived) throw notFound('The archived account');
    accountId = archived.id;
  }
  const { workspace, account } = ownedAccount(
    db,
    { ...input, account_id: accountId },
    { active: false },
  );
  if (account.archived_at) {
    const taken = db.first(q`
      SELECT 1 FROM accounts
      WHERE workspace_id = ${workspace.id} AND name_key = ${nameKey(account.name)}
        AND archived_at IS NULL`);
    if (taken) {
      throw fail(
        409,
        'name_taken',
        'An active account uses that name. Rename it before restoring this one.',
      );
    }
    db.run(q`
      UPDATE accounts SET archived_at = NULL, updated_at = ${db.now} WHERE id = ${account.id}`);
    // It becomes the default only when the workspace has no other active account.
    ensureDefaultAccount(db, workspace.id);
  }
  return {
    status: account.archived_at ? 'restored' : 'already_active',
    account: accountBalances(db, workspace.id, account.id)[0],
  };
};

/**
 * Moves an account with all its transactions. Categories and payees are matched by name in the
 * target (created when missing) and projects are cleared, because workspaces are independent.
 */
const moveAccount: Action<ManageAccountInput> = (db, input) => {
  const { workspace: source, account } = ownedAccount(db, input, {
    active: true,
  });
  if (!input.to_workspace_id)
    throw required('to_workspace_id', 'move an account');
  if (input.to_workspace_id === source.id) {
    throw fail(
      400,
      'same_workspace',
      'The account is already in that workspace.',
    );
  }
  const target = resolveWorkspace(db, input.to_workspace_id);
  const transfer = db.first(q`
    SELECT 1 FROM transactions
    WHERE (account_id = ${account.id} AND to_account_id IS NOT NULL)
      OR to_account_id = ${account.id}
    LIMIT 1`);
  if (transfer) {
    throw fail(
      409,
      'account_has_transfers',
      'This account has transfers with other accounts. Move or delete those transfers first.',
    );
  }
  const taken = db.first(q`
    SELECT 1 FROM accounts
    WHERE workspace_id = ${target.id} AND name_key = ${nameKey(account.name)}
      AND archived_at IS NULL`);
  if (taken) throw fail(409, 'name_taken', 'That name is already used here.');
  const { count } = db.first<{ count: number }>(q`
    SELECT count(*) AS count FROM accounts
    WHERE workspace_id = ${target.id} AND archived_at IS NULL`)!;
  db.run(q`
    UPDATE accounts SET workspace_id = ${target.id}, is_default = ${count === 0},
      updated_at = ${db.now}
    WHERE id = ${account.id}`);
  const used = db.all<{
    category_id: string | null;
    payee_id: string | null;
  }>(q`
    SELECT DISTINCT category_id, payee_id FROM transactions WHERE account_id = ${account.id}`);
  const categoryMap = new Map<string, string | null>();
  const payeeMap = new Map<string, string | null>();
  for (const row of used) {
    if (row.category_id && !categoryMap.has(row.category_id)) {
      categoryMap.set(
        row.category_id,
        mapCategory(db, row.category_id, target.id),
      );
    }
    if (row.payee_id && !payeeMap.has(row.payee_id)) {
      payeeMap.set(row.payee_id, mapPayee(db, row.payee_id, target.id));
    }
  }
  const moved = db.all(q`
    UPDATE transactions SET workspace_id = ${target.id}, project_id = NULL, updated_at = ${db.now}
    WHERE account_id = ${account.id} RETURNING 1`);
  for (const [from, to] of categoryMap) {
    db.run(q`
      UPDATE transactions SET category_id = ${to}
      WHERE account_id = ${account.id} AND category_id = ${from}`);
  }
  for (const [from, to] of payeeMap) {
    db.run(q`
      UPDATE transactions SET payee_id = ${to}
      WHERE account_id = ${account.id} AND payee_id = ${from}`);
  }
  ensureDefaultAccount(db, source.id);
  return {
    status: 'moved',
    account: { id: account.id, name: account.name },
    from_workspace: source.name,
    to_workspace: target.name,
    transactions_moved: moved.length,
  };
};

const ACCOUNT_ACTIONS: Record<
  ManageAccountInput['action'],
  Action<ManageAccountInput>
> = {
  create: createAccount,
  update: updateAccount,
  archive: archiveAccount,
  restore: restoreAccount,
  move: moveAccount,
};

/** The account named by the input and its active workspace. */
function ownedAccount(
  db: Db,
  input: ManageAccountInput,
  { active }: { active: boolean },
): { workspace: Workspace; account: Account } {
  if (!input.account_id)
    throw required('account_id', `${input.action} an account`);
  const owned = db.first<{ workspace_id: string }>(q`
    SELECT a.workspace_id FROM accounts a
    JOIN workspaces w ON w.id = a.workspace_id AND w.archived_at IS NULL
    WHERE a.id = ${input.account_id}`);
  if (!owned) throw notFound('The account');
  const workspace = resolveWorkspace(db, owned.workspace_id);
  const account = findAccount(db, workspace.id, input.account_id);
  if (active && account.archived_at) {
    throw fail(409, 'account_archived', 'That account is archived.');
  }
  return { workspace, account };
}

function clearDefaultAccount(db: Db, workspaceId: string): void {
  db.run(q`
    UPDATE accounts SET is_default = 0, updated_at = ${db.now}
    WHERE workspace_id = ${workspaceId} AND is_default = 1`);
}

/** Keeps one default account while a workspace still has active accounts. */
function ensureDefaultAccount(db: Db, workspaceId: string): void {
  db.run(q`
    UPDATE accounts SET is_default = 1, updated_at = ${db.now}
    WHERE id = (
      SELECT id FROM accounts WHERE workspace_id = ${workspaceId} AND archived_at IS NULL
      ORDER BY created_at, id LIMIT 1)
    AND NOT EXISTS (
      SELECT 1 FROM accounts WHERE workspace_id = ${workspaceId} AND is_default = 1)`);
}
