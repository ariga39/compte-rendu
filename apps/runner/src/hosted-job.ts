import { Schema } from 'effect';
import { RunnerJobResponse } from '@compte-rendu/contracts';
import type { JobExecutionInput } from './execution-job.js';
import type { JobHandle } from './job-registry.js';

/**
 * Only the scheduling, cancellation and cleanup fields a restarted Runner
 * needs. The validated review result stays in the terminal callback and the
 * evidence archive; it is never copied through the inter-process record or
 * status socket, whose reads are deliberately small. `failure` is retained
 * because it is small and useful to the control surface.
 */
export const HostedJobState = RunnerJobResponse.mapFields((fields) => {
  const { result: _result, ...rest } = fields;
  return rest;
});
export type HostedJobState = typeof HostedJobState.Type;

export const toHostedJobState = ({
  result: _result,
  ...state
}: RunnerJobResponse): HostedJobState => state;

/**
 * Durable local record for one hosted job. The resident Runner writes it before
 * spawning the worker, and the worker replaces it when it becomes ready and
 * again when execution reaches a terminal product state. A restarted Runner
 * uses these records to re-adopt live workers and to keep pending cleanup
 * visible after the worker process has exited.
 */
export const HostedJobRecord = Schema.Struct({
  version: Schema.Literal(1),
  jobId: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
  attempt: Schema.Int,
  evidenceId: Schema.NonEmptyString,
  repositoryName: Schema.NonEmptyString,
  pullRequestNumber: Schema.Int,
  baseSha: Schema.NonEmptyString,
  headSha: Schema.NonEmptyString,
  claimDeadlineAt: Schema.Number,
  phase: Schema.Literals(['starting', 'ready', 'terminal']),
  socketPath: Schema.NonEmptyString,
  controlToken: Schema.NonEmptyString,
  pid: Schema.Int,
  workerVersion: Schema.NonEmptyString,
  state: HostedJobState,
  cleanupRecoveryPending: Schema.Boolean,
});
export type HostedJobRecord = typeof HostedJobRecord.Type;

export interface HostedJobProbe {
  readonly record: HostedJobRecord;
  readonly reachable: boolean;
  readonly processAlive: boolean;
  readonly ready: boolean;
}

export interface HostedJobDiscovery {
  readonly records: readonly HostedJobRecord[];
  /** Records that exist but cannot be decoded or read safely. Claims stay blocked. */
  readonly unresolved: number;
}

/**
 * Local worker protocol. The worker exposes it only on a service-account
 * private Unix socket; the record file is mode 0600 inside a mode 0700 runtime
 * directory. `controlToken` binds a request to the record that named the
 * socket, so a stale record cannot drive a different job's worker.
 */
export const HostedWorkerStatus = Schema.Struct({
  version: Schema.Literal(1),
  jobId: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
  attempt: Schema.Int,
  ready: Schema.Boolean,
  state: HostedJobState,
  cleanupRecoveryPending: Schema.Boolean,
});
export type HostedWorkerStatus = typeof HostedWorkerStatus.Type;

export const HostedWorkerInput = Schema.Struct({
  version: Schema.Literal(1),
  recordPath: Schema.NonEmptyString,
  socketPath: Schema.NonEmptyString,
  controlToken: Schema.NonEmptyString,
  workerVersion: Schema.NonEmptyString,
  evidenceId: Schema.NonEmptyString,
  abortRequested: Schema.Boolean,
  input: Schema.Unknown,
});
export type HostedWorkerInput = typeof HostedWorkerInput.Type;

export interface JobHost {
  /** True when worker processes outlive a resident Runner replacement. */
  readonly survivesRestart: boolean;
  start(input: JobExecutionInput, handle: JobHandle): Promise<HostedJobRecord | undefined>;
  discover(): Promise<HostedJobDiscovery>;
  probe(record: HostedJobRecord): Promise<HostedJobProbe>;
  cancel(record: HostedJobRecord): Promise<'pending' | 'confirmed' | 'unreachable'>;
  remove(record: HostedJobRecord): Promise<void>;
}
