// Categories and payees: the labels a transaction can carry.
import type { ManageCategoryInput, ManagePayeeInput } from '../contracts.ts';
import { assignments, nameKey, nothing, q } from '../db.ts';
import {
  type Action,
  activeCategory,
  compact,
  type Db,
  definedFields,
  fail,
  notFound,
  required,
  resolveWorkspace,
  type Row,
  transactionsUsing,
} from './common.ts';

// ---------------------------------------------------------------------------------------------
// Categories

interface Category {
  id: string;
  name: string;
  kind: string;
  workspace_id: string;
  parent_id: string | null;
  archived_at: string | null;
}

export function manageCategory(db: Db, input: ManageCategoryInput): Row {
  return CATEGORY_ACTIONS[input.action](db, input);
}

const createCategory: Action<ManageCategoryInput> = (db, input) => {
  const workspace = resolveWorkspace(db, input.workspace_id);
  if (!input.name) throw required('name', 'create a category');
  const parent = input.parent_id
    ? parentCategory(db, workspace.id, input.parent_id)
    : null;
  // A subcategory takes its parent's kind, so kind is only needed for a top-level category.
  const kind = input.kind ?? parent?.kind;
  if (!kind) throw required('kind', 'create a category');
  if (parent && parent.kind !== kind) throw kindMismatch(parent.kind);
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO categories (id, workspace_id, name, name_key, kind, parent_id, created_at,
      updated_at)
    VALUES (${id}, ${workspace.id}, ${input.name}, ${nameKey(input.name)}, ${kind},
      ${parent?.id ?? null}, ${db.now}, ${db.now})`);
  return { status: 'created', category: loadCategory(db, id) };
};

const updateCategory: Action<ManageCategoryInput> = (db, input) => {
  const category = ownedCategory(db, input);
  const kind = input.kind ?? category.kind;
  const kindChanged = kind !== category.kind;
  const used = transactionsUsing(db, 'category_id', category.id);
  if (kindChanged) {
    // Transactions and subcategories are tied to the kind, so it changes only while unused.
    if (used > 0) {
      throw fail(
        409,
        'category_in_use',
        `${used} transaction(s) use this category, so its kind cannot change.`,
      );
    }
    if (
      db.first(
        q`SELECT 1 FROM categories WHERE parent_id = ${category.id} LIMIT 1`,
      )
    ) {
      throw fail(
        409,
        'has_subcategories',
        'A category with subcategories cannot change kind.',
      );
    }
  }
  if (input.parent_id) {
    if (input.parent_id === category.id) {
      throw fail(400, 'same_category', 'A category cannot be its own parent.');
    }
    const parent = parentCategory(db, category.workspace_id, input.parent_id);
    if (parent.kind !== kind) throw kindMismatch(parent.kind);
    if (hasSubcategories(db, category.id)) {
      throw fail(
        409,
        'has_subcategories',
        'A category with subcategories must stay top-level.',
      );
    }
  } else if (
    kindChanged &&
    input.parent_id === undefined &&
    category.parent_id
  ) {
    // It would keep a parent of the old kind.
    throw kindMismatch(category.kind);
  }
  const changes = definedFields({
    name: input.name,
    kind: input.kind,
    parent_id: input.parent_id,
  });
  db.run(q`
    UPDATE categories SET ${assignments(changes)}, updated_at = ${db.now}
    WHERE id = ${category.id}`);
  const renamed = input.name !== undefined && input.name !== category.name;
  return {
    status: 'updated',
    category: loadCategory(db, category.id),
    ...(renamed ? { transactions_using: used } : {}),
  };
};

const archiveCategory: Action<ManageCategoryInput> = (db, input) => {
  const category = ownedCategory(db, input);
  if (hasSubcategories(db, category.id)) {
    throw fail(
      409,
      'has_subcategories',
      'Archive or move its subcategories first.',
    );
  }
  db.run(q`
    UPDATE categories SET archived_at = ${db.now}, updated_at = ${db.now}
    WHERE id = ${category.id}`);
  return {
    status: 'archived',
    category: { id: category.id, name: category.name },
    transactions_using: transactionsUsing(db, 'category_id', category.id),
  };
};

/** Brings an archived category back. Archived ones are not listed, so a name finds it too. */
const restoreCategory: Action<ManageCategoryInput> = (db, input) => {
  if (!input.category_id && !input.name) {
    throw required('category_id or name', 'restore a category');
  }
  const workspace = input.category_id
    ? null
    : resolveWorkspace(db, input.workspace_id);
  const match = input.category_id
    ? q`c.id = ${input.category_id}`
    : q`c.workspace_id = ${workspace!.id} AND c.name_key = ${nameKey(input.name!)}
        AND c.archived_at IS NOT NULL ${input.kind ? q`AND c.kind = ${input.kind}` : nothing}`;
  const found = db.first<Category>(q`
    SELECT c.id, c.name, c.kind, c.workspace_id, c.parent_id, c.archived_at
    FROM categories c
    JOIN workspaces w ON w.id = c.workspace_id AND w.archived_at IS NULL
    WHERE ${match} ORDER BY c.archived_at DESC LIMIT 1`);
  if (!found) throw notFound('The archived category');
  if (found.archived_at) {
    const taken = db.first(q`
      SELECT 1 FROM categories
      WHERE workspace_id = ${found.workspace_id} AND kind = ${found.kind}
        AND name_key = ${nameKey(found.name)} AND archived_at IS NULL`);
    if (taken) {
      throw fail(
        409,
        'name_taken',
        `An active ${found.kind} category uses that name. Rename it before restoring this one.`,
      );
    }
    if (found.parent_id) {
      const parent = db.first<{ name: string; archived_at: string | null }>(q`
        SELECT name, archived_at FROM categories WHERE id = ${found.parent_id}`)!;
      if (parent.archived_at) {
        throw fail(
          409,
          'parent_archived',
          `Restore its parent category ${parent.name} first.`,
        );
      }
    }
    db.run(q`
      UPDATE categories SET archived_at = NULL, updated_at = ${db.now} WHERE id = ${found.id}`);
  }
  return {
    status: found.archived_at ? 'restored' : 'already_active',
    category: loadCategory(db, found.id),
  };
};

const CATEGORY_ACTIONS: Record<
  ManageCategoryInput['action'],
  Action<ManageCategoryInput>
> = {
  create: createCategory,
  update: updateCategory,
  archive: archiveCategory,
  restore: restoreCategory,
};

/** An active category in an active workspace. */
function ownedCategory(db: Db, input: ManageCategoryInput): Category {
  if (!input.category_id)
    throw required('category_id', `${input.action} a category`);
  const category = db.first<Category>(q`
    SELECT c.id, c.name, c.kind, c.workspace_id, c.parent_id, c.archived_at FROM categories c
    JOIN workspaces w ON w.id = c.workspace_id AND w.archived_at IS NULL
    WHERE c.id = ${input.category_id} AND c.archived_at IS NULL`);
  if (!category) throw notFound('The category');
  return category;
}

/** An active top-level category to hang a subcategory on; the tree is one level deep. */
function parentCategory(db: Db, workspaceId: string, parentId: string) {
  const parent = db.first<{
    id: string;
    kind: string;
    parent_id: string | null;
  }>(q`
    SELECT id, kind, parent_id FROM categories
    WHERE id = ${parentId} AND workspace_id = ${workspaceId} AND archived_at IS NULL`);
  if (!parent) throw notFound('The parent category');
  if (parent.parent_id) {
    throw fail(
      409,
      'parent_is_subcategory',
      'Choose a top-level category as the parent.',
    );
  }
  return parent;
}

function hasSubcategories(db: Db, categoryId: string): boolean {
  return Boolean(
    db.first(q`
    SELECT 1 FROM categories WHERE parent_id = ${categoryId} AND archived_at IS NULL LIMIT 1`),
  );
}

const kindMismatch = (parentKind: string) =>
  fail(
    409,
    'category_kind_mismatch',
    `The parent is an ${parentKind} category.`,
  );

function loadCategory(db: Db, categoryId: string): Row {
  return compact(
    db.first(q`
    SELECT c.id, c.name, p.name AS parent, c.kind FROM categories c
    LEFT JOIN categories p ON p.id = c.parent_id WHERE c.id = ${categoryId}`)!,
  );
}

// ---------------------------------------------------------------------------------------------
// Payees

interface OwnedPayee {
  id: string;
  name: string;
  workspace_id: string;
  default_category_id: string | null;
  archived_at: string | null;
}

export function managePayee(db: Db, input: ManagePayeeInput): Row {
  return PAYEE_ACTIONS[input.action](db, input);
}

function loadPayee(db: Db, payeeId: string): Row {
  return compact(
    db.first(q`
    SELECT id, name, default_category_id FROM payees WHERE id = ${payeeId}`)!,
  );
}

const createPayee: Action<ManagePayeeInput> = (db, input) => {
  const workspace = resolveWorkspace(db, input.workspace_id);
  if (!input.name) throw required('name', 'create a payee');
  const defaultCategory = input.default_category_id
    ? activeCategory(db, workspace.id, input.default_category_id)
    : null;
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO payees (id, workspace_id, name, name_key, default_category_id, created_at,
      updated_at)
    VALUES (${id}, ${workspace.id}, ${input.name}, ${nameKey(input.name)}, ${defaultCategory},
      ${db.now}, ${db.now})`);
  return { status: 'created', payee: loadPayee(db, id) };
};

