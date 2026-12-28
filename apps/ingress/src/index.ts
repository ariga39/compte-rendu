import { Effect, Option, Schema } from 'effect';
import {
  createCloudflareOperationalLog,
  readBoundedRequestBytes,
  RETRY_REVIEW_ACTION,
  MetadataInvalidationEvent,
  ReviewEvent,
  GitHubSha,
  MAX_WEBHOOK_BYTES,
  type OperationalLog,
  type OperationalLogEvent,
  type ReviewEvent as NormalizedReviewEvent,
  sanitizeOperationalLogIdentifier,
  sanitizeOperationalLogEvent,
} from '@compte-rendu/contracts';

export { MAX_WEBHOOK_BYTES };

const supportedEvents = [
  'pull_request',
  'issue_comment',
  'check_run',
  'check_suite',
  'repository',
  'installation',
  'installation_repositories',
] as const;
const supportedPullRequestActions = [
  'opened',
  'reopened',
  'synchronize',
  'ready_for_review',
] as const;
const PullRequestAction = Schema.Literals(supportedPullRequestActions);
const RerequestedAction = Schema.Literal('rerequested');
const WebhookAction = Schema.Struct({ action: Schema.String });
const PositiveId = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));
const PositiveIds = Schema.Array(PositiveId).pipe(Schema.check(Schema.isMinLength(1)));
const PositiveIdsConfig = Schema.fromJsonString(PositiveIds);
const PullRequestWebhook = Schema.Struct({
  action: PullRequestAction,
  number: Schema.Int,
  installation: Schema.Struct({ id: Schema.Int }),
  repository: Schema.Struct({
    id: Schema.Int,
    visibility: Schema.Literals(['private', 'public']),
  }),
  pull_request: Schema.Struct({
    draft: Schema.Boolean,
    user: Schema.Struct({ type: Schema.String }),
    base: Schema.Struct({
      sha: GitHubSha,
      ref: Schema.optional(Schema.NonEmptyString),
      repo: Schema.Struct({ id: Schema.Int }),
    }),
    head: Schema.Struct({
      sha: GitHubSha,
      ref: Schema.optional(Schema.NonEmptyString),
      repo: Schema.Struct({ id: Schema.Int }),
    }),
  }),
});

const IssueCommentWebhook = Schema.Struct({
  action: Schema.Literal('created'),
  installation: Schema.Struct({ id: Schema.Int }),
  repository: Schema.Struct({ id: Schema.Int }),
  issue: Schema.Struct({
    number: Schema.Int,
    pull_request: Schema.optional(Schema.Struct({})),
  }),
  comment: Schema.Struct({
    id: Schema.Int,
    body: Schema.String,
    user: Schema.Struct({ login: Schema.NonEmptyString }),
  }),
});

const ReviewRetryAction = Schema.Struct({
  action: Schema.Literal('requested_action'),
  requested_action: Schema.Struct({ identifier: Schema.Literal(RETRY_REVIEW_ACTION) }),
});
const CheckRunRerequestWebhook = Schema.Struct({
  action: Schema.Literals(['rerequested', 'requested_action']),
  installation: Schema.Struct({ id: Schema.Int }),
  repository: Schema.Struct({ id: Schema.Int }),
  check_run: Schema.Struct({
    id: Schema.Int,
    external_id: Schema.NullOr(Schema.NonEmptyString),
  }),
  sender: Schema.Struct({ login: Schema.NonEmptyString }),
});

const CheckSuiteRerequestWebhook = Schema.Struct({
  action: RerequestedAction,
  installation: Schema.Struct({ id: Schema.Int }),
  repository: Schema.Struct({ id: Schema.Int }),
  check_suite: Schema.Struct({ id: Schema.Int }),
  sender: Schema.Struct({ login: Schema.NonEmptyString }),
});

const PullRequestObservationWebhook = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({ id: Schema.Int }),
  repository: Schema.Struct({
    id: Schema.Int,
    visibility: Schema.Literals(['private', 'public']),
  }),
});

