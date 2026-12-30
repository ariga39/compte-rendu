import {
  readBoundedBody,
  ModelUsageSummary,
  ModelRouteDescriptor,
  RUNNER_LLM_CONTROL_TIMEOUT_MS,
  RUNNER_LLM_ISSUE_TIMEOUT_MS,
} from '@compte-rendu/contracts';
import { Schema } from 'effect';
import { waitForNetworkRetry } from './runner-clock.js';
import { HostRequestAbortError, runWithHostDeadline } from './host-request.js';

const grantFields = {
  token: Schema.NonEmptyString.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
  expiresAt: Schema.DateFromString,
};
const ProfiledGrant = Schema.fromJsonString(
  Schema.Struct({
    ...grantFields,
    descriptors: Schema.Array(ModelRouteDescriptor),
  }),
);

const CONTROL_MAX_BYTES = 16 * 1024;
const USAGE_MAX_BYTES = 64 * 1024;
// One descriptor can carry four metadata lists of up to 64 x 128 UTF-16 units.
// At the worst-case six bytes per JSON-escaped unit that is about 200 KiB, so
// budget 256 KiB per requested route while keeping the control envelope bounded.
const ISSUE_V2_MAX_BYTES_PER_ROUTE = 256 * 1024;

const ControlFailureReason = Schema.Literals([
  'invalid-response',
  'http-error',
  'timeout',
  'transport-error',
]);

class RelayControlError extends Schema.TaggedError<RelayControlError>()('RelayControlError', {
  reason: ControlFailureReason,
  status: Schema.optional(Schema.Int),
}) {}

export const LlmGrantIssueFailure = ControlFailureReason;
export type LlmGrantIssueFailure = typeof LlmGrantIssueFailure.Type;

export class LlmGrantIssueError extends Schema.TaggedError<LlmGrantIssueError>()(
  'LlmGrantIssueError',
  {
    message: Schema.String,
    reason: ControlFailureReason,
    status: Schema.optional(Schema.Int),
  },
) {}

export interface LlmGrantIdentity {
  readonly runId: string;
  readonly jobId: string;
  readonly attempt: number;
}

export interface RelayLlmServiceClientOptions {
  readonly origin: string | URL;
  readonly token: string;
  readonly fetch?: typeof fetch;
}

export interface LlmServiceClient {
  readonly issue: (
    job: LlmGrantIdentity,
    routes: readonly string[],
    signal?: AbortSignal,
  ) => Promise<{
    token: string;
    expiresAt: number;
    descriptors: readonly ModelRouteDescriptor[];
  }>;
  readonly revoke: (jobId: string) => Promise<void>;
  readonly usage: (jobId: string) => Promise<ModelUsageSummary>;
}

const relayPost =
  (options: RelayLlmServiceClientOptions) =>
  async (
    path: string,
    payload: unknown,
    expectedStatus: number,
    maxBytes = CONTROL_MAX_BYTES,
    signal?: AbortSignal,
  ): Promise<string> => {
    const origin = options.origin.toString().replace(/\/+$/, '');
    try {
      return await runWithHostDeadline(
        {
          signal,
          timeoutMs:
            path === '/runner-llm/issue-v2'
              ? RUNNER_LLM_ISSUE_TIMEOUT_MS
              : RUNNER_LLM_CONTROL_TIMEOUT_MS,
        },
        async (signal) => {
          const response = await (options.fetch ?? globalThis.fetch)(`${origin}${path}`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${options.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(payload),
            redirect: 'error',
            signal,
          });
          if (response.status !== expectedStatus) {
            await response.body?.cancel().catch(() => undefined);
            throw new RelayControlError({ reason: 'http-error', status: response.status });
          }
          const body = await readBoundedBody(response.body, maxBytes);
          if (body.kind === 'too-large')
            throw new RelayControlError({ reason: 'invalid-response' });
          return body.text;
        },
      );
    } catch (error) {
      if (error instanceof HostRequestAbortError && error.reason === 'timeout')
        throw new RelayControlError({ reason: 'timeout' });
      throw error;
    }
  };

const grantUnavailable = (reason: LlmGrantIssueFailure, status?: number) =>
  new LlmGrantIssueError({
    message: 'LLM service grant unavailable',
    reason,
    ...(status === undefined ? {} : { status }),
  });

const issueFailure = (error: unknown): LlmGrantIssueError => {
  if (error instanceof LlmGrantIssueError) return error;
  return error instanceof RelayControlError
    ? grantUnavailable(error.reason, error.status)
    : grantUnavailable('transport-error');
};

const transientGrantFailure = (error: unknown) => {
  if (error instanceof RelayControlError) return error.reason === 'timeout';
  const cause = error instanceof Error ? error.cause : undefined;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause.code === 'ECONNRESET' ||
      cause.code === 'ETIMEDOUT' ||
      cause.code === 'EAI_AGAIN' ||
      cause.code === 'UND_ERR_CONNECT_TIMEOUT')
  );
};

export const createRelayLlmServiceClient = (
  options: RelayLlmServiceClientOptions,
): LlmServiceClient => {
  const post = relayPost(options);
  const issue = async (job: LlmGrantIdentity, routes: readonly string[], signal?: AbortSignal) => {
    try {
      const payload = {
        runId: job.runId,
        jobId: job.jobId,
        attempt: job.attempt,
        routes,
      };
      // The relay accepts at most one grant per job. A lost success returns
      // 409 on replay and must go through the existing job-scoped revocation.
      let body: string;
      for (let retry = 0; ; retry++) {
        try {
          body = await post(
            '/runner-llm/issue-v2',
            payload,
            201,
            CONTROL_MAX_BYTES + routes.length * ISSUE_V2_MAX_BYTES_PER_ROUTE,
            signal,
          );
          break;
        } catch (error) {
          if (!transientGrantFailure(error) || !(await waitForNetworkRetry(retry, signal)))
            throw error;
        }
      }
      const grant = await Schema.decodeUnknownPromise(ProfiledGrant, {
        onExcessProperty: 'error',
      })(body).catch(() => {
        throw grantUnavailable('invalid-response');
      });
      const ids = new Set(grant.descriptors.map((d) => d.routeId));
      if (
        routes.length !== grant.descriptors.length ||
        ids.size !== routes.length ||
        routes.some((id) => !ids.has(id))
      )
        throw grantUnavailable('invalid-response');
      return {
        token: grant.token,
        expiresAt: grant.expiresAt.getTime(),
        descriptors: grant.descriptors,
      };
    } catch (error) {
      throw issueFailure(error);
    }
  };
  return {
    usage: async (jobId: string) => {
      try {
        const body = await post('/runner-llm/usage', { jobId }, 200, USAGE_MAX_BYTES);
        return await Schema.decodeUnknownPromise(Schema.fromJsonString(ModelUsageSummary), {
          onExcessProperty: 'error',
        })(body);
      } catch {
        throw new Error('LLM usage unavailable');
      }
    },
    issue,
    revoke: async (jobId: string): Promise<void> => {
      try {
        await post('/runner-llm/revoke', { jobId }, 204);
      } catch {
        throw new Error('LLM service control request failed');
      }
    },
  };
};