const updatePayee: Action<ManagePayeeInput> = (db, input) => {
  const payee = ownedPayee(db, input);
  const defaultCategory = input.default_category_id
    ? activeCategory(db, payee.workspace_id, input.default_category_id)
    : input.default_category_id;
  const changes = definedFields({
    name: input.name,
    default_category_id: defaultCategory,
  });
  db.run(q`
    UPDATE payees SET ${assignments(changes)}, updated_at = ${db.now} WHERE id = ${payee.id}`);
  const renamed = input.name !== undefined && input.name !== payee.name;
  return {
    status: 'updated',
    payee: loadPayee(db, payee.id),
    ...(renamed
      ? { transactions_using: transactionsUsing(db, 'payee_id', payee.id) }
      : {}),
  };
};

const archivePayee: Action<ManagePayeeInput> = (db, input) => {
  const payee = ownedPayee(db, input);
  db.run(q`
    UPDATE payees SET archived_at = ${db.now}, updated_at = ${db.now} WHERE id = ${payee.id}`);
  return {
    status: 'archived',
    payee: { id: payee.id, name: payee.name },
    transactions_using: transactionsUsing(db, 'payee_id', payee.id),
  };
};

/** Brings an archived payee back. Archived ones are not listed, so a name finds it too. */
const restorePayee: Action<ManagePayeeInput> = (db, input) => {
  if (!input.payee_id && !input.name)
    throw required('payee_id or name', 'restore a payee');
  const workspace = input.payee_id
    ? null
    : resolveWorkspace(db, input.workspace_id);
  const match = input.payee_id
    ? q`p.id = ${input.payee_id}`
    : q`p.workspace_id = ${workspace!.id} AND p.name_key = ${nameKey(input.name!)}
        AND p.archived_at IS NOT NULL`;
  const found = db.first<OwnedPayee>(q`
    SELECT p.id, p.name, p.workspace_id, p.default_category_id, p.archived_at FROM payees p
    JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
    WHERE ${match} ORDER BY p.archived_at DESC LIMIT 1`);
  if (!found) throw notFound('The archived payee');
  if (found.archived_at) {
    const taken = db.first(q`
      SELECT 1 FROM payees
      WHERE workspace_id = ${found.workspace_id} AND name_key = ${nameKey(found.name)}
        AND archived_at IS NULL`);
    if (taken) {
      throw fail(
        409,
        'name_taken',
        'An active payee uses that name. Merge or rename it before restoring this one.',
      );
    }
    db.run(
      q`UPDATE payees SET archived_at = NULL, updated_at = ${db.now} WHERE id = ${found.id}`,
    );
  }
  return {
    status: found.archived_at ? 'restored' : 'already_active',
    payee: loadPayee(db, found.id),
  };
};

