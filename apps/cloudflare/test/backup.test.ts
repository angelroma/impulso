// Backups: a change makes the ledger write a snapshot to the bucket, and that file restores it.
import { runDurableObjectAlarm } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import {
  backupKey,
  backupPrefix,
  BACKUPS_KEPT,
  saveBackup,
} from '../src/backup.ts';
import { snapshotSchema } from '../src/import.ts';

const bucket = env.BACKUPS!;

const run = async (
  user: string,
  name: string,
  input: Record<string, unknown>,
) => {
  const outcome = await env.LEDGER.getByName(user).run(name, input);
  if (!outcome.ok) throw new Error(outcome.error.code);
  return JSON.parse(outcome.result);
};

const keysOf = async (user: string) =>
  (await bucket.list({ prefix: backupPrefix(user) })).objects.map(
    (object) => object.key,
  );

const balances = async (user: string) =>
  (await run(user, 'get_context', {})).accounts.map(
    (account: { name: string; balance: string }) => [
      account.name,
      account.balance,
    ],
  );

/** A workspace, one account opened at 1000.00 and one expense of 250.50. */
async function seed(user: string) {
  await run(user, 'manage_workspace', {
    action: 'create',
    name: 'Yo',
    currency: 'MXN',
    timezone: 'America/Mexico_City',
  });
  await run(user, 'manage_account', {
    action: 'create',
    name: 'Banco',
    opening_balance: '1000',
  });
  await run(user, 'record_transaction', {
    request_id: crypto.randomUUID(),
    kind: 'expense',
    amount: '250.50',
    payee: 'Súper',
  });
}

describe('backing up a ledger', () => {
  it('writes nothing for a ledger with no data', async () => {
    const user = 'backup-empty@impulso.test';
    await run(user, 'get_context', {});
    await runDurableObjectAlarm(env.LEDGER.getByName(user));
    expect(await keysOf(user)).toEqual([]);
  });

  it('writes one file a day after a change, and none for reading', async () => {
    const user = 'backup@impulso.test';
    const stub = env.LEDGER.getByName(user);
    await seed(user);
    expect(await keysOf(user)).toEqual([]);

    // The change scheduled the alarm; running it writes today's file.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const key = backupKey(user, new Date());
    expect(await keysOf(user)).toEqual([key]);
    const saved = snapshotSchema.parse(await (await bucket.get(key))!.json());
    expect(saved.workspaces.map((row) => row.name)).toEqual(['Yo']);
    expect(saved.accounts).toMatchObject([
      { name: 'Banco', opening_balance: '1000.00', is_default: true },
    ]);
    expect(saved.transactions).toMatchObject([{ amount: '250.50' }]);

    // Reading schedules nothing once a backup exists; a new change does.
    await run(user, 'get_context', {});
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    await run(user, 'record_transaction', {
      request_id: crypto.randomUUID(),
      kind: 'income',
      amount: '10',
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // Same day, same file: it now holds both transactions.
    expect(await keysOf(user)).toEqual([key]);
    const again = snapshotSchema.parse(await (await bucket.get(key))!.json());
    expect(again.transactions).toHaveLength(2);
  });

  it('restores a backup into an empty ledger and over a changed one', async () => {
    const user = 'backup-source@impulso.test';
    await seed(user);
    await runDurableObjectAlarm(env.LEDGER.getByName(user));
    const saved = await (await bucket.get(backupKey(user, new Date())))!.json();
    expect(await balances(user)).toEqual([['Banco', '749.50']]);

    // Into an empty ledger.
    const copy = 'backup-copy@impulso.test';
    const loaded = await env.LEDGER.getByName(copy).importSnapshot(saved);
    expect(loaded.ok).toBe(true);
    expect(await balances(copy)).toEqual([['Banco', '749.50']]);

    // Over a ledger that changed since: refused without replace, restored with it.
    await run(user, 'record_transaction', {
      request_id: crypto.randomUUID(),
      kind: 'expense',
      amount: '700',
    });
    expect(await balances(user)).toEqual([['Banco', '49.50']]);
    const stub = env.LEDGER.getByName(user);
    const refused = await stub.importSnapshot(saved);
    expect(refused.ok ? 'ok' : refused.error.code).toBe('ledger_not_empty');
    const restored = await stub.importSnapshot(saved, { replace: true });
    expect(restored.ok).toBe(true);
    expect(await balances(user)).toEqual([['Banco', '749.50']]);
    const listed = await run(user, 'list_transactions', {});
    expect(listed.transactions).toHaveLength(1);

    // A snapshot that fails to load leaves the ledger as it was.
    const broken = await stub.importSnapshot(
      { ...(saved as object), version: 2 },
      { replace: true },
    );
    expect(broken.ok).toBe(false);
    expect(await balances(user)).toEqual([['Banco', '749.50']]);
  });

  it('keeps only the newest daily files', async () => {
    const user = 'backup-old@impulso.test';
    const empty = snapshotSchema.parse({
      version: 1,
      workspaces: [],
      accounts: [],
      categories: [],
      payees: [],
      projects: [],
      transactions: [],
    });
    const day = (offset: number) =>
      new Date(Date.UTC(2026, 0, 1) + offset * 86_400_000);
    for (let offset = 0; offset < BACKUPS_KEPT + 1; offset++) {
      await bucket.put(backupKey(user, day(offset)), '{}');
    }
    await saveBackup(bucket, user, empty, day(BACKUPS_KEPT + 1));
    const keys = (await keysOf(user)).sort();
    expect(keys).toHaveLength(BACKUPS_KEPT);
    // The two oldest days are gone; the newest is the one just written.
    expect(keys[0]).toBe(backupKey(user, day(2)));
    expect(keys.at(-1)).toBe(backupKey(user, day(BACKUPS_KEPT + 1)));
  });
});