const RepositoryVisibilityWebhook = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({ id: Schema.Int }),
  repository: Schema.Struct({ id: Schema.Int }),
});

const InstallationRepositoriesWebhook = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({ id: Schema.Int }),
  repositories_removed: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.Int }))),
});

const InstallationWebhook = Schema.Struct({
  action: Schema.String,
  installation: Schema.Struct({ id: Schema.Int }),
});

const Signature = Schema.String.check(Schema.isPattern(new RegExp('^sha256=[0-9a-f]{64}$', 'i')));

export interface WebhookCoreSink {
  readonly submitReviewEvent: (
    event: NormalizedReviewEvent,
  ) => Effect.Effect<'accepted' | 'failed', unknown>;
  readonly invalidateMetadata: (
    event: typeof MetadataInvalidationEvent.Type,
  ) => Effect.Effect<void, unknown>;
}

export interface WebhookIngressDependencies {
  readonly secret: string;
  readonly crypto: Pick<Crypto, 'subtle'>;
  readonly allowedInstallationIds: unknown;
  readonly core: WebhookCoreSink;
  readonly log?: OperationalLog;
}

export interface WebhookIngressEnv {
  readonly WEBHOOK_SECRET: string;
  readonly ALLOWED_INSTALLATION_IDS?: string;
  readonly GITEA_ALLOWED_REPOSITORY_IDS?: string;
}

const InvalidWebhookReason = Schema.Literals(['invalid_signature', 'invalid_webhook']);

class InvalidWebhook extends Schema.TaggedError<InvalidWebhook>()('InvalidWebhook', {
  message: Schema.String,
  reason: InvalidWebhookReason,
}) {}

class CoreUnavailable extends Schema.TaggedError<CoreUnavailable>()('CoreUnavailable', {
  message: Schema.String,
  deliveryId: Schema.NonEmptyString,
  event: Schema.Literals(['pull_request', 'issue_comment', 'check_run', 'check_suite', 'metadata']),
}) {}

class InvalidAdmissionConfiguration extends Schema.TaggedError<InvalidAdmissionConfiguration>()(
  'InvalidAdmissionConfiguration',
  { message: Schema.String },
) {}

const invalidWebhook = (
  message: string,
  reason: typeof InvalidWebhookReason.Type = 'invalid_webhook',
) => new InvalidWebhook({ message, reason });

const invalidAdmissionConfiguration = (message: string) =>
  new InvalidAdmissionConfiguration({ message });

