// One Ledger per signed-in user: a Durable Object holding that user's whole SQLite database.
// Only one tool call runs inside it at a time and each call is one transaction, so a failed tool
// leaves nothing behind and two calls can never interleave.
import { DurableObject } from 'cloudflare:workers';
import { BACKUP_DELAY_MS, exportSnapshot, saveBackup } from './backup.ts';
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

/** Tools that never write; every other tool makes the ledger due for a backup. */
const READ_ONLY: ReadonlySet<string> = new Set([
  'get_context',
  'list_transactions',
  'get_summary',
]);
const LAST_BACKUP = 'backup:last_at';

export class Ledger extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage);
  }

  /** Validates and runs one Finance tool. */
  async run(name: string, rawInput: unknown): Promise<ToolOutcome> {
    const outcome = this.runTool(name, rawInput);
    if (outcome.ok) await this.scheduleBackup(!READ_ONLY.has(name));
    return outcome;
  }

  /**
   * Sets the alarm that writes the backup, unless one is already waiting. A ledger that has never
   * been backed up is scheduled on any use, so existing data is covered without waiting for a
   * change.
   */
  private async scheduleBackup(changed: boolean): Promise<void> {
    if (!this.env.BACKUPS) return;
    if (!changed && (await this.ctx.storage.get(LAST_BACKUP)) !== undefined)
      return;
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    await this.ctx.storage.setAlarm(Date.now() + BACKUP_DELAY_MS);
  }

  /** Writes today's backup. A failure throws, and the runtime retries the alarm. */
  override async alarm(): Promise<void> {
    if (!this.env.BACKUPS) return;
    const snapshot = this.ctx.storage.transactionSync(() =>
      exportSnapshot(new Db(this.ctx.storage.sql)),
    );
    // Nothing to protect yet, and an empty file must never replace a real one.
    if (snapshot.workspaces.length === 0) return;
    const at = new Date();
    const ledger = this.ctx.id.name ?? this.ctx.id.toString();
    await saveBackup(this.env.BACKUPS, ledger, snapshot, at);
    await this.ctx.storage.put(LAST_BACKUP, at.toISOString());
  }

  private runTool(name: string, rawInput: unknown): ToolOutcome {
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

  /**
   * Loads a snapshot: the one-time migration into an empty ledger, or with `replace` the restore
   * of a backup over whatever the ledger holds.
   */
  async importSnapshot(
    snapshot: unknown,
    options: { replace?: boolean } = {},
  ): Promise<ToolOutcome> {
    try {
      const counts = this.ctx.storage.transactionSync(() =>
        importSnapshot(new Db(this.ctx.storage.sql), snapshot, options),
      );
      await this.scheduleBackup(true);
      return { ok: true, result: JSON.stringify(counts) };
    } catch (error) {
      return { ok: false, error: errorBody(translateDatabaseError(error)) };
    }
  }
}
