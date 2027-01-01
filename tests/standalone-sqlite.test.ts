import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { createD1ReviewStateStore } from '../apps/core/src/index';
import { authenticateGrant, admitRequest } from '../apps/inference-worker/src/ledger';
import { createGrantControl } from '../apps/inference-worker/src/grants';
import { relayInference } from '../apps/inference-worker/src/relay';
import { openStandaloneDatabase } from '../apps/standalone/src/sqlite';

const temporaryDirectories: string[] = [];

const databasePath = (name: string): string => {
  const directory = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-'));
  temporaryDirectories.push(directory);
  return join(directory, `${name}.sqlite`);
};

const migrationNames = (application: 'core' | 'inference-worker'): string[] =>
  readdirSync(new URL(`../apps/${application}/migrations/`, import.meta.url))
    .filter((name) => name.endsWith('.sql'))
    .sort();

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('Standalone SQLite adapter', () => {
  it('owns a persistent file with WAL, FULL sync, busy timeout, foreign keys and migrations', async () => {
    const path = databasePath('core-pragmas');
    const database = openStandaloneDatabase(path, 'core');
    try {
      expect(existsSync(path)).toBe(true);
      expect(
        await database.prepare('PRAGMA journal_mode').first<{ journal_mode: string }>(),
      ).toMatchObject({ journal_mode: 'wal' });
      expect(
        await database.prepare('PRAGMA synchronous').first<{ synchronous: number }>(),
      ).toMatchObject({ synchronous: 2 });
      expect(
        await database.prepare('PRAGMA foreign_keys').first<{ foreign_keys: number }>(),
      ).toMatchObject({ foreign_keys: 1 });
      const timeout = await database.prepare('PRAGMA busy_timeout').first<{ timeout: number }>();
      expect(timeout?.timeout).toBeGreaterThan(0);

      const applied = await database
        .prepare('SELECT name FROM standalone_migrations ORDER BY name')
        .all<{ readonly name: string }>();
      expect(applied.results.map((row) => row.name)).toEqual(migrationNames('core'));

      await database
        .prepare(
          `INSERT INTO deliveries (
            delivery_id, installation_id, repository_id, pull_request_number,
            base_sha, head_sha, trigger, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          'restart-delivery',
          7,
          11,
          42,
          '1'.repeat(40),
          '2'.repeat(40),
          'automatic',
          'scheduled',
          '2026-09-01T00:00:00.000Z',
          '2026-09-01T00:00:00.000Z',
        )
        .run();
    } finally {
      database.close();
    }

    const reopened = openStandaloneDatabase(path, 'core');
    try {
      expect(
        await reopened
          .prepare('SELECT status FROM deliveries WHERE delivery_id = ?')
          .bind('restart-delivery')
          .first<{ readonly status: string }>(),
      ).toEqual({ status: 'scheduled' });
      const applied = await reopened
        .prepare('SELECT name FROM standalone_migrations ORDER BY name')
        .all<{ readonly name: string }>();
      expect(applied.results.map((row) => row.name)).toEqual(migrationNames('core'));
    } finally {
      reopened.close();
    }
  });

  it('tracks separate core and inference-worker migration histories on disk', async () => {
    const corePath = databasePath('core-history');
    const inferencePath = databasePath('inference-history');
    const core = openStandaloneDatabase(corePath, 'core');
    const inference = openStandaloneDatabase(inferencePath, 'inference-worker');
    try {
      const coreApplied = await core
        .prepare('SELECT name FROM standalone_migrations ORDER BY name')
        .all<{ readonly name: string }>();
      const inferenceApplied = await inference
        .prepare('SELECT name FROM standalone_migrations ORDER BY name')
        .all<{ readonly name: string }>();

      expect(coreApplied.results.map((row) => row.name)).toEqual(migrationNames('core'));
      expect(inferenceApplied.results.map((row) => row.name)).toEqual(
        migrationNames('inference-worker'),
      );
      expect(
        await core
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .bind('grants')
          .first(),
      ).toBeNull();
      expect(
        await inference
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .bind('review_runs')
          .first(),
      ).toBeNull();
      expect(
        await inference
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .bind('grants')
          .first(),
      ).toEqual({ name: 'grants' });
    } finally {
      core.close();
      inference.close();
    }
  });

  it('rolls back a failed migration and its history record transactionally', () => {
    const path = databasePath('failed-migration');
    openStandaloneDatabase(path, 'inference-worker').close();

    const prepared = new DatabaseSync(path);
    try {
      prepared.exec(`
        ALTER TABLE catalog_routes DROP COLUMN profile;
        ALTER TABLE catalog_routes DROP COLUMN limit_json;
        ALTER TABLE catalog_sources DROP COLUMN route_profiles;
        DELETE FROM standalone_migrations WHERE name = '0005_route_profiles.sql';
      `);
    } finally {
      prepared.close();
    }

    expect(() => openStandaloneDatabase(path, 'inference-worker')).toThrow(/duplicate column/i);

    const inspected = new DatabaseSync(path);
    try {
      const routeColumns = inspected
        .prepare('PRAGMA table_info(catalog_routes)')
        .all()
        .map((column) => (column as { readonly name: string }).name);
      const sourceColumns = inspected
        .prepare('PRAGMA table_info(catalog_sources)')
        .all()
        .map((column) => (column as { readonly name: string }).name);
      const history = inspected
        .prepare('SELECT name FROM standalone_migrations ORDER BY name')
        .all()
        .map((row) => (row as { readonly name: string }).name);

      expect(routeColumns).not.toContain('profile');
      expect(routeColumns).not.toContain('limit_json');
      expect(sourceColumns).not.toContain('route_profiles');
      expect(sourceColumns).toContain('route_limits');
      expect(history).not.toContain('0005_route_profiles.sql');
      expect(history).toContain('0004_catalog_sources.sql');
    } finally {
      inspected.close();
    }
  });

  it('reports meta.changes and RETURNING rows for run, first, all and batch', async () => {
    const database = openStandaloneDatabase(databasePath('statements'), 'core');
    try {
      await database
        .prepare(
          'CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL UNIQUE)',
        )
        .run();

      const inserted = await database
        .prepare('INSERT INTO notes(value) VALUES (?)')
        .bind('a')
        .run();
      expect(inserted.meta.changes).toBe(1);

      const consecutive = database.prepare('INSERT INTO notes(value) VALUES (?)');
      await consecutive.bind('b').run();
      await consecutive.bind('c').run();

      await expect(
        database.prepare('INSERT INTO notes(value) VALUES (?) RETURNING id, value').bind('d').run(),
      ).resolves.toMatchObject({
        meta: { changes: 1 },
        results: [{ id: 4, value: 'd' }],
      });
      await expect(
        database
          .prepare('UPDATE notes SET value = ? WHERE id = ? RETURNING id, value')
          .bind('e', 4)
          .first(),
      ).resolves.toEqual({ id: 4, value: 'e' });
      await expect(
        database
          .prepare('UPDATE notes SET value = ? WHERE id = ? RETURNING id')
          .bind('missing', 999)
          .first(),
      ).resolves.toBeNull();
      await expect(
        database.prepare('UPDATE notes SET value = ? WHERE id = ?').bind('missing', 999).run(),
      ).resolves.toMatchObject({ meta: { changes: 0 } });
      await expect(
        database.prepare('UPDATE notes SET value = ? WHERE id = ?').bind('z', 1).run(),
      ).resolves.toMatchObject({ meta: { changes: 1 } });

      const batch = await database.batch([
        database.prepare('INSERT INTO notes(value) VALUES (?)').bind('f'),
        database.prepare('UPDATE notes SET value = ? WHERE value = ?').bind('g', 'f'),
        database.prepare('UPDATE notes SET value = ? WHERE value = ?').bind('g', 'absent'),
        database.prepare('DELETE FROM notes WHERE value = ? RETURNING id, value').bind('g'),
      ]);
      expect(batch.map((result) => result.meta.changes)).toEqual([1, 1, 0, 1]);
      expect(batch[3]?.results).toEqual([{ id: 5, value: 'g' }]);

      await expect(
        database
          .prepare('SELECT id, value FROM notes WHERE value = ?')
          .bind('b')
          .all<{ readonly id: number; readonly value: string }>(),
      ).resolves.toEqual({ results: [{ id: 2, value: 'b' }] });
      await expect(
        database.prepare('SELECT id, value FROM notes WHERE value = ?').bind('b').run(),
      ).resolves.toMatchObject({
        meta: { changes: 0 },
        results: [{ id: 2, value: 'b' }],
      });
    } finally {
      database.close();
    }
  });

  it('rolls back every statement in a failed batch and rejects foreign-key violations', async () => {
    const database = openStandaloneDatabase(databasePath('rollback'), 'core');
    try {
      await database.prepare('CREATE TABLE batch_notes (value TEXT PRIMARY KEY NOT NULL)').run();
      await database.prepare('INSERT INTO batch_notes(value) VALUES (?)').bind('existing').run();

      await expect(
        database.batch([
          database.prepare('INSERT INTO batch_notes(value) VALUES (?)').bind('rolled-back'),
          database.prepare('INSERT INTO batch_notes(value) VALUES (?)').bind('existing'),
        ]),
      ).rejects.toThrow(/UNIQUE/i);
      await expect(
        database
          .prepare('SELECT value FROM batch_notes WHERE value = ?')
          .bind('rolled-back')
          .first(),
      ).resolves.toBeNull();

      await database.prepare('CREATE TABLE parent_rows (id INTEGER PRIMARY KEY NOT NULL)').run();
      await database
        .prepare(
          'CREATE TABLE child_rows (id INTEGER PRIMARY KEY NOT NULL, parent_id INTEGER NOT NULL REFERENCES parent_rows(id))',
        )
        .run();
      await expect(
        database.prepare('INSERT INTO child_rows(id, parent_id) VALUES (?, ?)').bind(1, 99).run(),
      ).rejects.toThrow(/FOREIGN KEY/i);
    } finally {
      database.close();
    }
  });

  it('executes batches synchronously without an await interleaving another write', async () => {
    const database = openStandaloneDatabase(databasePath('batch-order'), 'core');
    try {
      await database.prepare('CREATE TABLE ordered_rows (value TEXT NOT NULL)').run();

      const batch = database.batch([
        database.prepare('INSERT INTO ordered_rows(value) VALUES (?)').bind('first'),
        database.prepare('INSERT INTO ordered_rows(value) VALUES (?)').bind('second'),
      ]);
      const outside = database
        .prepare('INSERT INTO ordered_rows(value) VALUES (?)')
        .bind('outside')
        .run();
      await Promise.all([batch, outside]);

      const rows = await database
        .prepare('SELECT value FROM ordered_rows ORDER BY rowid')
        .all<{ readonly value: string }>();
      expect(rows.results.map((row) => row.value)).toEqual(['first', 'second', 'outside']);
    } finally {
      database.close();
    }
  });

  it('supports the real review lifecycle across a restart', async () => {
    const path = databasePath('lifecycle');
    const first = openStandaloneDatabase(path, 'core');
    let runId: string;
    try {
      const store = createD1ReviewStateStore(first, 'provider/review');
      const claimed = await store.claimReview({
        deliveryId: 'standalone-lifecycle',
        job: {
          installationId: 7,
          repositoryId: 11,
          pullRequestNumber: 42,
          baseSha: '1'.repeat(40),
          headSha: '2'.repeat(40),
          trigger: 'automatic',
        },
        occurredAt: '2026-09-01T00:00:00.000Z',
      });
      expect(claimed.kind).toBe('claimed');
      if (claimed.kind !== 'claimed') throw new Error('review was not claimed');
      runId = claimed.runId;

      await expect(store.recordCheckRun({ runId, checkRunId: 321 })).resolves.toBe(true);
      const runner = await store.claimNextJob({
        jobId: 'runner-job-standalone',
        attempt: 1,
        occurredAt: '2026-09-01T00:00:00.500Z',
      });
      expect(runner).toMatchObject({
        kind: 'claimed',
        runId,
        jobId: 'runner-job-standalone',
        attempt: 1,
      });
      await expect(store.markClaimPrepared(runId, 'runner-job-standalone', 1)).resolves.toBe(true);
      await expect(
        store.completeRunPublication({
          runId,
          occurredAt: '2026-09-01T00:00:02.000Z',
          decision: 'approve',
        }),
      ).resolves.toBe(true);
      await expect(store.getRunOutcome(runId)).resolves.toMatchObject({
        status: 'completed',
        decision: 'approve',
        checkRunId: 321,
      });
    } finally {
      first.close();
    }

    const restarted = openStandaloneDatabase(path, 'core');
    try {
      const store = createD1ReviewStateStore(restarted, 'provider/review');
      await expect(store.getRunOutcome(runId)).resolves.toMatchObject({
        status: 'completed',
        decision: 'approve',
        checkRunId: 321,
      });
      await expect(store.getDeliveryOutcome('standalone-lifecycle')).resolves.toMatchObject({
        status: 'completed',
      });
    } finally {
      restarted.close();
    }
  });

  it('issues grants and relays model usage through the real inference behavior on disk', async () => {
    const path = databasePath('relay');
    const first = openStandaloneDatabase(path, 'inference-worker');
    try {
      await first
        .prepare(
          `INSERT INTO catalog_routes
            (route_id, upstream_model, provider_slug, credential_alias, profile)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind('review', 'native-review', 'review-provider', 'default', 'chat')
        .run();

      const control = createGrantControl(first);
      const issued = await control.issueV2({
        jobId: 'job-standalone-relay',
        snapshot: { routes: ['review'] },
        latestIssueDeadline: Date.now() + 60_000,
      });
      expect(issued.kind).toBe('issued');
      if (issued.kind !== 'issued') throw new Error('grant was not issued');

      const grant = await authenticateGrant(first, `Bearer ${issued.token}`);
      expect(grant).not.toBeNull();
      if (grant === null) throw new Error('grant did not authenticate');
      const route = grant.routes[0]!;
      await expect(admitRequest(first, 'request-standalone', grant, route)).resolves.toBe(true);

      const response = await Effect.runPromise(
        relayInference({
          database: first,
          requestId: 'request-standalone',
          gateway: { accountId: 'account', gatewayId: 'gateway', runToken: 'run-token' },
          grant,
          route,
          request: new Request('https://inference.internal/v1/chat/completions', {
            method: 'POST',
          }),
          waitUntil: () => undefined,
          fetch: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"model":"native-review","choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n',
                    ),
                  );
                  controller.enqueue(
                    new TextEncoder().encode(
                      'data: {"model":"native-review","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n',
                    ),
                  );
                  controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            ),
        }),
      );
      expect(await response.text()).toContain('Hello');

      const row = await first
        .prepare(
          'SELECT status, model, input_tokens, output_tokens FROM inference_requests WHERE request_id = ?',
        )
        .bind('request-standalone')
        .first<{
          readonly status: string;
          readonly model: string | null;
          readonly input_tokens: number | null;
          readonly output_tokens: number | null;
        }>();
      expect(row).toEqual({
        status: 'complete',
        model: 'native-review',
        input_tokens: 3,
        output_tokens: 2,
      });
    } finally {
      first.close();
    }

    const reopened = openStandaloneDatabase(path, 'inference-worker');
    try {
      await expect(
        reopened
          .prepare('SELECT status FROM inference_requests WHERE request_id = ?')
          .bind('request-standalone')
          .first(),
      ).resolves.toEqual({ status: 'complete' });
    } finally {
      reopened.close();
    }
  });
});
