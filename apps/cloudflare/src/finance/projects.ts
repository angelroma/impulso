import type { ManageProjectInput } from '../contracts.ts';
import { assignments, nameKey, q } from '../db.ts';
import { toCents } from '../money.ts';
import {
  type Action,
  checkDate,
  type Db,
  definedFields,
  fail,
  notFound,
  projectProgress,
  required,
  resolveWorkspace,
  type Row,
  type Workspace,
} from './common.ts';

export function manageProject(db: Db, input: ManageProjectInput): Row {
  checkDate(input.start_date);
  checkDate(input.end_date);
  return PROJECT_ACTIONS[input.action](db, input);
}

/** undefined keeps the budget, null clears it, a decimal string sets it. */
const budgetCents = (budget: string | null | undefined) =>
  typeof budget === 'string' ? toCents(budget) : budget;

const createProject: Action<ManageProjectInput> = (db, input) => {
  const workspace = resolveWorkspace(db, input.workspace_id);
  if (!input.name) throw required('name', 'create a project');
  nameFree(db, workspace.id, input.name);
  const id = crypto.randomUUID();
  db.run(q`
    INSERT INTO projects (id, workspace_id, name, name_key, budget, start_date, end_date, notes,
      created_at, updated_at)
    VALUES (${id}, ${workspace.id}, ${input.name}, ${nameKey(input.name)},
      ${budgetCents(input.budget) ?? null}, ${input.start_date ?? null},
      ${input.end_date ?? null}, ${input.notes ?? null}, ${db.now}, ${db.now})`);
  return { status: 'created', project: oneProject(db, workspace, id) };
};

const updateProject: Action<ManageProjectInput> = (db, input) => {
  const { workspace, projectId } = ownedProject(db, input);
  if (input.name) nameFree(db, workspace.id, input.name, projectId);
  const changes = definedFields({
    name: input.name,
    budget: budgetCents(input.budget),
    start_date: input.start_date,
    end_date: input.end_date,
    notes: input.notes,
  });
  db.run(q`
    UPDATE projects SET ${assignments(changes)}, updated_at = ${db.now} WHERE id = ${projectId}`);
  return { status: 'updated', project: oneProject(db, workspace, projectId) };
};

/** Close and reopen differ only in the status they set. */
function setStatus(
  status: 'active' | 'closed',
  result: string,
): Action<ManageProjectInput> {
  return (db, input) => {
    const { workspace, projectId } = ownedProject(db, input);
    db.run(q`
      UPDATE projects SET status = ${status}, updated_at = ${db.now} WHERE id = ${projectId}`);
    return { status: result, project: oneProject(db, workspace, projectId) };
  };
}

const PROJECT_ACTIONS: Record<
  ManageProjectInput['action'],
  Action<ManageProjectInput>
> = {
  create: createProject,
  update: updateProject,
  close: setStatus('closed', 'closed'),
  reopen: setStatus('active', 'reopened'),
};

/** Project names are unique even after closing, so the reply says which kind holds the name. */
function nameFree(
  db: Db,
  workspaceId: string,
  name: string,
  exceptId?: string,
): void {
  const other = db.first<{ id: string; status: string }>(q`
    SELECT id, status FROM projects
    WHERE workspace_id = ${workspaceId} AND name_key = ${nameKey(name)}`);
  if (other && other.id !== exceptId) {
    throw fail(
      409,
      'name_taken',
      `${other.status === 'closed' ? 'A closed' : 'An active'} project already uses that name.`,
    );
  }
}

/** The project named by the input with its (active) workspace. */
function ownedProject(db: Db, input: ManageProjectInput) {
  if (!input.project_id)
    throw required('project_id', `${input.action} a project`);
  const owned = db.first<{ workspace_id: string }>(q`
    SELECT pr.workspace_id FROM projects pr
    JOIN workspaces w ON w.id = pr.workspace_id AND w.archived_at IS NULL
    WHERE pr.id = ${input.project_id}`);
  if (!owned) throw notFound('The project');
  return {
    workspace: resolveWorkspace(db, owned.workspace_id),
    projectId: input.project_id,
  };
}

function oneProject(db: Db, workspace: Workspace, projectId: string) {
  return projectProgress(db, workspace.id, workspace.currency, false).find(
    (row) => row.id === projectId,
  );
}
