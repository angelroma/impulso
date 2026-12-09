// Money is stored as whole cents (SQLite has no exact decimal type) and crosses the tool boundary
// as a decimal string with two decimals, for example "250.50". All arithmetic is integer.

/** "250.5" -> 25050. The contracts already limit input to 12 digits and two decimals. */
export function toCents(amount: string): number {
  const negative = amount.startsWith('-');
  const [whole, fraction = ''] = (negative ? amount.slice(1) : amount).split(
    '.',
  );
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return negative ? -cents : cents;
}

/** 25050 -> "250.50". */
export function fromCents(cents: number): string {
  const absolute = Math.abs(cents);
  const text = `${Math.trunc(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
  return cents < 0 ? `-${text}` : text;
}

/** Converts the named cent columns of a row into decimal strings; null stays null. */
export function withMoney<T extends Record<string, unknown>>(
  row: T,
  ...columns: string[]
): T {
  const result: Record<string, unknown> = { ...row };
  for (const column of columns) {
    const value = result[column];
    if (typeof value === 'number') result[column] = fromCents(value);
  }
  return result as T;
}
