// The ten Finance tools, run against a real ledger database inside the Workers runtime.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { FinanceToolName } from '../src/contracts.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Result = Record<string, any>;

function ledger(user: string) {
  const stub = env.LEDGER.getByName(user);
  const call = async (
    name: FinanceToolName,
    input: Result,
  ): Promise<Result> => {
    const outcome = await stub.run(name, input);
    if (!outcome.ok) throw new Error(`${name} failed: ${outcome.error.code}`);
    return JSON.parse(outcome.result);
  };
  const expectError = async (
    name: FinanceToolName,
    input: Result,
    code: string,
  ) => {
    const outcome = await stub.run(name, input);
    expect(outcome.ok ? 'ok' : outcome.error.code).toBe(code);
  };
  return { call, expectError };
}

const uuid = () => crypto.randomUUID();
const MEXICO = { currency: 'MXN', timezone: 'America/Mexico_City' };

describe('a personal ledger', () => {
  const { call, expectError } = ledger('main@impulso.test');

  it('sets up workspaces, accounts, categories and payees', async () => {
    expect((await call('get_context', {})).setup_required).toBe(true);
    await expectError(
      'record_transaction',
      { request_id: uuid(), kind: 'expense', amount: '1' },
      'setup_required',
    );
    await expectError(
      'manage_workspace',
      {
        action: 'create',
        name: 'Yo',
        currency: 'MXN',
        timezone: 'Mars/Olympus',
      },
      'invalid_timezone',
    );
    await expectError(
      'manage_workspace',
      {
        action: 'create',
        name: 'Yo',
        currency: 'XXX',
        timezone: 'UTC',
      },
      'unsupported_currency',
    );
    const yo = await call('manage_workspace', {
      action: 'create',
      name: 'Yo',
      ...MEXICO,
    });
    expect(yo.workspace.is_default).toBe(true);
    const seeded: Result[] = (await call('get_context', {})).categories;
    expect(seeded.some((c) => c.name === 'Vivienda' && !c.parent)).toBe(true);
    expect(
      seeded.some((c) => c.name === 'Renta' && c.parent === 'Vivienda'),
    ).toBe(true);
    expect(
      seeded.some((c) => c.name === 'Salario, facturas' && c.kind === 'income'),
    ).toBe(true);

    const mama = await call('manage_workspace', {
      action: 'create',
      name: 'Mamá',
      ...MEXICO,
    });
    expect(mama.workspace.is_default).toBe(false);
    await expectError(
      'manage_workspace',
      { action: 'create', name: 'yo', currency: 'MXN', timezone: 'UTC' },
      'name_taken',
    );
    // Names compare without regard to case, accented letters included.
    await expectError(
      'manage_workspace',
      { action: 'create', name: 'MAMÁ', currency: 'MXN', timezone: 'UTC' },
      'name_taken',
    );

    const bbva = await call('manage_account', {
      action: 'create',
      name: 'BBVA',
    });
    expect(bbva.account).toMatchObject({
      is_default: true,
      currency: 'MXN',
      balance: '0.00',
    });
    await call('manage_account', {
      action: 'create',
      name: 'Efectivo',
      type: 'cash',
    });
    await call('manage_account', {
      action: 'update',
      account_id: bbva.account.id,
      name: 'BBVA Débito',
    });
    const home = await call('manage_category', {
      action: 'create',
      name: 'Hogar',
      kind: 'expense',
    });
    const food = await call('manage_category', {
      action: 'create',
      name: 'Comida',
      parent_id: home.category.id,
    });
    expect(food.category).toMatchObject({ parent: 'Hogar', kind: 'expense' });
    await expectError(
      'manage_category',
      { action: 'create', name: 'Despensa', parent_id: food.category.id },
      'parent_is_subcategory',
    );
    await expectError(
      'manage_category',
      {
        action: 'update',
        category_id: home.category.id,
        parent_id: food.category.id,
      },
      'parent_is_subcategory',
    );
    await expectError(
      'manage_category',
      { action: 'archive', category_id: home.category.id },
      'has_subcategories',
    );
    await call('manage_payee', {
      action: 'create',
      name: 'Oxxo',
      default_category_id: food.category.id,
    });
    const context = await call('get_context', {});
    expect(context.workspace.name).toBe('Yo');
    expect(context.workspace.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(context.accounts.map((a: Result) => a.name)).toEqual([
      'BBVA Débito',
      'Efectivo',
    ]);
    expect(context.payees).toHaveLength(1);
  });

  it('records with defaults, retries safely and keeps balances', async () => {
    const context = await call('get_context', {});
    const [bbva, cash] = context.accounts;
    const expense = {
      request_id: uuid(),
      kind: 'expense',
      amount: '200.50',
      payee: 'oxxo',
      date: '2026-11-01',
    };
    const first = await call('record_transaction', expense);
    const retry = await call('record_transaction', expense);
    expect(first.status).toBe('created');
    expect(retry.status).toBe('already_processed');
    expect(retry.transaction.id).toBe(first.transaction.id);
    expect(retry.notices).toBeUndefined();
    expect(first.transaction).toMatchObject({
      category: 'Comida',
      payee: 'Oxxo',
      account: 'BBVA Débito',
      amount: '200.50',
    });
    expect(first.account_balance).toBe('-200.50');
    const changed = await call('record_transaction', {
      ...expense,
      amount: '9',
    });
    expect(changed.notices[0]).toContain('differs in: amount');

    await expectError(
      'record_transaction',
      { request_id: uuid(), kind: 'expense', amount: '5', date: '2026-02-30' },
      'invalid_date',
    );
    const transfer = await call('record_transaction', {
      request_id: uuid(),
      kind: 'transfer',
      amount: '1000',
      to_account_id: cash.id,
      date: '2026-11-02',
    });
    expect(transfer.account_balance).toBe('-1200.50');
    await expectError(
      'record_transaction',
      {
        request_id: uuid(),
        kind: 'transfer',
        amount: '5',
        to_account_id: bbva.id,
        account_id: bbva.id,
      },
      'same_account',
    );

    const edited = await call('update_transaction', {
      action: 'edit',
      transaction_id: first.transaction.id,
      amount: '180',
      notes: 'Snacks',
    });
    expect(edited.transaction.amount).toBe('180.00');
    await call('update_transaction', {
      action: 'delete',
      transaction_id: first.transaction.id,
    });
    expect((await call('get_context', {})).accounts[0].balance).toBe(
      '-1000.00',
    );
    await call('update_transaction', {
      action: 'restore',
      transaction_id: first.transaction.id,
    });
    expect(
      (await call('list_transactions', { search: 'snack' })).transactions,
    ).toHaveLength(1);
    expect(
      (await call('list_transactions', { search: 'OXXO' })).transactions,
    ).toHaveLength(1);

    const summary = await call('get_summary', {
      from: '2026-11-01',
      to: '2026-11-30',
      group_by: 'category',
    });
    expect(summary.totals[0]).toMatchObject({
      expense: '180.00',
      income: '0.00',
      net: '-180.00',
    });
    expect(summary.groups[0]).toMatchObject({ key: 'Comida', parent: 'Hogar' });
    const byMonth = await call('get_summary', {
      from: '2026-11-01',
      to: '2026-11-30',
      group_by: 'month',
    });
    expect(byMonth.groups[0].key).toBe('2026-11');
  });

  it('tracks project spending against its budget', async () => {
    const project = await call('manage_project', {
      action: 'create',
      name: 'Viaje Japón',
      budget: '1000',
    });
    await call('record_transaction', {
      request_id: uuid(),
      kind: 'expense',
      amount: '300',
      payee: 'Aeroméxico',
      project_id: project.project.id,
    });
    const progress = (await call('get_context', {})).projects.find(
      (row: Result) => row.id === project.project.id,
    );
    expect(progress).toMatchObject({
      spent: '300.00',
      remaining: '700.00',
      budget: '1000.00',
    });
    await call('manage_project', {
      action: 'close',
      project_id: project.project.id,
    });
    await expectError(
      'record_transaction',
      {
        request_id: uuid(),
        kind: 'expense',
        amount: '1',
        project_id: project.project.id,
      },
      'project_closed',
    );
    await expectError(
      'manage_project',
      { action: 'create', name: 'viaje japón' },
      'name_taken',
    );
  });

  it('keeps debts negative, currencies stable and archives idempotent', async () => {
    const card = { action: 'create', name: 'Tarjeta Nu', type: 'credit_card' };
    await expectError(
      'manage_account',
      { ...card, opening_balance: '5000' },
      'debt_must_be_negative',
    );
    const created = await call('manage_account', {
      ...card,
      opening_balance: '-5000',
    });
    expect(created.account.balance).toBe('-5000.00');
    const overpaid = await call('record_transaction', {
      request_id: uuid(),
      kind: 'income',
      amount: '6000',
      account_id: created.account.id,
    });
    expect(overpaid.notices[0]).toContain('Tarjeta Nu is a card or loan');
    await call('update_transaction', {
      action: 'delete',
      transaction_id: overpaid.transaction.id,
    });

    const context = await call('get_context', {});
    await expectError(
      'manage_workspace',
      { action: 'update', workspace_id: context.workspace.id, currency: 'USD' },
      'workspace_in_use',
    );
    const archive = { action: 'archive', account_id: created.account.id };
    expect((await call('manage_account', archive)).status).toBe('archived');
    expect((await call('manage_account', archive)).status).toBe(
      'already_archived',
    );
    const recorded = await call('record_transaction', {
      request_id: uuid(),
      kind: 'expense',
      amount: '12',
      payee: 'Uber',
    });
    expect('deleted' in recorded.transaction).toBe(false);
  });

  it('moves transactions and accounts between workspaces', async () => {
    const context = await call('get_context', {});
    const mama = context.workspaces.find((row: Result) => row.name === 'Mamá');
    const mamaAccount = await call('manage_account', {
      action: 'create',
      workspace_id: mama.id,
      name: 'Banorte de mamá',
    });
    const { transactions } = await call('list_transactions', {
      search: 'snack',
    });
    const moved = await call('update_transaction', {
      action: 'move',
      transaction_id: transactions[0].id,
      to_workspace_id: mama.id,
    });
    expect(moved.transaction).toMatchObject({
      workspace: 'Mamá',
      category: 'Comida',
      account: 'Banorte de mamá',
      payee: 'Oxxo',
    });
    const savings = await call('manage_account', {
      action: 'create',
      name: 'Ahorro',
    });
    await call('record_transaction', {
      request_id: uuid(),
      kind: 'income',
      amount: '50',
      account_id: savings.account.id,
      payee: 'Oxxo',
    });
    const movedAccount = await call('manage_account', {
      action: 'move',
      account_id: savings.account.id,
      to_workspace_id: mama.id,
    });
    expect(movedAccount.transactions_moved).toBe(1);
    await expectError(
      'manage_account',
      {
        action: 'move',
        account_id: context.accounts[1].id,
        to_workspace_id: mama.id,
      },
      'account_has_transfers',
    );
    const mamaContext = await call('get_context', { workspace_id: mama.id });
    expect(mamaContext.accounts).toHaveLength(2);
    expect(mamaContext.accounts[0].id).toBe(mamaAccount.account.id);
    expect(mamaContext.payees).toHaveLength(1);
    await expectError('get_context', { workspace_id: uuid() }, 'not_found');
  });

  it('merges payees and restores archived records by name', async () => {
    const context = await call('get_context', {});
    const uber = context.payees.find((row: Result) => row.name === 'Uber');
    const duplicate = await call('manage_payee', {
      action: 'create',
      name: 'Uber Trip',
    });
    await call('record_transaction', {
      request_id: uuid(),
      kind: 'expense',
      amount: '40',
      payee: 'Uber Trip',
    });
    const merged = await call('manage_payee', {
      action: 'merge',
      payee_id: duplicate.payee.id,
      into_payee_id: uber.id,
    });
    expect(merged).toMatchObject({
      status: 'merged',
      into: 'Uber',
      transactions_updated: 1,
    });
    const restored = await call('manage_payee', {
      action: 'restore',
      name: 'uber trip',
    });
    expect(restored.status).toBe('restored');
    const account = await call('manage_account', {
      action: 'restore',
      name: 'tarjeta nu',
    });
    expect(account.status).toBe('restored');
  });
});

describe('a period report', () => {
  const { call, expectError } = ledger('report@impulso.test');

  it('carries the earlier balance into a running balance', async () => {
    const book = await call('manage_workspace', {
      action: 'create',
      name: 'Reporte',
      ...MEXICO,
    });
    const workspace_id = book.workspace.id;
    const bank = (
      await call('manage_account', {
        action: 'create',
        workspace_id,
        name: 'Banco',
        opening_balance: '100',
      })
    ).account;
    const card = (
      await call('manage_account', {
        action: 'create',
        workspace_id,
        name: 'Tarjeta',
        type: 'credit_card',
        opening_balance: '-50',
      })
    ).account;
    const record = (kind: string, amount: string, date: string, extra = {}) =>
      call('record_transaction', {
        request_id: uuid(),
        workspace_id,
        kind,
        amount,
        date,
        account_id: bank.id,
        ...extra,
      });
    await record('expense', '30', '2026-09-10');
    await record('income', '500', '2026-10-03', { payee: 'Nómina' });
    await record('transfer', '200', '2026-10-05', { to_account_id: card.id });
    await record('expense', '70.25', '2026-11-02', {
      account_id: card.id,
      notes: 'Súper',
    });
    const removed = await record('expense', '999', '2026-10-20');
    await call('update_transaction', {
      action: 'delete',
      transaction_id: removed.transaction.id,
    });
    await record('expense', '1', '2026-12-01');

    const period = {
      workspace_id,
      from: '2026-10-01',
      to: '2026-11-30',
      statement: true,
    };
    const report = await call('get_summary', period);
    expect(report.opening_date).toBe('2026-09-30');
    expect(report.statements).toHaveLength(1);
    const [mxn] = report.statements;
    expect(mxn).toMatchObject({
      opening_balance: '20.00',
      income: '500.00',
      expense: '70.25',
      transfers: '0.00',
      closing_balance: '449.75',
      count: 3,
    });
    expect(
      mxn.rows.map((row: Result) => `${row.date} ${row.change} ${row.balance}`),
    ).toEqual([
      '2026-10-03 500.00 520.00',
      '2026-10-05 0.00 520.00',
      '2026-11-02 -70.25 449.75',
    ]);
    expect(mxn.rows[0].payee).toBe('Nómina');
    expect(mxn.rows[1].to_account).toBe('Tarjeta');
    expect(mxn.rows[2].notes).toBe('Súper');

    const single = await call('get_summary', {
      ...period,
      account_id: card.id,
    });
    expect(single.account).toBe('Tarjeta');
    expect(single.statements[0]).toMatchObject({
      opening_balance: '-50.00',
      transfers: '200.00',
      closing_balance: '79.75',
    });
    expect(single.statements[0].rows[0].change).toBe('200.00');

    const quiet = await call('get_summary', {
      workspace_id,
      from: '2026-08-01',
      to: '2026-08-31',
      statement: true,
    });
    expect(quiet.statements[0]).toMatchObject({
      opening_balance: '50.00',
      closing_balance: '50.00',
      count: 0,
      rows: [],
    });

    const year = await call('get_summary', {
      workspace_id,
      from: '2026-01-01',
      to: '2026-12-31',
      statement: true,
    });
    const totals = (await call('get_context', { workspace_id })).totals;
    expect(year.statements[0].closing_balance).toBe(totals[0].balance);
    await expectError(
      'get_summary',
      { ...period, group_by: 'month' },
      'invalid_input',
    );
    await expectError(
      'get_summary',
      { workspace_id, account_id: bank.id },
      'invalid_input',
    );
  });

  it('lists newest first, same-day rows by when they were recorded', async () => {
    const book = await call('manage_workspace', {
      action: 'create',
      name: 'Orden',
      ...MEXICO,
    });
    const workspace_id = book.workspace.id;
    await call('manage_account', {
      action: 'create',
      workspace_id,
      name: 'Caja',
    });
    for (const [amount, date] of [
      ['4', '2026-10-04'],
      ['1', '2026-10-05'],
      ['2', '2026-10-05'],
      ['3', '2026-10-05'],
    ]) {
      await call('record_transaction', {
        request_id: uuid(),
        workspace_id,
        kind: 'expense',
        amount,
        date,
      });
    }
    const amounts = (page: Result) =>
      page.transactions.map((row: Result) => row.amount);
    const firstPage = await call('list_transactions', {
      workspace_id,
      limit: 2,
    });
    expect(amounts(firstPage)).toEqual(['3.00', '2.00']);
    expect(firstPage.next_cursor).toBe(
      `2026-10-05|${firstPage.transactions[1].id}`,
    );
    const secondPage = await call('list_transactions', {
      workspace_id,
      limit: 2,
      cursor: firstPage.next_cursor,
    });
    expect(amounts(secondPage)).toEqual(['1.00', '4.00']);
    expect(secondPage.next_cursor).toBeNull();
    await expectError(
      'list_transactions',
      { workspace_id, cursor: `2026-10-05|${'-'.repeat(36)}` },
      'invalid_cursor',
    );
    await expectError(
      'list_transactions',
      { workspace_id, cursor: `2026-10-05|${uuid()}` },
      'invalid_cursor',
    );
  });
});

describe('ledger boundaries', () => {
  it("keeps each person's data in their own ledger", async () => {
    const first = ledger('first@impulso.test');
    const second = ledger('second@impulso.test');
    await first.call('manage_workspace', {
      action: 'create',
      name: 'Privado',
      ...MEXICO,
    });
    expect((await second.call('get_context', {})).setup_required).toBe(true);
  });

  it('leaves nothing behind when a tool fails part-way', async () => {
    const { call, expectError } = ledger('rollback@impulso.test');
    await call('manage_workspace', { action: 'create', name: 'Yo', ...MEXICO });
    await call('manage_account', { action: 'create', name: 'Banco' });
    const cash = await call('manage_account', {
      action: 'create',
      name: 'Caja',
      currency: 'USD',
    });
    // The payee is created before the currency check refuses the transfer.
    await expectError(
      'record_transaction',
      {
        request_id: uuid(),
        kind: 'transfer',
        amount: '10',
        to_account_id: cash.account.id,
        payee: 'Fantasma',
      },
      'currency_mismatch',
    );
    expect((await call('get_context', {})).payees).toEqual([]);
  });

  it('refuses unknown tools and malformed input', async () => {
    const stub = env.LEDGER.getByName('input@impulso.test');
    const unknown = await stub.run('drop_everything', {});
    expect(unknown.ok ? 'ok' : unknown.error.code).toBe('not_found');
    const malformed = await stub.run('record_transaction', {
      kind: 'expense',
      amount: '1,50',
    });
    expect(malformed.ok ? 'ok' : malformed.error.code).toBe('invalid_input');
  });
});