const recordOperationalLog = (log: OperationalLog, event: OperationalLogEvent) =>
  Effect.tryPromise({
    try: async () => {
      await log.record(sanitizeOperationalLogEvent(event));
    },
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

const readJson = (body: string) =>
  Effect.tryPromise({
    try: async () => JSON.parse(body),
    catch: () => invalidWebhook('Webhook body is not valid JSON'),
  });

const signatureBytes = (hex: string) => {
  const bytes = new Uint8Array(hex.length / 2);

  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }

  return bytes;
};

const verifySignature = (
  body: Uint8Array<ArrayBuffer>,
  signature: string,
  dependencies: Pick<WebhookIngressDependencies, 'secret' | 'crypto'>,
) =>
  Effect.gen(function* () {
    const validSignature = yield* Effect.tryPromise({
      try: async () => {
        const key = await dependencies.crypto.subtle.importKey(
          'raw',
          new TextEncoder().encode(dependencies.secret),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['verify'],
        );

        return dependencies.crypto.subtle.verify('HMAC', key, signatureBytes(signature), body);
      },
      catch: () => invalidWebhook('Webhook signature could not be verified', 'invalid_signature'),
    });

    if (!validSignature) {
      return yield* invalidWebhook('Webhook signature is invalid', 'invalid_signature');
    }
  });

const normalizePullRequest = (
  deliveryId: string,
  payload: Schema.Schema.Type<typeof PullRequestWebhook>,
): NormalizedReviewEvent => ({
  deliveryId,
  event: 'pull_request',
  action: payload.action,
  repositoryId: payload.repository.id,
  pullRequestNumber: payload.number,
  installationId: payload.installation.id,
  repositoryVisibility: payload.repository.visibility,
  baseRepositoryId: payload.pull_request.base.repo.id,
  headRepositoryId: payload.pull_request.head.repo.id,
  draft: payload.pull_request.draft,
  baseSha: payload.pull_request.base.sha,
  headSha: payload.pull_request.head.sha,
  ...(payload.pull_request.base.ref === undefined
    ? {}
    : { baseRef: payload.pull_request.base.ref }),
  ...(payload.pull_request.head.ref === undefined
    ? {}
    : { headRef: payload.pull_request.head.ref }),
});

const normalizeIssueComment = (
  deliveryId: string,
  payload: Schema.Schema.Type<typeof IssueCommentWebhook>,
): NormalizedReviewEvent => ({
  deliveryId,
  event: 'issue_comment',
  action: 'created',
  repositoryId: payload.repository.id,
  pullRequestNumber: payload.issue.number,
  installationId: payload.installation.id,
  commentId: payload.comment.id,
  commenterLogin: payload.comment.user.login,
  command: '/ai-review',
});

const normalizeCheckRunRerequest = (
  deliveryId: string,
  payload: Schema.Schema.Type<typeof CheckRunRerequestWebhook>,
): NormalizedReviewEvent => ({
  deliveryId,
  event: 'check_run',
  action: 'rerequested',
  repositoryId: payload.repository.id,
  installationId: payload.installation.id,
  checkRunId: payload.check_run.id,
  externalRunId: payload.check_run.external_id,
  senderLogin: payload.sender.login,
});

const normalizeCheckSuiteRerequest = (
  deliveryId: string,
  payload: Schema.Schema.Type<typeof CheckSuiteRerequestWebhook>,
): NormalizedReviewEvent => ({
  deliveryId,
  event: 'check_suite',
  action: 'rerequested',
  repositoryId: payload.repository.id,
  installationId: payload.installation.id,
  checkSuiteId: payload.check_suite.id,
  senderLogin: payload.sender.login,
});

const checkInstallation = (
  deliveryId: string,
  event: NormalizedReviewEvent['event'] | 'metadata',
  installationId: number,
  dependencies: WebhookIngressDependencies,
) =>
  Effect.gen(function* () {
    const allowedInstallationIds = yield* Schema.decodeUnknownEffect(PositiveIdsConfig)(
      dependencies.allowedInstallationIds,
    ).pipe(
      Effect.mapError(() =>
        invalidAdmissionConfiguration('Installation allowlist is missing or malformed'),
      ),
    );
    if (allowedInstallationIds.includes(installationId)) return true;

    yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
      phase: 'ingress',
      outcome: 'ignored',
      deliveryId: sanitizeOperationalLogIdentifier(deliveryId),
      event,
      reason: 'unapproved_installation',
    });
    return false;
  });

const readWebhookBody = Effect.fn('readWebhookBody')(function* (request: Request) {
  const body = yield* Effect.tryPromise({
    try: () => readBoundedRequestBytes(request, MAX_WEBHOOK_BYTES),
    catch: () => invalidWebhook('Webhook body could not be read'),
  });
  if (body === undefined) return yield* invalidWebhook('Webhook body exceeds the accepted limit');

  return body;
});

const GiteaWebhook = Schema.fromJsonString(
  Schema.Struct({
    action: Schema.Literals(['opened', 'reopened', 'synchronized', 'ready_for_review', 'edited']),
    repository: Schema.Struct({ id: PositiveId }),
    pull_request: Schema.Struct({
      number: PositiveId,
      state: Schema.Literal('open'),
      draft: Schema.Literal(false),
      merged: Schema.optional(Schema.Literal(false)),
      base: Schema.Struct({ repo_id: PositiveId }),
      head: Schema.Struct({ repo_id: PositiveId }),
    }),
  }),
);

