import { createHash, randomUUID } from 'node:crypto';
import { Option, Schema } from 'effect';
import { REVIEW_ATTEMPT_BUDGET_MS, type OperationalLog } from '@compte-rendu/contracts';
import { sandboxBackendHealth, type SandboxBackend } from './sandbox-runtime.js';
import { createRunnerRuntime } from './runner-runtime.js';
import { createJobRegistry, createJobHandle, type JobHandle } from './job-registry.js';
import { createCleanupReconciler } from './cleanup-reconciler.js';
import { createClaimScheduler, type ClaimScheduler } from './claim-scheduler.js';
import type { JobExecutionInput } from './job-executor.js';
import { CleanupRecoveryRequest } from './callback-recovery.js';
import { type HostedJobRecord, type JobHost } from './hosted-job.js';
import { runProcess } from './runner-process.js';
import { createBestEffortLog } from './operational-log.js';

export type {
  RunnerDiagnostic,
  RunnerProcess,
  RunnerProcessOptions,
  RunnerProcessResult,
  SandboxRuntimeKind,
} from './sandbox-runtime.js';
export { runProcess };

const MAX_REQUEST_BYTES = 64 * 1024;
const CLAIM_REQUEST_TIMEOUT_MS = 30 * 1000;
const DEFAULT_CONCURRENCY = 1;
const DISCOVERY_RETRY_INTERVAL_MS = 1_000;

const PositiveIntegerSetting = Schema.Union([
  Schema.Int.check(Schema.isGreaterThan(0)),
  Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
]);

const resolveConcurrency = (option: number | undefined, env: string | undefined): number => {
  const decoded = Schema.decodeUnknownOption(PositiveIntegerSetting)(
    option ?? env ?? DEFAULT_CONCURRENCY,
  );
  if (Option.isNone(decoded)) {
    throw new Error('RUNNER_CONCURRENCY must be a positive integer');
  }
  return decoded.value;
};

const resolveMemorySlots = () => {
  const reserve = process.env.RUNNER_MEMORY_RESERVE_MIB;
  const perJob = process.env.RUNNER_MEMORY_PER_JOB_MIB;
  if (reserve === undefined && perJob === undefined) return undefined;
  const parse = Schema.decodeUnknownOption(PositiveIntegerSetting);
  const floor = parse(reserve);
  const slot = parse(perJob);
  if (Option.isNone(floor) || Option.isNone(slot))
    throw new Error(
      'RUNNER_MEMORY_RESERVE_MIB and RUNNER_MEMORY_PER_JOB_MIB must both be positive integers',
    );
  return () =>
    Math.max(0, Math.floor((process.availableMemory() / 2 ** 20 - floor.value) / slot.value));
};

type MaintenanceStatus = {
  readonly draining: boolean;
  readonly upgradeable: boolean;
  readonly drained: boolean;
  readonly activeJobs: number;
  readonly memorySlots?: number;
  readonly pendingHandoffs: number;
  readonly claimInFlight: boolean;
  readonly claimPollingHalted: boolean;
  readonly cleanupBlockedJobs: number;
  readonly discoveryBlocked: boolean;
};

export interface RunnerOptions {
  readonly sandboxBackend?: SandboxBackend;
  readonly authToken?: string;
  readonly modelConfig?: string;
  readonly evidenceRoot?: string;
  readonly process?: import('./sandbox-runtime.js').RunnerProcess;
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
  readonly claimUrl?: string;
  readonly claimFetch?: typeof fetch;
  readonly claimTimeoutMs?: number;
  readonly claimIntervalMs?: number;
  /** Programmatic test tuning for the non-claiming capacity probe. */
  readonly claimProbeIntervalMs?: number;
  readonly concurrency?: number;
  /**
   * Local job hosting port. The production entry supplies detached per-job
   * workers; the default keeps jobs in this process for the narrow behavior
   * test harness and for a single-process test Runner.
   */
  readonly jobHost?: JobHost;
}

const authorized = (request: Request, token: string | undefined) => {
  if (token === undefined) return false;
  return request.headers.get('authorization') === `Bearer ${token}`;
};

const jsonResponse = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const readJson = async (request: Request) => {
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_REQUEST_BYTES) return undefined;
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch {
    return undefined;
  }
};

const handleFromRecord = (record: HostedJobRecord): JobHandle =>
  createJobHandle({
    id: record.jobId,
    runId: record.runId,
    attempt: record.attempt,
    repositoryName: record.repositoryName,
    pullRequestNumber: record.pullRequestNumber,
    baseSha: record.baseSha,
    headSha: record.headSha,
    admissionKey: record.jobId,
    claimDeadlineAt: record.claimDeadlineAt,
    state: { ...record.state },
    abortRequested: false,
  });

