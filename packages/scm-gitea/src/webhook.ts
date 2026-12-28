import {
  PositiveId,
  type WebhookEnv,
  PositiveIdsConfig,
  readWebhookBody,
  verifyHmacSha256Signature,
} from '@compte-rendu/scm';
import { Effect, Option, Schema } from 'effect';

export interface GiteaWebhookEnv extends WebhookEnv {
  readonly GITEA_ALLOWED_REPOSITORY_IDS?: string;
}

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
  env: Partial<GiteaWebhookEnv>,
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
    yield* verifyHmacSha256Signature(body, signature, {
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
