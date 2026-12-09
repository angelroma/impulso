import type { GetContextInput, ManageWorkspaceInput } from '../contracts.ts';
import { assignments, nameKey, q } from '../db.ts';
import {
  accountBalances,
  type Action,
  balanceTotals,
  compact,
  type Db,
  definedFields,
  fail,
  notFound,
  projectProgress,
  required,
  resolveWorkspace,
  type Row,
  today,
  validCurrency,
  validTimezone,
  type Workspace,
  workspaceRow,
} from './common.ts';
import { seedDefaultCategories } from './default_categories.ts';

export function getContext(db: Db, input: GetContextInput): Row {
  const workspaces = db
    .all(
      q`
    SELECT id, name, currency, timezone, is_default FROM workspaces
    WHERE archived_at IS NULL ORDER BY is_default DESC, name_key`,
    )
    .map(workspaceRow);
  if (workspaces.length === 0) return { setup_required: true, workspaces: [] };
  const selected = input.workspace_id
    ? workspaces.find((workspace) => workspace.id === input.workspace_id)
    : (workspaces.find((workspace) => workspace.is_default) ?? workspaces[0]);
  if (!selected) throw notFound('The workspace');
  const categories = db.all(q`
    SELECT c.id, c.name, p.name AS parent, c.kind FROM categories c
    LEFT JOIN categories p ON p.id = c.parent_id
    WHERE c.workspace_id = ${selected.id} AND c.archived_at IS NULL
    ORDER BY c.kind, coalesce(p.name_key, c.name_key), p.id IS NOT NULL, c.name_key`);
  // Most-used payees first, so the likely choices come first in a short list.
  const payees = db.all(q`
    SELECT p.id, p.name, p.default_category_id FROM payees p
    LEFT JOIN transactions t ON t.payee_id = p.id AND t.deleted_at IS NULL
    WHERE p.workspace_id = ${selected.id} AND p.archived_at IS NULL
    GROUP BY p.id ORDER BY count(t.id) DESC, p.name_key LIMIT 100`);
  return {
    setup_required: false,
    workspaces: workspaces.map(({ id, name, is_default }) => ({
      id,
      name,
      is_default,
    })),
    workspace: { ...selected, today: today(selected.timezone) },
    accounts: accountBalances(db, selected.id),
    totals: balanceTotals(db, selected.id),
    categories: categories.map(compact),
    payees: payees.map(compact),
    projects: projectProgress(db, selected.id, selected.currency, true),
  };
}

export function manageWorkspace(db: Db, input: ManageWorkspaceInput): Row {
  return WORKSPACE_ACTIONS[input.action](db, input);
}