export const createRunner = (options: RunnerOptions = {}) => {
  const legacySettingsFile = process.env.RUNNER_SETTINGS_FILE?.trim();
  if (legacySettingsFile !== undefined && legacySettingsFile.length > 0) {
    throw new Error(
      'RUNNER_SETTINGS_FILE is no longer supported; set the desired concurrency in Dashboard Settings and keep RUNNER_CONCURRENCY as the startup fallback',
    );
  }
  const startupConcurrency = resolveConcurrency(
    options.concurrency,
    process.env.RUNNER_CONCURRENCY,
  );
  let effectiveConcurrency = startupConcurrency;
  const memorySlots = resolveMemorySlots();
  const runtime = createRunnerRuntime(options);
  const {
    sandboxBackend,
    evidenceRoot,
    callbackUrl,
    callbackToken,
    postBounded,
    grantRevoker,
    llmServiceClient,
    modelConfig,
    log,
  } = runtime;
  const authToken = options.authToken ?? process.env.RUNNER_AUTH_TOKEN;
  const diagnosticsLog = createBestEffortLog(log);
  const claimUrl = options.claimUrl ?? new URL('/runner-claim', callbackUrl).toString();
  const claimFetch = options.claimFetch ?? globalThis.fetch;
  const claimTimeoutMs = options.claimTimeoutMs ?? CLAIM_REQUEST_TIMEOUT_MS;
  const claimIntervalMs = options.claimIntervalMs ?? 1000;
  // A full Runner still discovers D1 increases. Keep this gentle so an idle
  // full host does not poll D1 at the claim cadence.
  const claimProbeIntervalMs = options.claimProbeIntervalMs ?? Math.max(claimIntervalMs, 5_000);
  const jobRegistry = createJobRegistry();
  const remoteRecords = new Map<string, HostedJobRecord>();
  const pendingHandoffs = new Set<string>();
  const stopDuringHandoff = new Set<string>();
  let discoveryBlocked = false;
  let discoveryFailureLogged = false;
  let closed = false;
  let scheduler: ClaimScheduler;

  const jobExecutor = runtime.createExecutor({
    retire: (handle) => jobRegistry.retireDestroyed(handle),
    scheduleCleanupRecovery: () => cleanupReconciler.scheduleDeferred(),
    requestNextJob: () => scheduler.request(),
  });
  const inProcessHost: JobHost = {
    survivesRestart: false,
    start: async (input, handle) => {
      void jobExecutor.execute(input, handle);
      return undefined;
    },
    discover: async () => ({ records: [], unresolved: 0 }),
    probe: async (record) => ({
      record,
      reachable: true,
      processAlive: true,
      ready: true,
    }),
    cancel: async () => 'pending',
    remove: async () => undefined,
  };
  const jobHost = options.jobHost ?? inProcessHost;

  const retireRemote = (job: JobHandle) => {
    const record = remoteRecords.get(job.id);
    jobRegistry.retireDestroyed(job);
    if (record === undefined) return;
    remoteRecords.delete(job.id);
    pendingHandoffs.delete(job.id);
    void jobHost.remove(record).catch(() => undefined);
  };

  const maintenanceStatus = (): MaintenanceStatus => {
    const activeJobs = jobRegistry.activeCount();
    const cleanupBlockedJobs = jobRegistry.cleanupBlockedCount();
    const outage = sandboxBackendHealth(sandboxBackend) === 'outage';
    const claim = scheduler.status();
    const claimSettled =
      !claim.claiming &&
      claim.claimRequestId === undefined &&
      !claim.claimPollingHalted &&
      !outage &&
      !discoveryBlocked;
    return {
      draining: claim.draining,
      upgradeable:
        claim.draining &&
        claimSettled &&
        pendingHandoffs.size === 0 &&
        (jobHost.survivesRestart || activeJobs === 0),
      drained:
        claim.draining &&
        claimSettled &&
        pendingHandoffs.size === 0 &&
        cleanupReconciler.recovered() === true &&
        activeJobs === 0 &&
        cleanupBlockedJobs === 0 &&
        cleanupReconciler.recoveringCount() === 0,
      activeJobs,
      ...(memorySlots ? { memorySlots: memorySlots() } : {}),
      pendingHandoffs: pendingHandoffs.size,
      claimInFlight:
        claim.claiming ||
        (!claim.claimPollingHalted && !outage && claim.claimRequestId !== undefined),
      claimPollingHalted: claim.claimPollingHalted || outage,
      cleanupBlockedJobs,
      discoveryBlocked,
    };
  };

  const cleanupReconciler = createCleanupReconciler({
    backend: sandboxBackend,
    registry: jobRegistry,
    grants: grantRevoker,
    llmServiceClient,
    evidenceRoot,
    callbackUrl,
    callbackToken,
    postBounded,
    log,
    requestNext: () => scheduler.request(),
    isClosed: () => closed,
    claimIntervalMs,
    retire: (job) => retireRemote(job),
    onBackendRecovered: () => scheduler?.noteBackendRecovered(),
    onRetry: () => scheduler?.resetClaimGateFailure(),
  });

  let schedulerStarted = false;
  let discoveryRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;

  const startClaims = () => {
    if (schedulerStarted || closed || discoveryBlocked) return;
    schedulerStarted = true;
    cleanupReconciler.start();
    scheduleRefresh();
    if (claimUrl !== undefined && claimUrl.length > 0) scheduler.start();
  };

  const noteDiscoveryFailure = () => {
    if (discoveryFailureLogged) return;
    discoveryFailureLogged = true;
    void diagnosticsLog.record({
      phase: 'runner',
      outcome: 'claim',
      reason: 'runtime-discovery-failed',
      pollingHalted: true,
    });
  };

  const scheduleDiscoveryRetry = () => {
    if (closed || discoveryRetryTimer !== undefined) return;
    discoveryRetryTimer = setTimeout(() => {
      discoveryRetryTimer = undefined;
      void adoptHostedJobs();
    }, DISCOVERY_RETRY_INTERVAL_MS);
    if (typeof discoveryRetryTimer === 'object' && discoveryRetryTimer !== null)
      discoveryRetryTimer.unref?.();
  };

  const adoptHostedJobs = async (): Promise<void> => {
    let discovery;
    try {
      discovery = await jobHost.discover();
    } catch {
      // Discovery failure is not an empty inventory. Keep claims closed and
      // retry rather than treating unknown workers as free capacity.
      discoveryBlocked = true;
      noteDiscoveryFailure();
      scheduleDiscoveryRetry();
      return;
    }
    let blocked = discovery.unresolved > 0;
    for (const record of discovery.records) {
      if (jobRegistry.get(record.jobId) !== undefined) continue;
      let probe;
      try {
        probe = await jobHost.probe(record);
      } catch {
        blocked = true;
        continue;
      }
      const current = probe.record;
      if (current.phase === 'terminal') {
        if (current.state.sandbox.cleanup === 'destroyed') {
          await jobHost.remove(current).catch(() => undefined);
          continue;
        }
        const handle = handleFromRecord(current);
        handle.cleanupRecoveryPending = true;
        handle.cleanupRecoveryRetryAt = Date.now();
        jobRegistry.add(handle);
        remoteRecords.set(handle.id, current);
        cleanupReconciler.scheduleDeferred();
        continue;
      }
      // A refused connection is not proof of exit. Only a rechecked dead pid
      // removes the residual entry; a live but temporarily silent worker keeps
      // its slot and blocks upgrade readiness.
      if (!probe.reachable && !probe.processAlive) {
        await jobHost.remove(current).catch(() => undefined);
        continue;
      }
      const handle = handleFromRecord(current);
      if (!probe.ready) pendingHandoffs.add(handle.id);
      jobRegistry.add(handle);
      remoteRecords.set(handle.id, current);
    }
    discoveryBlocked = blocked;
    if (discoveryBlocked) {
      noteDiscoveryFailure();
      scheduleDiscoveryRetry();
    } else {
      discoveryFailureLogged = false;
      startClaims();
    }
  };

  const refreshRemoteJob = async (job: JobHandle): Promise<boolean> => {
    const record = remoteRecords.get(job.id);
    if (record === undefined) return true;
    let probe;
    try {
      probe = await jobHost.probe(record);
    } catch {
      return true;
    }
    const current = probe.record;
    remoteRecords.set(job.id, current);
    if (probe.reachable) {
      Object.assign(job.state, current.state);
      job.cleanupRecoveryPending = current.cleanupRecoveryPending;
      if (probe.ready) pendingHandoffs.delete(job.id);
    }
    if (current.phase === 'terminal') {
      Object.assign(job.state, current.state);
      pendingHandoffs.delete(job.id);
      if (current.state.sandbox.cleanup === 'destroyed') {
        retireRemote(job);
        return false;
      }
      job.cleanupRecoveryPending = true;
      job.cleanupRecoveryRetryAt ??= Date.now();
      cleanupReconciler.scheduleDeferred();
      return true;
    }
    if (!probe.reachable && !probe.processAlive) {
      // The worker exited without a terminal record. Do not auto-start the
      // attempt: Core's claim budget decides when the same PR may run again.
      pendingHandoffs.delete(job.id);
      remoteRecords.delete(job.id);
      jobRegistry.remove(job.id);
      return false;
    }
    return true;
  };

  const refreshNetworkJobs = async () => {
    if (closed) return;
    for (const job of jobRegistry.values()) {
      if (!remoteRecords.has(job.id)) continue;
      await refreshRemoteJob(job).catch(() => undefined);
    }
  };

  const scheduleRefresh = () => {
    if (closed) return;
    refreshTimer = setTimeout(
      () => {
        refreshTimer = undefined;
        void refreshNetworkJobs().finally(scheduleRefresh);
      },
      Math.max(250, Math.min(claimIntervalMs, 1_000)),
    );
    if (typeof refreshTimer === 'object' && refreshTimer !== null) refreshTimer.unref?.();
  };

  const publicState = (job: JobHandle) => ({ ...job.state });

  const admitJob = async (input: JobExecutionInput, claimed: boolean): Promise<Response> => {
    const admissionKey = createHash('sha256')
      .update(
        JSON.stringify([
          input.id,
          input.runId,
          input.attempt,
          input.scm,
          input.repositoryUrl,
          input.repositoryName,
          input.pullRequestNumber,
          input.baseSha,
          input.headSha,
          input.repositoryReadToken,
        ]),
      )
      .digest('hex');
    const existingById = jobRegistry.get(input.id);
    if (existingById !== undefined)
      return jsonResponse(
        existingById.admissionKey === admissionKey ? 202 : 409,
        publicState(existingById),
      );
    const existing = jobRegistry.getByRun(input.runId, input.attempt);
    if (existing !== undefined) return jsonResponse(409, publicState(existing));
    if (!claimed && scheduler.status().draining) {
      return jsonResponse(503, { error: 'runner draining' });
    }
    if (!claimed && !scheduler.hasCapacity()) {
      return jsonResponse(409, { error: 'runner is busy' });
    }
    const contradictsSamePullRequest = jobRegistry.hasUnclearedSamePullRequest(input);
    if (contradictsSamePullRequest && !claimed) {
      return jsonResponse(409, { error: 'runner is busy' });
    }
    const id = input.id;
    const stop = claimed ? scheduler.takeStop(id) : undefined;
    const evidenceId = randomUUID();
    const admittedAt = Date.now();
    const claimDeadlineAt = input.claimDeadlineAt ?? admittedAt + REVIEW_ATTEMPT_BUDGET_MS;
    const handle = createJobHandle({
      id,
      runId: input.runId,
      attempt: input.attempt,
      repositoryName: input.repositoryName,
      pullRequestNumber: input.pullRequestNumber,
      baseSha: input.baseSha,
      headSha: input.headSha,
      admissionKey,
      claimDeadlineAt,
      state: {
        id,
        runId: input.runId,
        attempt: input.attempt,
        evidenceId,
        evidence: { id: evidenceId, status: 'pending' },
        status: 'queued',
        stage: 'admission',
        sandbox: { cleanup: 'pending' },
      },
      abortRequested:
        contradictsSamePullRequest || (stop !== undefined && stop.deadline > Date.now()),
    });
    jobRegistry.add(handle);
    pendingHandoffs.add(id);
    try {
      const record = await jobHost.start(input, handle);
      if (record !== undefined) {
        remoteRecords.set(id, record);
        Object.assign(handle.state, record.state);
        handle.cleanupRecoveryPending = record.cleanupRecoveryPending;
        if (record.phase === 'terminal') {
          if (record.state.sandbox.cleanup === 'destroyed') {
            retireRemote(handle);
          } else {
            handle.cleanupRecoveryPending = true;
            handle.cleanupRecoveryRetryAt = Date.now();
            cleanupReconciler.scheduleDeferred();
          }
        }
      }
      if (record !== undefined && stopDuringHandoff.delete(id)) {
        // The claim was cancelled after stdin handoff but before the worker
        // became ready. Forward now that the socket exists, and let Core keep
        // polling the 202 until cleanup is confirmed.
        await jobHost.cancel(record).catch(() => 'unreachable' as const);
        await refreshRemoteJob(handle);
      }
    } catch {
      pendingHandoffs.delete(id);
      stopDuringHandoff.delete(id);
      jobRegistry.remove(id);
      return jsonResponse(503, { error: 'runner could not start job' });
    } finally {
      pendingHandoffs.delete(id);
    }
    return jsonResponse(202, publicState(handle));
  };

  scheduler = createClaimScheduler({
    backend: sandboxBackend,
    registry: jobRegistry,
    cleanup: cleanupReconciler,
    claimUrl,
    claimFetch,
    claimTimeoutMs,
    claimIntervalMs,
    probeIntervalMs: claimProbeIntervalMs,
    authToken,
    callbackUrl,
    callbackToken,
    modelConfig,
    concurrency: () => effectiveConcurrency,
    memorySlots,
    applyConcurrency: (value) => {
      const next = value ?? startupConcurrency;
      if (next === effectiveConcurrency) return;
      effectiveConcurrency = next;
      console.log(`runner desired concurrency=${next}`);
    },
    admit: (input, claimed) => admitJob(input, claimed),
    log,
    isClosed: () => closed,
  });

  const handle = async (request: Request): Promise<Response> => {
    if (!authorized(request, authToken)) return jsonResponse(401, { error: 'unauthorized' });
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/maintenance') {
      return jsonResponse(200, maintenanceStatus());
    }
    if (request.method === 'POST' && path === '/maintenance/drain') {
      scheduler.drain();
      return jsonResponse(200, maintenanceStatus());
    }
    if (request.method === 'POST' && path === '/maintenance/resume') {
      scheduler.resume();
      cleanupReconciler.retry();
      return jsonResponse(200, maintenanceStatus());
    }
    if (request.method === 'POST' && path === '/maintenance/recover-cleanup') {
      if (!callbackUrl || !callbackToken)
        return jsonResponse(503, { error: 'callback unavailable' });
      const input = await Schema.decodeUnknownPromise(CleanupRecoveryRequest)(
        await readJson(request),
      ).catch(() => undefined);
      if (input === undefined) return jsonResponse(400, { error: 'invalid recovery request' });
      const recovered = await cleanupReconciler.recover(input);
      if (!recovered.accepted) return jsonResponse(recovered.status, { error: recovered.error });
      scheduler.request();
      cleanupReconciler.retry();
      return jsonResponse(202, { accepted: true });
    }
    const match = /^\/jobs\/([^/]+)$/.exec(path);
    if (match === null) return jsonResponse(404, { error: 'not found' });
    const job = jobRegistry.get(match[1]);
    if (job === undefined) {
      const deadline = Number(request.headers.get('x-compte-rendu-claim-deadline'));
      if (
        request.method === 'DELETE' &&
        scheduler.status().claiming &&
        Number.isSafeInteger(deadline) &&
        deadline > Date.now()
      ) {
        scheduler.stageStop(match[1], deadline);
        return jsonResponse(202, { status: 'stop requested' });
      }
      return jsonResponse(404, { error: 'not found' });
    }
    if (remoteRecords.has(job.id)) await refreshRemoteJob(job);
    if (request.method === 'GET') {
      if (jobRegistry.get(job.id) === undefined) return jsonResponse(404, { error: 'not found' });
      return jsonResponse(200, publicState(job));
    }
    if (request.method === 'DELETE') {
      const record = remoteRecords.get(job.id);
      if (record !== undefined) {
        const outcome = await jobHost.cancel(record).catch(() => 'unreachable' as const);
        await refreshRemoteJob(job);
        if (
          outcome === 'confirmed' &&
          job.state.status === 'aborted' &&
          job.state.sandbox.cleanup === 'destroyed'
        )
          return jsonResponse(200, publicState(job));
        return jsonResponse(202, { status: 'stop requested' });
      }
      if (pendingHandoffs.has(job.id) && jobHost.survivesRestart) {
        // The worker has received stdin but has not reported ready yet. There
        // is no socket to call and the local handle is not the executor; record
        // the stop and answer pending instead of waiting on job.done.
        stopDuringHandoff.add(job.id);
        return jsonResponse(202, { status: 'stop requested' });
      }
      if (job.state.status === 'queued' || job.state.status === 'running') {
        job.abort();
        await job.done;
      }
      return jsonResponse(200, publicState(job));
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const ready = (async () => {
    await adoptHostedJobs();
  })();
  return {
    handle,
    ready,
    close: async () => {
      closed = true;
      if (discoveryRetryTimer !== undefined) {
        clearTimeout(discoveryRetryTimer);
        discoveryRetryTimer = undefined;
      }
      if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
      }
      scheduler.close();
      await cleanupReconciler.close();
    },
  };
};