export const handleGiteaWebhookEffect = (
  request: Request,
  env: WebhookIngressEnv,
  submit: (intent: {
    deliveryId: string;
    repositoryId: number;
    pullRequestNumber: number;
  }) => Effect.Effect<'accepted' | 'ignored' | 'failed'>,
) =>
  Effect.gen(function* () {
    const body = yield* readWebhookBody(request);
    const signature = request.headers.get('x-gitea-signature');
    const deliveryId = request.headers.get('x-gitea-delivery');
    if (!signature || !/^[a-f0-9]{64}$/i.test(signature) || !deliveryId || !env.WEBHOOK_SECRET)
      return new Response(null, { status: 400 });
    yield* verifySignature(body, signature, {
      secret: env.WEBHOOK_SECRET,
      crypto: globalThis.crypto,
    });
    if (request.headers.get('x-gitea-event') !== 'pull_request')
      return new Response(null, { status: 204 });
    const payload = Schema.decodeUnknownOption(GiteaWebhook)(new TextDecoder().decode(body));
    if (Option.isNone(payload)) return new Response(null, { status: 204 });
    const allowed = Schema.decodeUnknownOption(PositiveIdsConfig)(env.GITEA_ALLOWED_REPOSITORY_IDS);
    if (Option.isNone(allowed)) return new Response(null, { status: 503 });
    const { repository, pull_request: pull } = payload.value;
    if (
      !allowed.value.includes(repository.id) ||
      pull.base.repo_id !== repository.id ||
      pull.head.repo_id !== repository.id
    )
      return new Response(null, { status: 204 });
    const result = yield* submit({
      deliveryId,
      repositoryId: repository.id,
      pullRequestNumber: pull.number,
    });
    return new Response(null, {
      status: result === 'failed' ? 503 : result === 'ignored' ? 204 : 202,
    });
  }).pipe(
    Effect.catchTag('InvalidWebhook', () => Effect.succeed(new Response(null, { status: 400 }))),
    Effect.catchDefect(() => Effect.succeed(new Response(null, { status: 503 }))),
  );

