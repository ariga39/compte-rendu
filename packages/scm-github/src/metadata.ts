import { DateTime, Schema } from 'effect';
import type { MetadataStore, RepositoryMetadataRow, RefreshSummary } from '@compte-rendu/scm';
import { GitHubRequestError } from './http';
import type { GitHubAdapter } from './adapter';

const IDENTITY_LIFETIME_MS = 5 * 60 * 1000;
const REFRESH_INTERVAL_MS = 2 * 60 * 1000;
const CLAIM_WINDOW_MS = 30 * 1000;
const DEFAULT_BATCH = 8;
const DEFAULT_CONCURRENCY = 3;
const THROTTLE_COOLDOWN_MS = 60 * 1000;
const REFRESH_TIMEOUT_MS = 2000;
const REFRESH_DISPATCH_BUDGET_MS = 10000;
const DAY_MS = 24 * 60 * 60 * 1000;

const nowIso = () => new Date().toISOString();
const isoFromMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));
const withAbortTimeout = async <A>(
  run: (signal: AbortSignal) => Promise<A>,
  timeoutMs: number,
): Promise<A> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Repository metadata request timed out'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const RepositoryMetadata = Schema.Struct({
  full_name: Schema.String,
  visibility: Schema.Literals(['public', 'private']),
});

export interface RepositoryRefreshDependencies {
  readonly stateStore: MetadataStore;
  readonly github: GitHubAdapter;
  readonly batch?: number;
  readonly concurrency?: number;
  readonly now?: string;
  readonly timeoutMs?: number;
}

export const refreshRepositoryMetadata = async (
  dependencies: RepositoryRefreshDependencies,
): Promise<RefreshSummary> => {
  const started = Date.now();
  const store = dependencies.stateStore;
  let dueAtStart: number | null = null;
  let oldestDueAgeMs: number | null = null;
  let dispatched = 0;
  let failed = 0;
  let budgetExhausted = false;
  const elapsed = async () => Math.max(0, Date.now() - started);
  const withinBudget = async () => {
    if ((await elapsed()) < REFRESH_DISPATCH_BUDGET_MS) return true;
    budgetExhausted = true;
    return false;
  };
  const finish = async (skipped: RefreshSummary['skipped']): Promise<RefreshSummary> => ({
    dispatched,
    failed,
    skipped,
    dueAtStart,
    oldestDueAgeMs,
    durationMs: await elapsed(),
    budgetExhausted,
  });
  const now = dependencies.now ?? nowIso();
  const backlog = await store.getRepositoryRefreshBacklog({ now });
  dueAtStart = backlog.due;
  oldestDueAgeMs =
    backlog.oldestDueAt == null
      ? null
      : Math.max(0, Date.parse(now) - Date.parse(backlog.oldestDueAt));
  const cooldown = await store.getRefreshCooldown();
  if (cooldown !== undefined && cooldown > now) return finish('cooldown');
  const timeoutMs = dependencies.timeoutMs ?? REFRESH_TIMEOUT_MS;
  const batch = dependencies.batch ?? DEFAULT_BATCH;
  const concurrency = Math.max(1, dependencies.concurrency ?? DEFAULT_CONCURRENCY);
  const due = await store.listDueRepositoryMetadata({ now, limit: batch });
  const staleBefore = isoFromMs(Date.parse(now) - CLAIM_WINDOW_MS);
  const nextRefreshAt = isoFromMs(Date.parse(now) + REFRESH_INTERVAL_MS);
  let throttled = false;
  const processRow = async (row: RepositoryMetadataRow): Promise<void> => {
    if (throttled) return;
    const claimed = await store.claimRepositoryRefresh({
      installationId: row.installationId,
      repositoryId: row.repositoryId,
      expectedRevision: row.revision,
      claimedAt: now,
      staleBefore,
    });
    if (!claimed || !(await withinBudget())) return;
    if (dependencies.github.getRepositoryMetadata === undefined) return;
    try {
      const metadata = await Schema.decodeUnknownPromise(RepositoryMetadata)(
        await withAbortTimeout(
          (signal) =>
            dependencies.github.getRepositoryMetadata!({
              repositoryId: row.repositoryId,
              installationId: row.installationId,
              signal,
            }),
          timeoutMs,
        ),
      );
      const identityExpiresAt =
        metadata.visibility === 'public' ? isoFromMs(Date.parse(now) + IDENTITY_LIFETIME_MS) : null;
      await store.recordRepositoryRefresh({
        installationId: row.installationId,
        repositoryId: row.repositoryId,
        expectedRevision: row.revision,
        claimedAt: now,
        fullName: metadata.full_name,
        visibility: metadata.visibility,
        verifiedAt: now,
        identityExpiresAt,
        nextRefreshAt,
        updatedAt: now,
      });
      dispatched += 1;
    } catch (error) {
      if (error instanceof GitHubRequestError && (error.status === 429 || error.status === 403)) {
        throttled = true;
        failed += 1;
        await store.setRefreshCooldown({
          nextAllowedAt: isoFromMs(Date.parse(now) + (error.retryAfterMs ?? THROTTLE_COOLDOWN_MS)),
        });
        return;
      }
      if (error instanceof GitHubRequestError && error.status === 404) {
        const retryAt = isoFromMs(Date.parse(now) + DAY_MS);
        const revoked = await store.invalidateRepositoryMetadata({
          installationId: row.installationId,
          repositoryId: row.repositoryId,
          visibility: 'unknown',
          expectedRevision: row.revision,
          updatedAt: now,
          nextRefreshAt: retryAt,
        });
        if (revoked !== true) {
          await store.deferRepositoryRefresh({
            installationId: row.installationId,
            repositoryId: row.repositoryId,
            expectedRevision: row.revision,
            claimedAt: now,
            nextRefreshAt: retryAt,
            updatedAt: now,
          });
        }
        return;
      }
      failed += 1;
      await store.deferRepositoryRefresh({
        installationId: row.installationId,
        repositoryId: row.repositoryId,
        expectedRevision: row.revision,
        claimedAt: now,
        nextRefreshAt,
        updatedAt: now,
      });
    }
  };
  for (let index = 0; index < due.length; index += concurrency) {
    if (!(await withinBudget())) break;
    await Promise.all(due.slice(index, index + concurrency).map(processRow));
  }
  return finish('');
};
