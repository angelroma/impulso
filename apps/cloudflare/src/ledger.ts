// One Ledger per signed-in user: a Durable Object holding that user's whole SQLite database.
// Only one tool call runs inside it at a time and each call is one transaction, so a failed tool
// leaves nothing behind and two calls can never interleave.
import { DurableObject } from 'cloudflare:workers';
import { FINANCE_TOOLS, type FinanceToolName } from './contracts.ts';
import { Db, type Row } from './db.ts';
import {
  ApiError,
  type ErrorBody,
  errorBody,
  translateDatabaseError,
} from './errors.ts';
import { manageAccount } from './finance/accounts.ts';
import { manageCategory, managePayee } from './finance/labels.ts';
import { manageProject } from './finance/projects.ts';
import { getSummary, listTransactions } from './finance/reports.ts';
import {
  recordTransaction,
  updateTransaction,
} from './finance/transactions.ts';
import { getContext, manageWorkspace } from './finance/workspaces.ts';
import { importSnapshot } from './import.ts';
import { migrate } from './schema.ts';

// Inputs are validated against FINANCE_TOOLS before a handler runs, so each one receives its own
// parsed input type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (db: Db, input: any) => Row;

const HANDLERS: Record<FinanceToolName, Handler> = {
  get_context: getContext,
  manage_workspace: manageWorkspace,
  manage_account: manageAccount,
  manage_category: manageCategory,
  manage_payee: managePayee,
  manage_project: manageProject,
  record_transaction: recordTransaction,
  update_transaction: updateTransaction,
  list_transactions: listTransactions,
  get_summary: getSummary,
};

/** A tool result as JSON text, or the safe error to show instead. */
export type ToolOutcome =
  { ok: true; result: string } | { ok: false; error: ErrorBody };

export function isFinanceTool(name: string): name is FinanceToolName {
  return Object.hasOwn(FINANCE_TOOLS, name);
}

export class Ledger extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage);
  }

  /** Validates and runs one Finance tool. */
  run(name: string, rawInput: unknown): ToolOutcome {
    try {
      if (!isFinanceTool(name))
        throw new ApiError(404, 'not_found', 'That tool does not exist.');
      const parsed = FINANCE_TOOLS[name].input.safeParse(rawInput ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const field = issue?.path.join('.') || 'input';
        throw new ApiError(
          400,
          'invalid_input',
          `${field}: ${issue?.message ?? 'invalid value'}`,
        );
      }
      const result = this.ctx.storage.transactionSync(() =>
        HANDLERS[name](new Db(this.ctx.storage.sql), parsed.data),
      );
      return { ok: true, result: JSON.stringify(result) };
    } catch (error) {
      return { ok: false, error: errorBody(translateDatabaseError(error)) };
    }
  }

  /** One-time load of a snapshot from the previous database; refuses a ledger that has data. */
  importSnapshot(snapshot: unknown): ToolOutcome {
    try {
      const counts = this.ctx.storage.transactionSync(() =>
        importSnapshot(new Db(this.ctx.storage.sql), snapshot),
      );
      return { ok: true, result: JSON.stringify(counts) };
    } catch (error) {
      return { ok: false, error: errorBody(translateDatabaseError(error)) };
    }
  }
}