const processWebhook = (request: Request, dependencies: WebhookIngressDependencies) =>
  Effect.gen(function* () {
    const body = yield* readWebhookBody(request);
    const signature = yield* Schema.decodeUnknownEffect(Signature)(
      request.headers.get('x-hub-signature-256'),
    ).pipe(
      Effect.mapError(() =>
        invalidWebhook('Webhook signature is missing or malformed', 'invalid_signature'),
      ),
    );
    yield* verifySignature(body, signature.slice('sha256='.length), dependencies);

    const decodedJson = yield* readJson(new TextDecoder().decode(body));
    const action = yield* Schema.decodeUnknownEffect(WebhookAction)(decodedJson).pipe(
      Effect.mapError(() => invalidWebhook('Webhook action is missing')),
    );
    if (request.headers.get('x-github-event') === 'pull_request') {
      const observation = yield* Schema.decodeUnknownEffect(PullRequestObservationWebhook)(
        decodedJson,
      ).pipe(Effect.mapError(() => invalidWebhook('Pull request webhook is malformed')));
      const optionalDeliveryId = Schema.decodeUnknownOption(Schema.NonEmptyString)(
        request.headers.get('x-github-delivery'),
      );
      const deliveryIdForObservation = Option.getOrUndefined(optionalDeliveryId);
      const observePrivate = (deliveryId: string) =>
        Effect.gen(function* () {
          if (observation.repository.visibility !== 'private') return;
          yield* forwardMetadataInvalidation(
            {
              deliveryId,
              reason: 'repository_private',
              installationId: observation.installation.id,
              repositoryIds: [observation.repository.id],
              visibility: 'private',
            },
            dependencies,
          );
        });

      if (
        deliveryIdForObservation !== undefined &&
        !(yield* checkInstallation(
          deliveryIdForObservation,
          'pull_request',
          observation.installation.id,
          dependencies,
        ))
      ) {
        return 'ignored' as const;
      }
      if (deliveryIdForObservation !== undefined) {
        yield* observePrivate(deliveryIdForObservation);
      }

      if (
        !supportedPullRequestActions.includes(
          action.action as (typeof supportedPullRequestActions)[number],
        )
      ) {
        yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
          phase: 'ingress',
          outcome: 'ignored',
          deliveryId:
            deliveryIdForObservation === undefined
              ? undefined
              : sanitizeOperationalLogIdentifier(deliveryIdForObservation),
          event: 'pull_request',
          reason: 'unsupported_action',
        });
        return 'ignored' as const;
      }

      const deliveryId = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(
        request.headers.get('x-github-delivery'),
      ).pipe(Effect.mapError(() => invalidWebhook('Webhook delivery id is missing')));
      const payload = yield* Schema.decodeUnknownEffect(PullRequestWebhook)(decodedJson).pipe(
        Effect.mapError(() => invalidWebhook('Pull request webhook is malformed')),
      );
      if (
        payload.pull_request.user.type === 'Bot' &&
        payload.pull_request.head.repo.id !== payload.pull_request.base.repo.id
      ) {
        yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
          phase: 'ingress',
          outcome: 'ignored',
          deliveryId: sanitizeOperationalLogIdentifier(deliveryId),
          event: 'pull_request',
          reason: 'bot_pull_request',
        });
        return 'ignored' as const;
      }
      return yield* forwardEvent(normalizePullRequest(deliveryId, payload), dependencies);
    }

    if (request.headers.get('x-github-event') === 'issue_comment') {
      if (action.action !== 'created') {
        yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
          phase: 'ingress',
          outcome: 'ignored',
          deliveryId: sanitizeOperationalLogIdentifier(
            request.headers.get('x-github-delivery') ?? '',
          ),
          event: 'issue_comment',
          reason: 'unsupported_action',
        });
        return 'ignored' as const;
      }

      const deliveryId = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(
        request.headers.get('x-github-delivery'),
      ).pipe(Effect.mapError(() => invalidWebhook('Webhook delivery id is missing')));
      const payload = yield* Schema.decodeUnknownEffect(IssueCommentWebhook)(decodedJson).pipe(
        Effect.mapError(() => invalidWebhook('Issue comment webhook is malformed')),
      );
      if (
        !(yield* checkInstallation(
          deliveryId,
          'issue_comment',
          payload.installation.id,
          dependencies,
        ))
      ) {
        return 'ignored' as const;
      }
      if (payload.issue.pull_request === undefined) {
        yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
          phase: 'ingress',
          outcome: 'ignored',
          deliveryId: sanitizeOperationalLogIdentifier(deliveryId),
          event: 'issue_comment',
          reason: 'non_pull_request_issue',
        });
        return 'ignored' as const;
      }
      if (payload.comment.body !== '/ai-review') {
        yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
          phase: 'ingress',
          outcome: 'ignored',
          deliveryId: sanitizeOperationalLogIdentifier(deliveryId),
          event: 'issue_comment',
          reason: 'unsupported_action',
        });
        return 'ignored' as const;
      }

      return yield* forwardEvent(normalizeIssueComment(deliveryId, payload), dependencies);
    }

    const githubEvent = request.headers.get('x-github-event');
    if (githubEvent === 'check_run' || githubEvent === 'check_suite') {
      const retryButton = githubEvent === 'check_run' && Schema.is(ReviewRetryAction)(decodedJson);
      if (action.action !== 'rerequested' && !retryButton) {
        yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
          phase: 'ingress',
          outcome: 'ignored',
          deliveryId: sanitizeOperationalLogIdentifier(
            request.headers.get('x-github-delivery') ?? '',
          ),
          event: githubEvent,
          reason: 'unsupported_action',
        });
        return 'ignored' as const;
      }

      const deliveryId = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(
        request.headers.get('x-github-delivery'),
      ).pipe(Effect.mapError(() => invalidWebhook('Webhook delivery id is missing')));

      const normalized =
        githubEvent === 'check_run'
          ? normalizeCheckRunRerequest(
              deliveryId,
              yield* Schema.decodeUnknownEffect(CheckRunRerequestWebhook)(decodedJson).pipe(
                Effect.mapError(() => invalidWebhook('Check run webhook is malformed')),
              ),
            )
          : normalizeCheckSuiteRerequest(
              deliveryId,
              yield* Schema.decodeUnknownEffect(CheckSuiteRerequestWebhook)(decodedJson).pipe(
                Effect.mapError(() => invalidWebhook('Check suite webhook is malformed')),
              ),
            );

      if (
        !(yield* checkInstallation(
          deliveryId,
          githubEvent,
          normalized.installationId,
          dependencies,
        ))
      ) {
        return 'ignored' as const;
      }
      return yield* forwardEvent(normalized, dependencies);
    }

    const deliveryIdForMetadata = () =>
      Schema.decodeUnknownEffect(Schema.NonEmptyString)(
        request.headers.get('x-github-delivery'),
      ).pipe(Effect.mapError(() => invalidWebhook('Webhook delivery id is missing')));

    const ignoreMetadataAction = (deliveryId: string) =>
      recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
        phase: 'ingress',
        outcome: 'ignored',
        deliveryId: sanitizeOperationalLogIdentifier(deliveryId),
        event: 'metadata',
        reason: 'unsupported_action',
      });

    if (githubEvent === 'repository') {
      const deliveryId = yield* deliveryIdForMetadata();
      const payload = yield* Schema.decodeUnknownEffect(RepositoryVisibilityWebhook)(
        decodedJson,
      ).pipe(Effect.mapError(() => invalidWebhook('Repository webhook is malformed')));
      if (
        !(yield* checkInstallation(deliveryId, 'metadata', payload.installation.id, dependencies))
      ) {
        return 'ignored' as const;
      }
      if (!['privatized', 'deleted', 'transferred'].includes(payload.action)) {
        yield* ignoreMetadataAction(deliveryId);
        return 'ignored' as const;
      }
      const isPrivate = payload.action === 'privatized';
      return yield* forwardMetadataInvalidation(
        {
          deliveryId,
          reason: isPrivate ? 'repository_private' : 'repository_removed',
          installationId: payload.installation.id,
          repositoryIds: [payload.repository.id],
          visibility: isPrivate ? 'private' : 'unknown',
        },
        dependencies,
      );
    }

    if (githubEvent === 'installation_repositories') {
      const deliveryId = yield* deliveryIdForMetadata();
      const payload = yield* Schema.decodeUnknownEffect(InstallationRepositoriesWebhook)(
        decodedJson,
      ).pipe(
        Effect.mapError(() => invalidWebhook('Installation repositories webhook is malformed')),
      );
      if (
        !(yield* checkInstallation(deliveryId, 'metadata', payload.installation.id, dependencies))
      ) {
        return 'ignored' as const;
      }
      if (payload.action !== 'removed') {
        yield* ignoreMetadataAction(deliveryId);
        return 'ignored' as const;
      }
      return yield* forwardMetadataInvalidation(
        {
          deliveryId,
          reason: 'repository_removed',
          installationId: payload.installation.id,
          repositoryIds: (payload.repositories_removed ?? []).map((repository) => repository.id),
          visibility: 'unknown',
        },
        dependencies,
      );
    }

    if (githubEvent === 'installation') {
      const deliveryId = yield* deliveryIdForMetadata();
      const payload = yield* Schema.decodeUnknownEffect(InstallationWebhook)(decodedJson).pipe(
        Effect.mapError(() => invalidWebhook('Installation webhook is malformed')),
      );
      if (
        !(yield* checkInstallation(deliveryId, 'metadata', payload.installation.id, dependencies))
      ) {
        return 'ignored' as const;
      }
      if (!['deleted', 'suspend'].includes(payload.action)) {
        yield* ignoreMetadataAction(deliveryId);
        return 'ignored' as const;
      }
      return yield* forwardMetadataInvalidation(
        {
          deliveryId,
          reason: 'installation_removed',
          installationId: payload.installation.id,
          repositoryIds: [],
          visibility: 'unknown',
        },
        dependencies,
      );
    }

    return 'ignored' as const;
  });