const createWorkspace: Action<ManageWorkspaceInput> = (db, input) => {
  if (!input.name) throw required('name', 'create a workspace');
  if (!input.currency) throw required('currency', 'create a workspace');
  if (!input.timezone) throw required('timezone', 'create a workspace');
  validTimezone(input.timezone);
  validCurrency(db, input.currency);
  const { count } = db.first<{ count: number }>(q`
    SELECT count(*) AS count FROM workspaces WHERE archived_at IS NULL`)!;
  const isDefault = count === 0 || input.is_default === true;
  if (isDefault) clearDefaultWorkspace(db);
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO workspaces (id, name, name_key, currency, timezone, is_default, created_at,
      updated_at)
    VALUES (${id}, ${input.name}, ${nameKey(input.name)}, ${input.currency}, ${input.timezone},
      ${isDefault}, ${db.now}, ${db.now})`);
  seedDefaultCategories(db, id);
  return { status: 'created', workspace: resolveWorkspace(db, id) };
};

const updateWorkspace: Action<ManageWorkspaceInput> = (db, input) => {
  const workspace = ownedWorkspace(db, input);
  if (input.is_default === false && workspace.is_default) {
    throw fail(
      409,
      'default_workspace',
      'Set another workspace as default instead.',
    );
  }
  if (input.currency && input.currency !== workspace.currency) {
    validCurrency(db, input.currency);
    // Project budgets are in the workspace currency; changing it would silently drop their spending.
    if (
      db.first(
        q`SELECT 1 FROM accounts WHERE workspace_id = ${workspace.id} LIMIT 1`,
      )
    ) {
      throw fail(
        409,
        'workspace_in_use',
        'The currency cannot change once the workspace has accounts.',
      );
    }
  }
  if (input.timezone) validTimezone(input.timezone);
  if (input.is_default === true && !workspace.is_default)
    clearDefaultWorkspace(db);
  const changes = definedFields({
    name: input.name,
    currency: input.currency,
    timezone: input.timezone,
    is_default: input.is_default === true ? true : undefined,
  });
  db.run(q`
    UPDATE workspaces SET ${assignments(changes)}, updated_at = ${db.now}
    WHERE id = ${workspace.id}`);
  return { status: 'updated', workspace: resolveWorkspace(db, workspace.id) };
};

const archiveWorkspace: Action<ManageWorkspaceInput> = (db, input) => {
  const workspace = ownedWorkspace(db, input);
  if (workspace.is_default) {
    const other = db.first(q`
      SELECT 1 FROM workspaces WHERE archived_at IS NULL AND id <> ${workspace.id} LIMIT 1`);
    if (other) {
      throw fail(
        409,
        'default_workspace',
        'Set another default workspace before archiving this one.',
      );
    }
  }
  db.run(q`
    UPDATE workspaces SET archived_at = ${db.now}, is_default = 0, updated_at = ${db.now}
    WHERE id = ${workspace.id}`);
  const hidden = db.first<{ accounts: number; transactions: number }>(q`
    SELECT
      (SELECT count(*) FROM accounts
        WHERE workspace_id = ${workspace.id} AND archived_at IS NULL) AS accounts,
      (SELECT count(*) FROM transactions
        WHERE workspace_id = ${workspace.id} AND deleted_at IS NULL) AS transactions`);
  return {
    status: 'archived',
    workspace: { id: workspace.id, name: workspace.name },
    hidden,
    restorable: true,
  };
};

/** Brings an archived workspace back; it is found by id or, failing that, by name. */
const restoreWorkspace: Action<ManageWorkspaceInput> = (db, input) => {
  if (!input.workspace_id && !input.name) {
    throw required('workspace_id or name', 'restore a workspace');
  }
  const match = input.workspace_id
    ? q`id = ${input.workspace_id}`
    : q`name_key = ${nameKey(input.name!)} AND archived_at IS NOT NULL`;
  const found = db.first<{
    id: string;
    name: string;
    archived_at: string | null;
  }>(q`
    SELECT id, name, archived_at FROM workspaces
    WHERE ${match} ORDER BY archived_at DESC LIMIT 1`);
  if (!found) throw notFound('The archived workspace');
  if (found.archived_at) {
    const active = db.all<{ name_key: string }>(q`
      SELECT name_key FROM workspaces WHERE archived_at IS NULL`);
    if (active.some((other) => other.name_key === nameKey(found.name))) {
      throw fail(
        409,
        'name_taken',
        'An active workspace uses that name. Rename it before restoring this one.',
      );
    }
    db.run(q`
      UPDATE workspaces
      SET archived_at = NULL, is_default = ${active.length === 0}, updated_at = ${db.now}
      WHERE id = ${found.id}`);
  }
  return {
    status: found.archived_at ? 'restored' : 'already_active',
    workspace: resolveWorkspace(db, found.id),
  };
};

const WORKSPACE_ACTIONS: Record<
  ManageWorkspaceInput['action'],
  Action<ManageWorkspaceInput>
> = {
  create: createWorkspace,
  update: updateWorkspace,
  archive: archiveWorkspace,
  restore: restoreWorkspace,
};

function ownedWorkspace(db: Db, input: ManageWorkspaceInput): Workspace {
  if (!input.workspace_id)
    throw required('workspace_id', `${input.action} a workspace`);
  return resolveWorkspace(db, input.workspace_id);
}

function clearDefaultWorkspace(db: Db): void {
  db.run(
    q`UPDATE workspaces SET is_default = 0, updated_at = ${db.now} WHERE is_default = 1`,
  );
}
