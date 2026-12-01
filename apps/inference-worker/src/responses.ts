import { Option, Schema } from 'effect';
import {
  modelIdentity,
  ResponsesEffortControls,
  type ObservedTokenFields,
  type RouteEffortControls,
} from '@compte-rendu/contracts';
import type {
  ProtocolStreamAdapter,
  ProtocolStreamOptions,
  SseFrame,
  StreamObservationDetails,
} from './protocol-stream.ts';
import { encodeSseFrame, relayProtocolStream } from './protocol-stream.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// One terminal event repeats the full output. This is a policy ceiling, not a
// measured provider maximum. Workerd tests cover a successful terminal above
// 64 KiB, exactly this value, and one byte above (which fails closed). A
// realistic plain-text 256k-token turn is expected below 4 MiB, but larger
// provider output remains unmeasured until a pinned capture demonstrates it.
export const MAX_RESPONSES_TERMINAL_BYTES = 4 * 1024 * 1024;

// A value outside the wire allowlist stays forwarded unchanged but is not
// retained as a control. The upstream report uses this single decoder.
const responsesEffortControlsFromReasoning = (reasoning: unknown): RouteEffortControls | null => {
  if (!isRecord(reasoning) || reasoning.effort === undefined) return null;
  const decoded = Schema.decodeUnknownOption(ResponsesEffortControls)({
    reasoning: { effort: reasoning.effort },
  });
  return Option.isNone(decoded) ? null : decoded.value;
};

const TokenNumber = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const ResponsesUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.NullOr(TokenNumber)),
  input_tokens_details: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        cached_tokens: Schema.optionalKey(Schema.NullOr(TokenNumber)),
      }),
    ),
  ),
  output_tokens: Schema.optionalKey(Schema.NullOr(TokenNumber)),
  output_tokens_details: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        reasoning_tokens: Schema.optionalKey(Schema.NullOr(TokenNumber)),
      }),
    ),
  ),
});
const ResponsesEvent = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Unknown),
  response: Schema.optionalKey(
    Schema.Struct({
      status: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.Unknown),
      usage: Schema.optionalKey(Schema.Unknown),
      error: Schema.optionalKey(Schema.Unknown),
      reasoning: Schema.optionalKey(Schema.Unknown),
    }),
  ),
  usage: Schema.optionalKey(Schema.Unknown),
});
const decodeEventData = Schema.decodeUnknownOption(Schema.fromJsonString(ResponsesEvent), {
  onExcessProperty: 'ignore',
});
const decodeUsage = Schema.decodeUnknownOption(ResponsesUsage);

const observedTokens = (value: unknown): ObservedTokenFields => {
  const decoded = decodeUsage(value);
  if (Option.isNone(decoded)) return {};
  const usage = decoded.value;
  const observed: ObservedTokenFields = {};
  const put = (key: keyof ObservedTokenFields, count: number | null | undefined): void => {
    if (count !== null && count !== undefined) observed[key] = count;
  };
  put('inputTokens', usage.input_tokens);
  put('cacheReadTokens', usage.input_tokens_details?.cached_tokens);
  put('outputTokens', usage.output_tokens);
  put('reasoningTokens', usage.output_tokens_details?.reasoning_tokens);
  return observed;
};

export const observeResponsesFrame = (frame: SseFrame): StreamObservationDetails => {
  if (frame.data === '[DONE]') return { observation: 'ignore' };
  const decoded = decodeEventData(frame.data);
  if (Option.isNone(decoded)) return { observation: 'failure' };
  const value = decoded.value;
  const eventType = frame.event;
  const jsonType = value.type;
  const observed = observedTokens(value.response?.usage ?? value.usage);
  const model = modelIdentity(value.response?.model ?? value.model);
  const reported = responsesEffortControlsFromReasoning(value.response?.reasoning);
  const details = {
    usage: observed,
    ...(model === null ? {} : { model }),
    ...(reported === null ? {} : { reportedEffort: reported }),
  };

  // A completed outcome requires agreement between the SSE event name and the
  // JSON type when both are present, plus response.status "completed".
  if (eventType !== undefined && jsonType !== undefined && eventType !== jsonType) {
    return { observation: 'failure', ...details };
  }
  const type = jsonType ?? eventType ?? '';
  const status = value.response?.status;
  const failed =
    type === 'error' ||
    type === 'response.failed' ||
    type === 'response.incomplete' ||
    value.error != null ||
    value.response?.error != null ||
    status === 'failed' ||
    status === 'incomplete';
  if (failed) return { observation: 'failure', ...details };

  const completed = type === 'response.completed';
  if (completed) {
    return status === 'completed'
      ? { observation: 'terminal', ...details }
      : { observation: 'failure', ...details };
  }
  // A nonterminal frame that claims a completed response is inconsistent.
  if (status === 'completed') return { observation: 'failure', ...details };
  return { observation: 'event', ...details };
};

export const ResponsesStreamAdapter: ProtocolStreamAdapter = {
  maxTerminalBytes: MAX_RESPONSES_TERMINAL_BYTES,
  upstreamPath: () => '/responses',
  observe: observeResponsesFrame,
  encode: encodeSseFrame,
};

export const relayResponses = (options: Omit<ProtocolStreamOptions, 'adapter'>) =>
  relayProtocolStream({ ...options, adapter: ResponsesStreamAdapter });
