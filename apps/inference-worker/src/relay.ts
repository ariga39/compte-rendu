import { Effect, Option } from 'effect';
import {
  decodeStreamFrame,
  streamEventIsError,
  streamFrameEffortReport,
  streamFrameIsError,
  streamFrameModel,
  streamFrameTerminal,
  streamFrameUsage,
  type ChatEffortControls,
  type EffortAttemptDetail,
  type UpstreamUsage,
} from '@compte-rendu/contracts';
import { createBoundedSseDecoder, type SseFrame } from './bounded-sse.ts';
import {
  finalizeComplete,
  savePartial,
  type AuthenticatedGrant,
  type EffortFinalization,
} from './ledger.ts';
import type { D1DatabaseLike } from './grants.ts';
import type { FrozenRoute } from './routes.ts';
import { gatewayHeaders, gatewayUrl, type GatewayConfig } from './gateway';
import { logWarning } from './host-log.ts';
export type { GatewayConfig } from './gateway';

const GATEWAY_PATH = '/chat/completions';
// A Chat event can carry a full text delta or one tool-call argument batch.
// This is the raw whole-frame bound, including SSE event/data lines and
// separators. It is separate from the 64 KiB terminal tail held after the finish
// marker; the complete stream has no cumulative byte cap.
const MAX_CHAT_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_HELD_FRAMES = 32;
const MAX_HELD_BYTES = 64 * 1024;

export interface InferenceRelayOptions {
  readonly database: D1DatabaseLike;
  readonly requestId: string;
  readonly gateway: GatewayConfig;
  readonly grant: AuthenticatedGrant;
  readonly route: FrozenRoute;
  readonly request: Request;
  readonly waitUntil: (task: Promise<unknown>) => void;
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

interface MutableAttempt {
  readonly attempt: 1;
  sent: ChatEffortControls | null;
  reported: ChatEffortControls | null;
  result: 'complete' | 'incomplete';
}

const failure = (status = 502): Response =>
  Response.json(
    { error: { message: 'model request failed' } },
    { status, headers: { 'cache-control': 'no-store' } },
  );

const frameBytes = (event: { readonly event?: string; readonly data: string }): Uint8Array => {
  const frame =
    (event.event === undefined ? '' : `event: ${event.event}\n`) +
    event.data
      .split('\n')
      .map((line) => `data: ${line}\n`)
      .join('') +
    '\n';
  return new TextEncoder().encode(frame);
};

const headersFor = (gateway: GatewayConfig, grant: AuthenticatedGrant, route: FrozenRoute) => ({
  'content-type': 'application/json',
  accept: 'text/event-stream',
  ...gatewayHeaders(gateway, route.credentialAlias),
  'x-opencode-session': grant.jobId,
  session_id: grant.jobId,
});

export const relayInference = (options: InferenceRelayOptions): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const { database, requestId, gateway, grant, route, request, waitUntil } = options;
    const fetchUpstream = options.fetch ?? globalThis.fetch;
    const controller = new AbortController();
    const usage: { -readonly [K in keyof UpstreamUsage]: UpstreamUsage[K] } = {
      model: null,
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      complete: false,
    };
    const attempt: MutableAttempt = {
      attempt: 1,
      sent: null,
      reported: null,
      result: 'incomplete',
    };
    let reader: ReadableStreamDefaultReader<SseFrame> | null = null;
    let downstream: ReadableStreamDefaultController<Uint8Array> | null = null;
    let finalized = false;
    let failureStarted = false;
    let completed = false;
    let closed = false;
    let finishMarker = false;
    let doneMarker = false;
    let terminalBytes = 0;
    const terminal: Uint8Array[] = [];

    const finalization = (): EffortFinalization => ({
      routeId: route.routeId,
      generation: route.effortGeneration ?? null,
      fallback: null,
      reason: null,
      attempts: [attempt as EffortAttemptDetail],
    });

    const cleanup = () => {
      clearTimeout(expiryTimer);
      request.signal.removeEventListener('abort', onRequestAbort);
    };
    const finishOnce = async (
      complete: boolean,
    ): Promise<{ readonly completed: boolean; readonly switched: boolean }> => {
      if (finalized) return { completed: false, switched: false };
      finalized = true;
      usage.complete = complete;
      const effort = finalization();
      try {
        if (complete)
          return await finalizeComplete(database, requestId, usage, effort, grant.tokenHash);
        await savePartial(database, requestId, usage, effort);
        return { completed: true, switched: false };
      } catch {
        logWarning('relay.accounting.failed');
        return { completed: false, switched: false };
      }
    };
    const cancelUpstream = async () => {
      await reader?.cancel().catch(() => undefined);
    };
    const teardown = async () => {
      cleanup();
      controller.abort(new Error('inference request stopped'));
      await cancelUpstream();
      if (!closed) {
        closed = true;
        downstream?.error(new Error('model stream failed'));
      }
    };
    const failStream = async () => {
      if (finalized || completed) return;
      failureStarted = true;
      attempt.result = 'incomplete';
      await finishOnce(false);
      await teardown();
    };
    const onRequestAbort = () => {
      waitUntil(failStream());
    };
    const expiryTimer = setTimeout(
      () => {
        waitUntil(failStream());
      },
      Math.max(0, grant.expiresAt - Date.now()),
    ) as ReturnType<typeof setTimeout> & { unref?: () => void };
    expiryTimer.unref?.();
    request.signal.addEventListener('abort', onRequestAbort, { once: true });
    if (request.signal.aborted) onRequestAbort();

