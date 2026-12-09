// The ledger schema. Each user has their own SQLite database inside a Durable Object, so tables
// carry no owner column. Money is whole cents, ids are UUID text, dates are YYYY-MM-DD text and
// timestamps are ISO 8601 text. Enumerated values live in reference tables with text-code keys.

const CURRENCIES: readonly (readonly [string, string])[] = [
  ['MXN', 'Mexican peso'],
  ['USD', 'US dollar'],
  ['CAD', 'Canadian dollar'],
  ['EUR', 'Euro'],
  ['GBP', 'Pound sterling'],
  ['CHF', 'Swiss franc'],
  ['JPY', 'Japanese yen'],
  ['CNY', 'Chinese yuan'],
  ['HKD', 'Hong Kong dollar'],
  ['SGD', 'Singapore dollar'],
  ['KRW', 'South Korean won'],
  ['INR', 'Indian rupee'],
  ['AUD', 'Australian dollar'],
  ['NZD', 'New Zealand dollar'],
  ['SEK', 'Swedish krona'],
  ['NOK', 'Norwegian krone'],
  ['DKK', 'Danish krone'],
  ['PLN', 'Polish zloty'],
  ['CZK', 'Czech koruna'],
  ['TRY', 'Turkish lira'],
  ['ILS', 'Israeli new shekel'],
  ['AED', 'UAE dirham'],
  ['SAR', 'Saudi riyal'],
  ['ZAR', 'South African rand'],
  ['BRL', 'Brazilian real'],
  ['ARS', 'Argentine peso'],
  ['CLP', 'Chilean peso'],
  ['COP', 'Colombian peso'],
  ['PEN', 'Peruvian sol'],
  ['UYU', 'Uruguayan peso'],
  ['GTQ', 'Guatemalan quetzal'],
  ['CRC', 'Costa Rican colon'],
  ['DOP', 'Dominican peso'],
];

const NAME = 'CHECK (length(trim(name)) BETWEEN 1 AND 100)';
const STAMPS = 'created_at TEXT NOT NULL, updated_at TEXT NOT NULL';