/** Moves every transaction of a duplicate payee onto another one and archives the duplicate. */
const mergePayee: Action<ManagePayeeInput> = (db, input) => {
  const payee = ownedPayee(db, input);
  if (!input.into_payee_id) throw required('into_payee_id', 'merge payees');
  if (input.into_payee_id === payee.id) {
    throw fail(400, 'same_payee', 'Choose a different payee to merge into.');
  }
  const target = db.first<{ id: string; name: string }>(q`
    SELECT id, name FROM payees
    WHERE id = ${input.into_payee_id} AND workspace_id = ${payee.workspace_id}
      AND archived_at IS NULL`);
  if (!target) throw notFound('The payee to merge into');
  const moved = db.all(q`
    UPDATE transactions SET payee_id = ${target.id}, updated_at = ${db.now}
    WHERE payee_id = ${payee.id} RETURNING 1`);
  // The target keeps its own default category; it inherits the merged one only if it had none.
  db.run(q`
    UPDATE payees SET default_category_id = ${payee.default_category_id}, updated_at = ${db.now}
    WHERE id = ${target.id} AND default_category_id IS NULL`);
  db.run(q`
    UPDATE payees SET archived_at = ${db.now}, updated_at = ${db.now} WHERE id = ${payee.id}`);
  return {
    status: 'merged',
    from: payee.name,
    into: target.name,
    transactions_updated: moved.length,
  };
};

const PAYEE_ACTIONS: Record<
  ManagePayeeInput['action'],
  Action<ManagePayeeInput>
> = {
  create: createPayee,
  update: updatePayee,
  archive: archivePayee,
  restore: restorePayee,
  merge: mergePayee,
};

/** An active payee in an active workspace. */
function ownedPayee(db: Db, input: ManagePayeeInput): OwnedPayee {
  if (!input.payee_id) throw required('payee_id', `${input.action} a payee`);
  const payee = db.first<OwnedPayee>(q`
    SELECT p.id, p.name, p.workspace_id, p.default_category_id, p.archived_at FROM payees p
    JOIN workspaces w ON w.id = p.workspace_id AND w.archived_at IS NULL
    WHERE p.id = ${input.payee_id} AND p.archived_at IS NULL`);
  if (!payee) throw notFound('The payee');
  return payee;
}
