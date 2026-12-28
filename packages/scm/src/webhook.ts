import { Effect, Schema } from 'effect';
import { readBoundedRequestBytes, MAX_WEBHOOK_BYTES } from '@compte-rendu/contracts';

export interface WebhookEnv {
  readonly WEBHOOK_SECRET: string;
}

export const PositiveId = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));
const PositiveIds = Schema.Array(PositiveId).pipe(Schema.check(Schema.isMinLength(1)));
export const PositiveIdsConfig = Schema.fromJsonString(PositiveIds);
const InvalidWebhookReason = Schema.Literals(['invalid_signature', 'invalid_webhook']);

export class InvalidWebhook extends Schema.TaggedError<InvalidWebhook>()('InvalidWebhook', {
  message: Schema.String,
  reason: InvalidWebhookReason,
}) {}

export const invalidWebhook = (
  message: string,
  reason: typeof InvalidWebhookReason.Type = 'invalid_webhook',
) => new InvalidWebhook({ message, reason });

const signatureBytes = (hex: string) => {
  const bytes = new Uint8Array(hex.length / 2);

  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }

  return bytes;
};

export const verifyHmacSha256Signature = (
  body: Uint8Array<ArrayBuffer>,
  signature: string,
  dependencies: { secret: string; crypto: Pick<Crypto, 'subtle'> },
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

export const readWebhookBody = Effect.fn('readWebhookBody')(function* (request: Request) {
  const body = yield* Effect.tryPromise({
    try: () => readBoundedRequestBytes(request, MAX_WEBHOOK_BYTES),
    catch: () => invalidWebhook('Webhook body could not be read'),
  });
  if (body === undefined) return yield* invalidWebhook('Webhook body exceeds the accepted limit');

  return body;
});
