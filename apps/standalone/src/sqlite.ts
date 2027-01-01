import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type {
  D1DatabaseLike as CoreD1DatabaseLike,
  D1PreparedStatementLike as CoreD1PreparedStatementLike,
  D1ResultLike as CoreD1ResultLike,
} from '../../core/src/review-store-support';
import type { D1DatabaseLike as InferenceD1DatabaseLike } from '../../inference-worker/src/grants';

export type StandaloneApplication = 'core' | 'inference-worker';

export type StandaloneDatabase = CoreD1DatabaseLike &
  InferenceD1DatabaseLike & {
    close(): void;
  };

type BindValue = string | number | bigint | Uint8Array | null;

interface BoundStatement {
  readonly connection: DatabaseSync;
  readonly sql: string;
  readonly values: readonly BindValue[];
}

const bindValue = (value: unknown): BindValue => {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError('unsupported SQLite bind value');
};

const readChanges = (connection: DatabaseSync) => {
  const row = connection
    .prepare('SELECT total_changes() AS total_changes, changes() AS changes')
    .get() as { readonly total_changes: number; readonly changes: number };
  return {
    total: Number(row.total_changes),
    changes: Number(row.changes),
  };
};

const executeRun = (state: BoundStatement): CoreD1ResultLike => {
  const before = readChanges(state.connection).total;
  const results = state.connection.prepare(state.sql).all(...state.values);
  const after = readChanges(state.connection);
  return {
    meta: { changes: after.total === before ? 0 : after.changes },
    results,
  };
};

class StandalonePreparedStatement implements CoreD1PreparedStatementLike {
  constructor(readonly state: BoundStatement) {}

  bind(...values: unknown[]): CoreD1PreparedStatementLike {
    return new StandalonePreparedStatement({
      connection: this.state.connection,
      sql: this.state.sql,
      values: values.map(bindValue),
    });
  }

  async run(): Promise<CoreD1ResultLike> {
    return executeRun(this.state);
  }

  async first<T>(): Promise<T | null> {
    const row = this.state.connection.prepare(this.state.sql).get(...this.state.values);
    return (row as T | undefined) ?? null;
  }

  async all<T>(): Promise<{ readonly results: readonly T[] }> {
    const results = this.state.connection.prepare(this.state.sql).all(...this.state.values);
    return { results: results as T[] };
  }
}

const configureConnection = (connection: DatabaseSync) => {
  connection.exec('PRAGMA busy_timeout = 5000;');
  connection.exec('PRAGMA journal_mode = WAL;');
  connection.exec('PRAGMA synchronous = FULL;');
  connection.exec('PRAGMA foreign_keys = ON;');
};

const applyMigrations = (connection: DatabaseSync, application: StandaloneApplication) => {
  const directory = new URL(`../../${application}/migrations/`, import.meta.url);
  const directoryPath = fileURLToPath(directory);
  const files = readdirSync(directoryPath)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  connection.exec(`
    CREATE TABLE IF NOT EXISTS standalone_migrations (
      name TEXT PRIMARY KEY NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
  const applied = new Set(
    connection
      .prepare('SELECT name FROM standalone_migrations')
      .all()
      .map((row) => (row as { readonly name: string }).name),
  );
  for (const name of files) {
    if (applied.has(name)) continue;
    const migration = readFileSync(fileURLToPath(new URL(name, directory)), 'utf8');
    connection.exec('BEGIN IMMEDIATE');
    try {
      const recorded = connection
        .prepare('SELECT 1 AS recorded FROM standalone_migrations WHERE name = ?')
        .get(name);
      if (recorded === undefined) {
        connection.exec(migration);
        connection
          .prepare('INSERT INTO standalone_migrations (name, applied_at) VALUES (?, ?)')
          .run(name, new Date().toISOString());
      }
      connection.exec('COMMIT');
    } catch (error) {
      try {
        connection.exec('ROLLBACK');
      } catch {
        // The original migration error is authoritative.
      }
      throw error;
    }
  }
};

export const openStandaloneDatabase = (
  path: string,
  application: StandaloneApplication,
): StandaloneDatabase => {
  const connection = new DatabaseSync(path);
  try {
    configureConnection(connection);
    applyMigrations(connection, application);
  } catch (error) {
    try {
      connection.close();
    } catch {
      // Preserve the opening failure.
    }
    throw error;
  }

  let closed = false;
  const assertOpen = () => {
    if (closed) throw new Error('Standalone database is closed');
  };

  return {
    prepare(query: string): CoreD1PreparedStatementLike {
      assertOpen();
      return new StandalonePreparedStatement({ connection, sql: query, values: [] });
    },

    async batch(
      statements: readonly CoreD1PreparedStatementLike[],
    ): Promise<readonly CoreD1ResultLike[]> {
      assertOpen();
      const states: BoundStatement[] = [];
      for (const statement of statements) {
        if (
          !(statement instanceof StandalonePreparedStatement) ||
          statement.state.connection !== connection
        ) {
          throw new TypeError('Batch statements must belong to this standalone database');
        }
        states.push(statement.state);
      }
      if (states.length === 0) return [];
      connection.exec('BEGIN IMMEDIATE');
      try {
        const results: CoreD1ResultLike[] = [];
        for (const state of states) results.push(executeRun(state));
        connection.exec('COMMIT');
        return results;
      } catch (error) {
        try {
          connection.exec('ROLLBACK');
        } catch {
          // The statement failure is authoritative.
        }
        throw error;
      }
    },

    close() {
      if (closed) return;
      closed = true;
      connection.close();
    },
  };
};