// Each entry is one schema version, applied in order and never edited once deployed.
const MIGRATIONS: readonly (readonly string[])[] = [
  [
    // The last timestamp handed out, so every write sorts after the one before it.
    `CREATE TABLE clock (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_ms INTEGER NOT NULL
    ) STRICT`,
    `INSERT INTO clock (id, last_ms) VALUES (1, 0)`,
    `CREATE TABLE currencies (code TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT`,
    `CREATE TABLE account_types (
      code TEXT PRIMARY KEY,
      is_liability INTEGER NOT NULL DEFAULT 0 CHECK (is_liability IN (0, 1))
    ) STRICT`,
    `CREATE TABLE transaction_kinds (code TEXT PRIMARY KEY) STRICT`,
    `CREATE TABLE category_kinds (
      code TEXT PRIMARY KEY REFERENCES transaction_kinds(code)
    ) STRICT`,
    `CREATE TABLE project_statuses (code TEXT PRIMARY KEY) STRICT`,
    `INSERT INTO account_types (code, is_liability) VALUES
      ('cash', 0), ('checking', 0), ('savings', 0), ('investment', 0),
      ('credit_card', 1), ('loan', 1)`,
    `INSERT INTO transaction_kinds (code) VALUES ('income'), ('expense'), ('transfer')`,
    `INSERT INTO category_kinds (code) VALUES ('income'), ('expense')`,
    `INSERT INTO project_statuses (code) VALUES ('active'), ('closed')`,

    // Independent containers, for example "Yo", "Mamá" or "Negocio".
    `CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL ${NAME},
      name_key TEXT NOT NULL,
      currency TEXT NOT NULL REFERENCES currencies(code),
      timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      archived_at TEXT,
      ${STAMPS},
      CHECK (NOT (is_default = 1 AND archived_at IS NOT NULL))
    ) STRICT`,
    `CREATE UNIQUE INDEX workspaces_one_default_idx ON workspaces (is_default)
      WHERE is_default = 1`,
    `CREATE UNIQUE INDEX workspaces_active_name_idx ON workspaces (name_key)
      WHERE archived_at IS NULL`,

    // Real accounts only: banks, cards, cash. Debts are projects.
    `CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL ${NAME},
      name_key TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'checking' REFERENCES account_types(code),
      currency TEXT NOT NULL REFERENCES currencies(code),
      opening_balance INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
      archived_at TEXT,
      ${STAMPS},
      CHECK (NOT (is_default = 1 AND archived_at IS NOT NULL))
    ) STRICT`,
    `CREATE UNIQUE INDEX accounts_one_default_idx ON accounts (workspace_id)
      WHERE is_default = 1`,
    `CREATE UNIQUE INDEX accounts_active_name_idx ON accounts (workspace_id, name_key)
      WHERE archived_at IS NULL`,

    // General income or expense labels; parent_id makes a subcategory, one level deep.
    `CREATE TABLE categories (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL ${NAME},
      name_key TEXT NOT NULL,
      parent_id TEXT REFERENCES categories(id),
      kind TEXT NOT NULL REFERENCES category_kinds(code),
      archived_at TEXT,
      ${STAMPS},
      CHECK (parent_id IS NULL OR parent_id <> id)
    ) STRICT`,
    `CREATE INDEX categories_parent_idx ON categories (workspace_id, parent_id)
      WHERE parent_id IS NOT NULL`,
    `CREATE UNIQUE INDEX categories_active_name_idx ON categories (workspace_id, kind, name_key)
      WHERE archived_at IS NULL`,

    // Who was paid or who paid; the default category skips categorization questions.
    `CREATE TABLE payees (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL ${NAME},
      name_key TEXT NOT NULL,
      default_category_id TEXT REFERENCES categories(id),
      archived_at TEXT,
      ${STAMPS}
    ) STRICT`,
    `CREATE UNIQUE INDEX payees_active_name_idx ON payees (workspace_id, name_key)
      WHERE archived_at IS NULL`,
    `CREATE INDEX payees_default_category_idx ON payees (workspace_id, default_category_id)`,

    // Cross-category buckets such as "Viaje Japón"; spent and remaining are computed on read.
    `CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      name TEXT NOT NULL ${NAME},
      name_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' REFERENCES project_statuses(code),
      budget INTEGER CHECK (budget IS NULL OR budget > 0),
      start_date TEXT,
      end_date TEXT,
      notes TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
      ${STAMPS},
      CHECK (start_date IS NULL OR end_date IS NULL OR end_date >= start_date)
    ) STRICT`,
    `CREATE UNIQUE INDEX projects_name_idx ON projects (workspace_id, name_key)`,

    // One row per income, expense or transfer. deleted_at is a restorable soft delete.
    `CREATE TABLE transactions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      account_id TEXT NOT NULL REFERENCES accounts(id),
      to_account_id TEXT REFERENCES accounts(id),
      kind TEXT NOT NULL REFERENCES transaction_kinds(code),
      amount INTEGER NOT NULL CHECK (amount > 0),
      occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      payee_id TEXT REFERENCES payees(id),
      category_id TEXT REFERENCES categories(id),
      project_id TEXT REFERENCES projects(id),
      notes TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
      request_id TEXT NOT NULL UNIQUE,
      deleted_at TEXT,
      ${STAMPS},
      CHECK ((kind = 'transfer') = (to_account_id IS NOT NULL)),
      CHECK (to_account_id IS NULL OR to_account_id <> account_id),
      CHECK (kind <> 'transfer' OR category_id IS NULL)
    ) STRICT`,
    `CREATE INDEX transactions_workspace_date_idx ON transactions
      (workspace_id, occurred_on DESC, id)`,
    `CREATE INDEX transactions_account_idx ON transactions (workspace_id, account_id)`,
    `CREATE INDEX transactions_to_account_idx ON transactions (workspace_id, to_account_id)
      WHERE to_account_id IS NOT NULL`,
    `CREATE INDEX transactions_payee_idx ON transactions (workspace_id, payee_id)
      WHERE payee_id IS NOT NULL`,
    `CREATE INDEX transactions_category_idx ON transactions (workspace_id, category_id)
      WHERE category_id IS NOT NULL`,
    `CREATE INDEX transactions_project_idx ON transactions (workspace_id, project_id)
      WHERE project_id IS NOT NULL`,
  ],
];

/** Brings a ledger database up to the current schema. Safe to call on every start. */
export function migrate(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  sql.exec(
    `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL) STRICT`,
  );
  const applied = sql
    .exec<{ version: number }>(
      `SELECT COALESCE(MAX(version), 0) AS version FROM schema_version`,
    )
    .one().version;
  for (let version = applied; version < MIGRATIONS.length; version++) {
    storage.transactionSync(() => {
      for (const statement of MIGRATIONS[version]) sql.exec(statement);
      if (version === 0) {
        for (const [code, name] of CURRENCIES) {
          sql.exec(
            `INSERT INTO currencies (code, name) VALUES (?, ?)`,
            code,
            name,
          );
        }
      }
      sql.exec(`INSERT INTO schema_version (version) VALUES (?)`, version + 1);
    });
  }
}