    const upstream = yield* Effect.tryPromise({
      try: () =>
        fetchUpstream(gatewayUrl(gateway, route.providerSlug, GATEWAY_PATH), {
          method: 'POST',
          headers: headersFor(gateway, grant, route),
          body: request.body,
          signal: controller.signal,
          redirect: 'manual',
        }),
      catch: () => undefined,
    }).pipe(
      Effect.match({
        onSuccess: (response) => response,
        onFailure: () => null,
      }),
    );
    if (upstream === null) {
      cleanup();
      yield* Effect.promise(() => finishOnce(false));
      return failure();
    }
    if (failureStarted) {
      cleanup();
      yield* Effect.promise(
        () => upstream.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
      return failure();
    }
    if (upstream.type === 'opaqueredirect' || (upstream.status >= 300 && upstream.status <= 399)) {
      cleanup();
      yield* Effect.promise(
        () => upstream.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
      yield* Effect.promise(() => finishOnce(false));
      return failure();
    }
    if (!upstream.ok) {
      cleanup();
      yield* Effect.promise(
        () => upstream.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      );
      yield* Effect.promise(() => finishOnce(false));
      return failure(upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502);
    }
    if (upstream.body === null) {
      cleanup();
      yield* Effect.promise(() => finishOnce(false));
      return failure();
    }

    reader = upstream.body.pipeThrough(createBoundedSseDecoder(MAX_CHAT_FRAME_BYTES)).getReader();

    const reachedTerminal = () => finishMarker && doneMarker;
    const holdTerminal = (chunk: Uint8Array): boolean => {
      if (terminal.length >= MAX_HELD_FRAMES || terminalBytes + chunk.byteLength > MAX_HELD_BYTES)
        return false;
      terminal.push(chunk);
      terminalBytes += chunk.byteLength;
      return true;
    };
    const flushTerminal = (output: ReadableStreamDefaultController<Uint8Array>) => {
      for (const chunk of terminal) output.enqueue(chunk);
      terminal.length = 0;
      terminalBytes = 0;
    };
    const completeStream = async (output: ReadableStreamDefaultController<Uint8Array>) => {
      if (failureStarted) return;
      attempt.result = 'complete';
      await finishOnce(true);
      completed = true;
      cleanup();
      try {
        if (!closed) {
          flushTerminal(output);
          output.close();
        }
      } finally {
        closed = true;
        await cancelUpstream();
      }
    };

    const responseBody = new ReadableStream<Uint8Array>(
      {
        start(output) {
          downstream = output;
        },
        async pull(output) {
          if (completed) return;
          for (;;) {
            let next: Awaited<ReturnType<NonNullable<typeof reader>['read']>>;
            try {
              next = await reader!.read();
            } catch {
              await failStream();
              return;
            }
            if (next.done) {
              if (reachedTerminal()) {
                await completeStream(output);
              } else {
                await failStream();
              }
              return;
            }
            const event = next.value;
            const errorEvent = streamEventIsError(event.event);
            if (event.data === '[DONE]' && !errorEvent) {
              doneMarker = true;
              if (!holdTerminal(frameBytes(event))) {
                await failStream();
                return;
              }
              if (reachedTerminal()) {
                await completeStream(output);
                return;
              }
              continue;
            }
            const decoded = decodeStreamFrame(event.data);
            if (Option.isNone(decoded)) {
              await failStream();
              return;
            }
            const frame = decoded.value;
            const model = streamFrameModel(frame);
            if (model !== null) usage.model = model;
            Object.assign(usage, streamFrameUsage(frame));
            const reported = streamFrameEffortReport(frame);
            if (reported !== null) attempt.reported = reported;
            if (streamFrameTerminal(frame)) finishMarker = true;
            if (errorEvent || streamFrameIsError(frame)) {
              await failStream();
              return;
            }
            const bytes = frameBytes(event);
            if (finishMarker) {
              if (!holdTerminal(bytes)) {
                await failStream();
                return;
              }
              if (reachedTerminal()) {
                await completeStream(output);
                return;
              }
              continue;
            }
            output.enqueue(bytes);
            return;
          }
        },
        async cancel() {
          if (closed || completed) return;
          closed = true;
          controller.abort(new Error('inference response cancelled'));
          await failStream();
        },
      },
      { highWaterMark: 0 },
    );

    return new Response(responseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
    });
  });