type MetadataInvalidationInput = Omit<typeof MetadataInvalidationEvent.Type, 'event'>;

const forwardMetadataInvalidation = (
  event: MetadataInvalidationInput,
  dependencies: WebhookIngressDependencies,
) =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeUnknownEffect(MetadataInvalidationEvent)({
      ...event,
      event: 'metadata',
    }).pipe(Effect.mapError(() => invalidWebhook('Metadata invalidation is invalid')));
    yield* dependencies.core.invalidateMetadata(decoded).pipe(
      Effect.mapError(
        () =>
          new CoreUnavailable({
            message: 'Core service failed',
            deliveryId: event.deliveryId,
            event: 'metadata',
          }),
      ),
    );

    yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
      phase: 'ingress',
      outcome: 'accepted',
      deliveryId: sanitizeOperationalLogIdentifier(event.deliveryId) ?? 'redacted',
      event: 'metadata',
    });

    return 'accepted' as const;
  });

const forwardEvent = (event: NormalizedReviewEvent, dependencies: WebhookIngressDependencies) =>
  Effect.gen(function* () {
    const decodedEvent = yield* Schema.decodeUnknownEffect(ReviewEvent)(event).pipe(
      Effect.mapError(() => invalidWebhook('Normalized webhook is invalid')),
    );
    const disposition = yield* dependencies.core.submitReviewEvent(decodedEvent).pipe(
      Effect.mapError(
        () =>
          new CoreUnavailable({
            message: 'Core service failed',
            deliveryId: event.deliveryId,
            event: event.event,
          }),
      ),
    );

    if (disposition === 'failed') {
      return yield* new CoreUnavailable({
        message: 'Core service rejected the event',
        deliveryId: event.deliveryId,
        event: event.event,
      });
    }

    yield* recordOperationalLog(dependencies.log ?? createCloudflareOperationalLog(), {
      phase: 'ingress',
      outcome: 'accepted',
      deliveryId: sanitizeOperationalLogIdentifier(event.deliveryId) ?? 'redacted',
      event: event.event,
    });

    return 'accepted' as const;
  });

