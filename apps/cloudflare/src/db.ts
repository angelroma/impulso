// A small synchronous SQL layer over a Durable Object's SQLite storage. Queries are written with
// the `q` tag: interpolated values become bound parameters and interpolated fragments are inlined,
// so no value is ever concatenated into SQL text.

export class Fragment {
  constructor(
    readonly text: string,
    readonly params: readonly unknown[],
  ) {}
}

function bind(value: unknown): unknown {
  if (value === undefined)
    throw new TypeError('A query parameter is undefined.');
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

export function q(
  strings: TemplateStringsArray,
  ...values: unknown[]
): Fragment {
  let text = strings[0];
  const params: unknown[] = [];
  values.forEach((value, index) => {
    if (value instanceof Fragment) {
      text += value.text;
      params.push(...value.params);
    } else {
      text += '?';
      params.push(bind(value));
    }
    text += strings[index + 1];
  });
  return new Fragment(text, params);
}

export const nothing = new Fragment('', []);

/** "(?, ?, ?)" for an IN list. */
export function list(values: readonly unknown[]): Fragment {
  return new Fragment(
    `(${values.map(() => '?').join(', ')})`,
    values.map(bind),
  );
}

/** "a = ?, b = ?" for an UPDATE. Column names come from code, never from input. */
export function assignments(changes: Record<string, unknown>): Fragment {
  const columns = Object.keys(changes);
  for (const column of columns) {
    if (!/^[a-z_]+$/.test(column)) throw new TypeError('Invalid column name.');
  }
  return new Fragment(
    columns.map((column) => `${column} = ?`).join(', '),
    columns.map((column) => bind(changes[column])),
  );
}

export type Row = Record<string, unknown>;

/** One tool call's view of the database: the storage plus the single timestamp it writes. */
export class Db {
  #now: string | undefined;

  constructor(private readonly storage: SqlStorage) {}

  /**
   * Every row a tool call writes carries the same timestamp, like now() in one transaction. The
   * ledger's clock never repeats or goes back, so "recorded later" always sorts later, even for
   * two calls in the same millisecond. Read-only calls never ask for it and so write nothing.
   */
  get now(): string {
    if (this.#now === undefined) {
      const { last_ms } = this.storage
        .exec<{ last_ms: number }>(`SELECT last_ms FROM clock`)
        .one();
      const ms = Math.max(Date.now(), last_ms + 1);
      this.storage.exec(`UPDATE clock SET last_ms = ?`, ms);
      this.#now = new Date(ms).toISOString();
    }
    return this.#now;
  }

  all<T = Row>(query: Fragment): T[] {
    return this.storage.exec(query.text, ...query.params).toArray() as T[];
  }

  first<T = Row>(query: Fragment): T | undefined {
    return this.all<T>(query)[0];
  }

  run(query: Fragment): void {
    this.storage.exec(query.text, ...query.params).toArray();
  }
}

/** Names compare case-insensitively through this key; SQLite's lower() only knows ASCII. */
export function nameKey(name: string): string {
  return name.toLowerCase();
}

/** SQLite stores booleans as 0 or 1; replies use true and false. */
export function withBooleans<T extends Row>(row: T, ...columns: string[]): T {
  const result: Row = { ...row };
  for (const column of columns) {
    if (column in result && result[column] !== null)
      result[column] = result[column] === 1;
  }
  return result as T;
}
