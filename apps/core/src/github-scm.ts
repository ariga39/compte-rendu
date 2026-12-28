import { MetadataInvalidationEvent, type ReviewEvent } from '@compte-rendu/contracts';
import { handleGitHubWebhookEffect, type WebhookCoreSink } from '../../ingress/src/index';
import { createReviewAdmission } from './review-admission';
import { createGitHubStatus } from './github-status';
import { claimHeadStatus, resetPreviousReviewVerdicts } from './review-publication';
import { DateTime, Effect, Option, Schema } from 'effect';
import { currentIso, recordOperationalLog } from './core-observability';
import type { CoreWorkerDependencies, CoreWorkerEnv } from './core-worker';
import { refreshRepositoryMetadata } from './dashboard';
import { createGitHubAppTokenProvider } from './github-app-token';
import { createGitHubPublicationAdapter } from './github-review-adapter';
import type { CoreScmAdapter, ScmPorts } from './scm-platform';

const port = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error: unknown) => error });

const makeSubmitReviewEvent = (
  stateStore: ScmPorts['stateStore'],
  admission: ReturnType<typeof createReviewAdmission>,
) =>
  Effect.fn('CoreRuntime.submitReviewEvent')(function* (event: typeof ReviewEvent.Type) {
    if (event.event === 'pull_request' && event.repositoryVisibility === 'private') {
      const observedAt = yield* currentIso;
      yield* Effect.tryPromise({
        try: () =>
          stateStore.invalidateRepositoryMetadata({
            installationId: event.installationId,
            repositoryId: event.repositoryId,
            visibility: 'private',
            updatedAt: observedAt,
            nextRefreshAt: observedAt,
          }),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.succeed(false)));
    }

    const disposition = yield* admission
      .handleReviewEvent(event)
      .pipe(Effect.catch(() => Effect.succeed('failed' as const)));
    return disposition === 'failed' ? ('failed' as const) : ('accepted' as const);
  });

const makeInvalidateMetadata = (stateStore: ScmPorts['stateStore']) =>
  Effect.fn('CoreRuntime.invalidateMetadata')(function* (
    event: typeof MetadataInvalidationEvent.Type,
  ) {
    const decoded = yield* Schema.decodeUnknownEffect(MetadataInvalidationEvent)(event);
    const observedAt = yield* currentIso;
    yield* port(() =>
      stateStore.invalidateRepositoryMetadataBatch({
        installationId: decoded.installationId,
        repositoryIds: decoded.repositoryIds,
        visibility: decoded.visibility,
        updatedAt: observedAt,
        nextRefreshAt: observedAt,
      }),
    );
  });

export function createGitHubScm(
  env: CoreWorkerEnv,
  ports: ScmPorts,
  dependencies: CoreWorkerDependencies,
): CoreScmAdapter & { sink: WebhookCoreSink } {
  const tokenProvider = createGitHubAppTokenProvider({
    appId: env.GITHUB_APP_ID ?? '',
    privateKey: env.GITHUB_APP_PRIVATE_KEY ?? '',
    crypto: globalThis.crypto,
  });
  const github =
    dependencies.github ??
    createGitHubPublicationAdapter({
      token: tokenProvider.getInstallationToken,
      getReviewAuthorLogin: tokenProvider.getReviewAuthorLogin,
      dashboardOrigin: env.DASHBOARD_ORIGIN,
      checkName: env.GITHUB_CHECK_NAME,
    });
  const { stateStore, log } = ports;
  const refreshMetadata = Effect.fn('CoreRuntime.refreshMetadata')(function* () {
    const summary = yield* port(() => refreshRepositoryMetadata({ stateStore, github }));
    yield* recordOperationalLog(log, { phase: 'core', outcome: 'metadata_refresh', ...summary });
    return summary;
  });

  const status = createGitHubStatus(github, stateStore, ports.deferCheckSetup);
  const admission = createReviewAdmission({ ...ports, publication: github, status });
  const sink = {
    submitReviewEvent: makeSubmitReviewEvent(stateStore, admission),
    invalidateMetadata: makeInvalidateMetadata(stateStore),
  };
  const mint =
    dependencies.getReadInstallationToken ??
    ((input: { installationId: number; repositoryId: number }) =>
      tokenProvider.getReadInstallationToken(input.installationId, input.repositoryId));

  return {
    projectTaskIdentity(row, now) {
      const eligible =
        row.repositoryVisibility === 'public' &&
        row.repositoryFullName !== null &&
        row.identityExpiresAt !== null &&
        row.identityExpiresAt > now &&
        (row.repositoryVisibilitySnapshot === 'public' ||
          (row.repositoryVisibilitySnapshot === null && row.legacyPublicVerifiedAt !== null));
      return eligible
        ? {
            kind: 'public',
            repositoryFullName: row.repositoryFullName as string,
            pullRequestNumber: row.pullRequestNumber,
            pullRequestUrl: `https://github.com/${row.repositoryFullName}/pull/${row.pullRequestNumber}`,
            expiresAt: row.identityExpiresAt as string,
            baseRef: row.baseRef,
            headRef: row.headRef,
            baseSha: row.baseSha,
            headSha: row.headSha,
          }
        : { kind: 'anonymous' };
    },
    publication: github,
    status,
    refreshMetadata,
    sink,
    handleWebhook: (request, path, ingress) => {
      if (path !== '/' && path !== '/webhooks/github' && !path.startsWith('/api/'))
        return Effect.succeed(null);
      return handleGitHubWebhookEffect(request, {
        secret: ingress.WEBHOOK_SECRET,
        crypto: globalThis.crypto,
        allowedInstallationIds: ingress.ALLOWED_INSTALLATION_IDS,
        core: sink,
        ...(log === undefined ? {} : { log }),
      });
    },
    renewRunnerReadToken: mint,
    prepareRunnerClaim: Effect.fn('GitHub.prepareRunnerClaim')(function* ({ runId, job, replay }) {
      // A prepared replay resends the same handoff without repeating freshness or reset.
      if (!replay) {
        const head = yield* claimHeadStatus(github, job);
        if (head !== 'current') return { kind: head };
        const reset = yield* resetPreviousReviewVerdicts(github, stateStore, runId, job).pipe(
          Effect.catch((error) => Effect.succeed({ kind: 'resetFailed' as const, error })),
        );
        if (reset?.kind === 'resetFailed' || reset?.kind === 'stale') return reset;
      }
      if (!github.getRepositoryUrl)
        return yield* Effect.fail(new Error('Repository lookup unavailable'));
      const target = { repositoryId: job.repositoryId, installationId: job.installationId };
      const raw = yield* port(() => github.getRepositoryUrl!(target));
      const repositoryUrl = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(raw);
      const repositoryName = new URL(repositoryUrl).pathname
        .replace(/^\//, '')
        .replace(/\.git$/, '');
      if (!/^[^/]+\/[^/]+$/.test(repositoryName))
        return yield* Effect.fail(new Error('Repository identity is invalid'));
      const readGrant = yield* port(() => mint(target));
      const expiry = DateTime.make(readGrant.expiresAt);
      if (Option.isNone(expiry)) return { kind: 'invalidConfiguration' as const };
      return {
        kind: 'ready' as const,
        repository: {
          repositoryUrl,
          repositoryName,
          repositoryReadToken: readGrant.token,
          repositoryReadTokenExpiresAt: expiry.value.epochMilliseconds,
        },
      };
    }),
  };
}
