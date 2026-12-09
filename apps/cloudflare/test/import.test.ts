// The one-time import: a snapshot from the previous database must produce the same balances.
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

const W = '11111111-1111-4111-8111-111111111111';
const BANK = '22222222-2222-4222-8222-222222222222';
const CARD = '33333333-3333-4333-8333-333333333333';
const HOME = '44444444-4444-4444-8444-444444444444';
const RENT = '55555555-5555-4555-8555-555555555555';
const PAYEE = '66666666-6666-4666-8666-666666666666';
const PROJECT = '77777777-7777-4777-8777-777777777777';
const at = (second: number) =>
  `2026-11-0${1 + (second % 9)}T10:00:0${second % 10}.000Z`;
const stamps = (second: number) => ({
  created_at: at(second),
  updated_at: at(second),
});

const transaction = (n: number, fields: Record<string, unknown>) => ({
  id: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`,
  workspace_id: W,
  account_id: BANK,
  to_account_id: null,
  payee_id: null,
  category_id: null,
  project_id: null,
  notes: null,
  request_id: `bbbbbbbb-bbbb-4bbb-8bbb-00000000000${n}`,
  deleted_at: null,
  ...stamps(n),
  ...fields,
});

const snapshot = {
  version: 1,
  workspaces: [
    {
      id: W,
      name: 'Mamá',
      currency: 'MXN',
      timezone: 'America/Mexico_City',
      is_default: true,
      archived_at: null,
      ...stamps(0),
    },
  ],
  accounts: [
    {
      id: BANK,
      workspace_id: W,
      name: 'Banco',
      type: 'checking',
      currency: 'MXN',
      opening_balance: '1500.50',
      is_default: true,
      archived_at: null,
      ...stamps(1),
    },
    {
      id: CARD,
      workspace_id: W,
      name: 'Tarjeta',
      type: 'credit_card',
      currency: 'MXN',
      opening_balance: '-300',
      is_default: false,
      archived_at: null,
      ...stamps(2),
    },
  ],
  // The subcategory comes first on purpose: the import must still place its parent before it.
  categories: [
    {
      id: RENT,
      workspace_id: W,
      name: 'Renta',
      parent_id: HOME,
      kind: 'expense',
      archived_at: null,
      ...stamps(3),
    },
    {
      id: HOME,
      workspace_id: W,
      name: 'Vivienda',
      parent_id: null,
      kind: 'expense',
      archived_at: null,
      ...stamps(3),
    },
  ],
  payees: [
    {
      id: PAYEE,
      workspace_id: W,
      name: 'Casero',
      default_category_id: RENT,
      archived_at: null,
      ...stamps(4),
    },
  ],
  projects: [
    {
      id: PROJECT,
      workspace_id: W,
      name: 'Mudanza',
      status: 'active',
      budget: '9000.00',
      start_date: null,
      end_date: null,
      notes: null,
      ...stamps(5),
    },
  ],
  transactions: [
    transaction(1, {
      kind: 'expense',
      amount: '8000.00',
      occurred_on: '2026-11-01',
      payee_id: PAYEE,
      category_id: RENT,
      project_id: PROJECT,
    }),
    transaction(2, {
      kind: 'income',
      amount: '12000.25',
      occurred_on: '2026-11-02',
    }),
    transaction(3, {
      kind: 'transfer',
      amount: '300',
      occurred_on: '2026-11-03',
      to_account_id: CARD,
    }),
    transaction(4, {
      kind: 'expense',
      amount: '99.99',
      occurred_on: '2026-11-04',
      deleted_at: at(6),
    }),
  ],
};

const run = async (
  user: string,
  name: string,
  input: Record<string, unknown>,
) => {
  const outcome = await env.LEDGER.getByName(user).run(name, input);
  if (!outcome.ok) throw new Error(outcome.error.code);
  return JSON.parse(outcome.result);
};

describe('importing a snapshot', () => {
  it('reproduces balances, links and history', async () => {
    const stub = env.LEDGER.getByName('import@impulso.test');
    const outcome = await stub.importSnapshot(snapshot);
    expect(outcome.ok && JSON.parse(outcome.result)).toEqual({
      workspaces: 1,
      accounts: 2,
      categories: 2,
      payees: 1,
      projects: 1,
      transactions: 4,
    });
    const context = await run('import@impulso.test', 'get_context', {});
    expect(context.workspace.name).toBe('Mamá');
    // 1500.50 - 8000 + 12000.25 - 300 = 5200.75; the card goes from -300 to 0.
    expect(
      context.accounts.map((a: { name: string; balance: string }) => [
        a.name,
        a.balance,
      ]),
    ).toEqual([
      ['Banco', '5200.75'],
      ['Tarjeta', '0.00'],
    ]);
    expect(context.totals).toEqual([
      { currency: 'MXN', balance: '5200.75', accounts: 2 },
    ]);
    expect(context.projects[0]).toMatchObject({
      spent: '8000.00',
      remaining: '1000.00',
    });
    expect(context.payees[0]).toMatchObject({
      name: 'Casero',
      default_category_id: RENT,
    });

    const listed = await run('import@impulso.test', 'list_transactions', {
      include_deleted: true,
    });
    expect(listed.transactions).toHaveLength(4);
    expect(listed.transactions[0]).toMatchObject({
      amount: '99.99',
      deleted: true,
    });

    // A transaction recorded after the import sorts after everything imported on the same day.
    const recorded = await run('import@impulso.test', 'record_transaction', {
      request_id: crypto.randomUUID(),
      kind: 'expense',
      amount: '1',
      date: '2026-11-03',
      payee: 'casero',
    });
    expect(recorded.transaction).toMatchObject({
      payee: 'Casero',
      category: 'Renta',
    });
    const sameDay = await run('import@impulso.test', 'list_transactions', {
      from: '2026-11-03',
      to: '2026-11-03',
    });
    expect(
      sameDay.transactions.map((row: { amount: string }) => row.amount),
    ).toEqual(['1.00', '300.00']);
  });

  it('refuses a ledger that already has data, and malformed snapshots', async () => {
    const stub = env.LEDGER.getByName('import@impulso.test');
    const again = await stub.importSnapshot(snapshot);
    expect(again.ok ? 'ok' : again.error.code).toBe('ledger_not_empty');
    const fresh = env.LEDGER.getByName('import-bad@impulso.test');
    const bad = await fresh.importSnapshot({ ...snapshot, version: 2 });
    expect(bad.ok ? 'ok' : bad.error.code).toBe('invalid_snapshot');
    const broken = await fresh.importSnapshot({
      ...snapshot,
      accounts: [
        { ...snapshot.accounts[0], workspace_id: crypto.randomUUID() },
      ],
    });
    expect(broken.ok ? 'ok' : broken.error.code).toBe('invalid_reference');
    // A failed import leaves the ledger empty, so it can be retried.
    expect(
      (await run('import-bad@impulso.test', 'get_context', {})).setup_required,
    ).toBe(true);
  });

  it('does not expose the import route without its secret', async () => {
    const response = await exports.default.fetch(
      new Request('http://localhost:8787/admin/import', {
        method: 'POST',
        body: '{}',
      }),
    );
    expect(response.status).toBe(404);
  });
});
