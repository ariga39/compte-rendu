import {
  MetadataInvalidationEvent,
  type ReviewEvent,
  type ReviewResetOperation,
} from '@compte-rendu/contracts';
import { handleGitHubWebhookEffect, type WebhookCoreSink, type GitHubWebhookEnv } from './webhook';
import { createReviewAdmission, type GitHubAdmissionDependencies } from './admission';
import { createGitHubStatus } from './status';
import { githubPublication } from './notifications';
import { DateTime, Effect, Option, Schema } from 'effect';
import {
  currentIso,
  recordOperationalLog,
  type CheckRunStore,
  type MetadataStore,
  type RenewRunnerReadToken,
  type ReviewCheckSetupDefer,
  type ReviewJob,
  type ScmPublicationAdapter,
  type CoreScmAdapter,
} from '@compte-rendu/scm';
import type { GitHubAdapter } from './adapter';
import { refreshRepositoryMetadata } from './metadata';
import { createGitHubAppTokenProvider } from './app-token';
import { createGitHubPublicationAdapter } from './review-adapter';

export interface GitHubEnv extends Partial<GitHubWebhookEnv> {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_CHECK_NAME?: string;
  DASHBOARD_ORIGIN?: string;
}

export interface GitHubDependencies {
  github?: GitHubAdapter;
  getReadInstallationToken?: RenewRunnerReadToken;
}

interface ScmPorts extends Omit<GitHubAdmissionDependencies, 'github' | 'publication' | 'status'> {
  stateStore: GitHubAdmissionDependencies['stateStore'] & CheckRunStore & MetadataStore;
  deferCheckSetup?: ReviewCheckSetupDefer;
  claimHeadStatus(
    adapter: ScmPublicationAdapter,
    job: ReviewJob,
  ): Effect.Effect<'current' | 'stale' | 'unavailable'>;
  resetPreviousReviewVerdicts(
    adapter: ScmPublicationAdapter,
    runId: string,
    job: ReviewJob,
  ): Effect.Effect<
    void | { kind: 'stale'; currentHeadSha: string },
    { operation?: ReviewResetOperation; status?: number }
  >;
}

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

export function createGitHubCoreScm(
  env: GitHubEnv,
  ports: ScmPorts,
  dependencies: GitHubDependencies,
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
  const publication = githubPublication(github);
  const admission = createReviewAdmission({ ...ports, github, publication, status });
  const sink = {
    submitReviewEvent: makeSubmitReviewEvent(stateStore, admission),
    invalidateMetadata: makeInvalidateMetadata(stateStore),
  };
  const mint =
    dependencies.getReadInstallationToken ??
    ((input: { installationId: number; repositoryId: number }) =>
      tokenProvider.getReadInstallationToken(input.installationId, input.repositoryId));

  return {
    publication,
    projectTaskIdentity(row, now) {
      if (
        row.repositoryVisibility !== 'public' ||
        row.repositoryFullName === null ||
        row.identityExpiresAt === null ||
        row.identityExpiresAt <= now ||
        !(
          row.repositoryVisibilitySnapshot === 'public' ||
          (row.repositoryVisibilitySnapshot === null && row.legacyPublicVerifiedAt !== null)
        )
      )
        return { kind: 'anonymous' };
      return {
        kind: 'public',
        expiresAt: row.identityExpiresAt,
        pullRequestUrl: `https://github.com/${row.repositoryFullName}/pull/${row.pullRequestNumber}`,
        repositoryFullName: row.repositoryFullName,
        pullRequestNumber: row.pullRequestNumber,
        baseRef: row.baseRef,
        headRef: row.headRef,
        baseSha: row.baseSha,
        headSha: row.headSha,
      };
    },
    status,
    refreshMetadata,
    sink,
    handleWebhook: (request) =>
      handleGitHubWebhookEffect(request, {
        secret: env.WEBHOOK_SECRET ?? '',
        crypto: globalThis.crypto,
        allowedInstallationIds: env.ALLOWED_INSTALLATION_IDS,
        core: sink,
        ...(log === undefined ? {} : { log }),
      }),
    renewRunnerReadToken: mint,
    prepareRunnerClaim: Effect.fn('GitHub.prepareRunnerClaim')(function* ({ runId, job, replay }) {
      // A prepared replay resends the same handoff without repeating freshness or reset.
      if (!replay) {
        const head = yield* ports.claimHeadStatus(publication, job);
        if (head !== 'current') return { kind: head };
        const reset = yield* ports
          .resetPreviousReviewVerdicts(publication, runId, job)
          .pipe(Effect.catch((error) => Effect.succeed({ kind: 'resetFailed' as const, error })));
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