export const handleGitHubWebhookEffect = (
  request: Request,
  dependencies: WebhookIngressDependencies,
): Effect.Effect<Response> => {
  const log = dependencies.log ?? createCloudflareOperationalLog();
  const eventName = request.headers.get('x-github-event');
  if (!supportedEvents.includes(eventName as (typeof supportedEvents)[number])) {
    return recordOperationalLog(log, {
      phase: 'ingress',
      outcome: 'ignored',
      deliveryId: sanitizeOperationalLogIdentifier(request.headers.get('x-github-delivery') ?? ''),
      reason: 'unsupported_event',
    }).pipe(Effect.as(new Response(null, { status: 204 })));
  }

  return processWebhook(request, dependencies).pipe(
    Effect.map((result) => new Response(null, { status: result === 'ignored' ? 204 : 202 })),
    Effect.catchIf(
      (error): error is InvalidWebhook => error instanceof InvalidWebhook,
      (error) =>
        recordOperationalLog(log, {
          phase: 'ingress',
          outcome: 'rejected',
          reason: error.reason,
        }).pipe(Effect.as(new Response(null, { status: 400 }))),
    ),
    Effect.catchIf(
      (error): error is CoreUnavailable => error instanceof CoreUnavailable,
      (error) =>
        recordOperationalLog(log, {
          phase: 'ingress',
          outcome: 'retryable',
          deliveryId: sanitizeOperationalLogIdentifier(error.deliveryId),
          event: error.event,
          reason: 'core_unavailable',
        }).pipe(Effect.as(new Response(null, { status: 503 }))),
    ),
    Effect.catch(() => Effect.succeed(new Response(null, { status: 503 }))),
    Effect.catchDefect(() => Effect.succeed(new Response(null, { status: 503 }))),
  );
};
