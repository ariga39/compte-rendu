import { createGitHubRunnerScm } from '@compte-rendu/scm-github/runner';
import { giteaReadConfig, createGiteaRunnerScm } from '@compte-rendu/scm-gitea/runner';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { OperationalLog } from '@compte-rendu/contracts';
import {
  createSandboxBackend,
  type HostRun,
  type RunnerProcess,
  type SandboxBackend,
} from './sandbox-runtime.js';
import { createHostRun, runProcess } from './runner-process.js';
import { createRelayLlmServiceClient } from './llm-service-client.js';
import { createJobExecutor, type JobExecutorDependencies } from './job-executor.js';
import { createReadTokenClient, type ReadTokenClient } from './read-token-client.js';
import { createGrantRevoker } from './grant-revoker.js';
import { createBoundedDelivery } from './evidence-store.js';
import { decodeReviewModelConfig } from './opencode-config.js';

const MODEL_PORT = '443';
const GRANT_REVOKE_ATTEMPTS = 2;
const GRANT_REVOKE_BUDGET_MS = 15 * 1000;
const CALLBACK_REQUEST_TIMEOUT_MS = 30 * 1000;
const EVIDENCE_REQUEST_TIMEOUT_MS = 30 * 1000;
const DEFAULT_CALLBACK_RETRY_DELAYS_MS = [0, 2_000, 5_000, 15_000, 30_000] as const;

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

const isEnabled = (value: string | boolean | undefined): boolean =>
  value === true ||
  (typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase()));

export interface RunnerRuntimeOptions {
  readonly sandboxBackend?: SandboxBackend;
  readonly evidenceRoot?: string;
  readonly process?: RunnerProcess;
  readonly log?: OperationalLog;
  readonly callbackUrl?: string;
  readonly callbackToken?: string;
  readonly callbackFetch?: typeof fetch;
  /** Transport for the independent private diagnostic upload; defaults to callbackFetch. */
  readonly evidenceFetch?: typeof fetch;
  readonly evidenceTimeoutMs?: number;
  readonly callbackRetryDelaysMs?: readonly number[];
  /** Short settle delays before retrying one owned Sandbox destroy. */
  readonly destroyRetryDelaysMs?: readonly number[];
  readonly progressFetch?: typeof fetch;
  /** Fetch for the authenticated read-token refresh; defaults to callbackFetch. */
  readonly readTokenFetch?: typeof fetch;
  readonly callbackTimeoutMs?: number;
  readonly modelConfig?: string;
}

export type ExecutorTimingDependencies = Pick<
  JobExecutorDependencies,
  'retire' | 'scheduleCleanupRecovery' | 'requestNextJob'
>;

/**
 * Host-side execution ports shared by the resident Runner and one per-job
 * worker process. Both roles must validate the same managed-inference
 * configuration and assemble the same execution stack, so this module keeps
 * that assembly in one place rather than letting the entry points drift.
 */
export const createRunnerRuntime = (options: RunnerRuntimeOptions) => {
  if (nonEmpty(process.env.MODEL_SECRET_COMMAND) !== undefined) {
    throw new Error(
      'MODEL_SECRET_COMMAND is no longer supported: direct-provider model credentials were removed. Configure managed inference with REVIEW_MODEL_CONFIG and the callback credentials instead.',
    );
  }
  const gitea = giteaReadConfig();
  const relayFlag = nonEmpty(process.env.RUNNER_LLM_RELAY);
  if (relayFlag !== undefined && !isEnabled(relayFlag)) {
    throw new Error(
      `RUNNER_LLM_RELAY=${relayFlag} is no longer supported: managed inference is the only model credential path. Remove RUNNER_LLM_RELAY or set it to 1.`,
    );
  }
  const callbackUrl = nonEmpty(options.callbackUrl ?? process.env.RUNNER_CALLBACK_URL);
  const callbackToken = nonEmpty(options.callbackToken ?? process.env.RUNNER_CALLBACK_TOKEN);
  if (callbackUrl === undefined || callbackToken === undefined) {
    throw new Error('Managed inference requires RUNNER_CALLBACK_URL and RUNNER_CALLBACK_TOKEN');
  }
  let controlUrl: URL;
  try {
    controlUrl = new URL(callbackUrl);
  } catch {
    throw new Error('RUNNER_CALLBACK_URL must be an HTTPS origin');
  }
  if (
    controlUrl.protocol !== 'https:' ||
    controlUrl.username !== '' ||
    controlUrl.password !== '' ||
    controlUrl.search !== '' ||
    controlUrl.hash !== ''
  ) {
    throw new Error(
      'RUNNER_CALLBACK_URL must be an HTTPS origin without credentials, query or fragment',
    );
  }
  // RUNNER_LLM_RELAY_GENERATION from an existing deployment is intentionally
  // ignored: grants are revoked by job identity and expire on their own.
  const relayOrigin = controlUrl.origin;
  const relayToken = callbackToken;
  const modelConfig = decodeReviewModelConfig(
    options.modelConfig ?? process.env.REVIEW_MODEL_CONFIG,
  );
  if (modelConfig === undefined) {
    throw new Error(
      'Managed inference requires REVIEW_MODEL_CONFIG with baseUrl "https://<INFERENCE_FQDN>/v1" on port 443; direct-provider configuration was removed.',
    );
  }
  if (controlUrl.hostname.toLowerCase() === modelConfig.baseUrl.hostname.toLowerCase()) {
    throw new Error(
      'Managed inference requires a dedicated inference hostname distinct from the callback host',
    );
  }
  const configuredGrantVersion = process.env.RUNNER_LLM_GRANT_VERSION?.trim();
  if (
    configuredGrantVersion !== undefined &&
    configuredGrantVersion !== '' &&
    configuredGrantVersion !== '2'
  ) {
    throw new Error('RUNNER_LLM_GRANT_VERSION must be unset or 2; grant v1 is no longer supported');
  }
  const relayFetch = options.callbackFetch ?? globalThis.fetch;
  const llmServiceClient = createRelayLlmServiceClient({
    origin: relayOrigin,
    token: relayToken,
    fetch: relayFetch,
  });
  const serviceBaseUrl = modelConfig.baseUrl;
  const modelResource = `${serviceBaseUrl.hostname}:${serviceBaseUrl.port || MODEL_PORT}`;
  const grantRevoker = createGrantRevoker({
    client: llmServiceClient,
    attempts: GRANT_REVOKE_ATTEMPTS,
    budgetMs: GRANT_REVOKE_BUDGET_MS,
  });
  const evidenceRoot =
    options.evidenceRoot ??
    process.env.RUNNER_EVIDENCE_ROOT ??
    join(
      process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'),
      'compte-rendu',
      'reviews',
    );
  const executeProcess = options.process ?? runProcess;
  const hostRun: HostRun = createHostRun(executeProcess);
  const sandboxBackend =
    options.sandboxBackend ??
    createSandboxBackend({ kind: process.env.RUNNER_SANDBOX_RUNTIME }, { hostRun });
  const callbackFetch = options.callbackFetch ?? globalThis.fetch;
  const evidenceFetch = options.evidenceFetch ?? callbackFetch;
  const progressFetch = options.progressFetch ?? globalThis.fetch;
  const callbackTimeoutMs = options.callbackTimeoutMs ?? CALLBACK_REQUEST_TIMEOUT_MS;
  const evidenceTimeoutMs = options.evidenceTimeoutMs ?? EVIDENCE_REQUEST_TIMEOUT_MS;
  const callbackRetryDelaysMs = options.callbackRetryDelaysMs ?? DEFAULT_CALLBACK_RETRY_DELAYS_MS;
  const evidenceUrl = new URL('/runner-evidence', callbackUrl).toString();
  const postBounded = createBoundedDelivery({
    token: callbackToken,
    fetch: callbackFetch,
    timeoutMs: callbackTimeoutMs,
  });
  const readTokenClient: ReadTokenClient = createReadTokenClient({
    url: new URL('/runner-read-token', callbackUrl).toString(),
    token: callbackToken,
    fetch: options.readTokenFetch ?? callbackFetch,
  });
  return {
    sandboxBackend,
    executeProcess,
    evidenceRoot,
    callbackUrl,
    callbackToken,
    callbackFetch,
    evidenceUrl,
    evidenceFetch,
    evidenceTimeoutMs,
    progressFetch,
    callbackTimeoutMs,
    callbackRetryDelaysMs,
    destroyRetryDelaysMs: options.destroyRetryDelaysMs,
    postBounded,
    llmServiceClient,
    grantRevoker,
    readTokenClient,
    serviceBaseUrl,
    modelResource,
    modelConfig,
    log: options.log,
    createExecutor(timing: ExecutorTimingDependencies) {
      return createJobExecutor({
        createScm: (input, host) =>
          input.scm === 'gitea'
            ? gitea && createGiteaRunnerScm(input, gitea)
            : createGitHubRunnerScm(input, readTokenClient, host),
        backend: sandboxBackend,
        process: executeProcess,
        evidenceRoot,
        callbackUrl,
        callbackToken,
        callbackFetch,
        callbackTimeoutMs,
        callbackRetryDelaysMs,
        destroyRetryDelaysMs: options.destroyRetryDelaysMs,
        evidenceUrl,
        evidenceFetch,
        evidenceTimeoutMs,
        progressFetch,
        grants: grantRevoker,
        llmServiceClient,
        serviceBaseUrl,
        modelResource,
        log: options.log,
        ...timing,
      });
    },
  };
};

export type RunnerRuntime = ReturnType<typeof createRunnerRuntime>;
