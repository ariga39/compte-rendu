import { createServer } from 'node:http';
import { chmod } from 'node:fs/promises';
import { Option, Schema } from 'effect';
import {
  REVIEW_ATTEMPT_BUDGET_MS,
  RunnerJobInput,
  verifyBearerToken,
} from '@compte-rendu/contracts';
import {
  HostedWorkerInput,
  toHostedJobState,
  type HostedJobRecord,
  type HostedWorkerStatus,
} from './hosted-job.js';
import { createJobHandle } from './job-registry.js';
import { createRunnerRuntime } from './runner-runtime.js';
import { writeHostedJobRecord } from './detached-job-host.js';

const MAX_WORKER_INPUT_BYTES = 2 * 1024 * 1024;
const SHUTDOWN_GRACE_MS = 20 * 1000;

const readStdin = async (): Promise<string | undefined> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_WORKER_INPUT_BYTES) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
};

const json = (status: number, value: unknown) => ({
  status,
  body: JSON.stringify(value),
});

/**
 * One job's detached execution process. It receives the immutable job input
 * over stdin, opens a private control socket, persists identity/status records
 * for a restarted Runner, and owns sandbox/agent/cleanup plus the terminal
 * callback for the life of the job.
 */
export const runHostedJobWorker = async (): Promise<void> => {
  const text = await readStdin();
  if (text === undefined) throw new Error('hosted job input exceeded the bound');
  const payload = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(HostedWorkerInput))(text, {
      onExcessProperty: 'error',
    }),
  );
  if (payload === undefined) throw new Error('invalid hosted job input');
  const input = await Schema.decodeUnknownPromise(RunnerJobInput)(payload.input).catch(
    () => undefined,
  );
  if (input === undefined) throw new Error('invalid Runner job input');

  const claimDeadlineAt = input.claimDeadlineAt ?? Date.now() + REVIEW_ATTEMPT_BUDGET_MS;
  const handle = createJobHandle({
    id: input.id,
    runId: input.runId,
    attempt: input.attempt,
    repositoryName: input.repositoryName,
    pullRequestNumber: input.pullRequestNumber,
    baseSha: input.baseSha,
    headSha: input.headSha,
    admissionKey: input.id,
    claimDeadlineAt,
    state: {
      id: input.id,
      runId: input.runId,
      attempt: input.attempt,
      evidenceId: payload.evidenceId,
      evidence: { id: payload.evidenceId, status: 'pending' },
      status: 'queued',
      stage: 'admission',
      sandbox: { cleanup: 'pending' },
    },
    abortRequested: payload.abortRequested,
  });

  let ready = false;
  const status = (): HostedWorkerStatus => ({
    version: 1,
    jobId: handle.id,
    runId: handle.runId,
    attempt: handle.attempt,
    ready,
    state: toHostedJobState(handle.state),
    cleanupRecoveryPending: handle.cleanupRecoveryPending,
  });

  const server = createServer((request, response) => {
    void (async () => {
      const authorized = await verifyBearerToken(
        request.headers.authorization,
        payload.controlToken,
      );
      if (!authorized) {
        response.statusCode = 401;
        response.end();
        return;
      }
      if (request.method === 'GET' && request.url === '/status') {
        const body = json(200, status());
        response.statusCode = body.status;
        response.setHeader('content-type', 'application/json; charset=utf-8');
        response.end(body.body);
        return;
      }
      if (request.method === 'POST' && request.url === '/cancel') {
        const terminal =
          handle.state.status === 'succeeded' ||
          handle.state.status === 'failed' ||
          handle.state.status === 'aborted';
        if (terminal) {
          const body = json(200, status());
          response.statusCode = body.status;
          response.setHeader('content-type', 'application/json; charset=utf-8');
          response.end(body.body);
          return;
        }
        handle.abort();
        const body = json(202, { status: 'stop requested' });
        response.statusCode = body.status;
        response.setHeader('content-type', 'application/json; charset=utf-8');
        response.end(body.body);
        return;
      }
      response.statusCode = 404;
      response.end();
    })().catch(() => {
      if (!response.headersSent) response.statusCode = 500;
      if (!response.writableEnded) response.end();
    });
  });

  const baseRecord = {
    version: 1 as const,
    jobId: input.id,
    runId: input.runId,
    attempt: input.attempt,
    evidenceId: payload.evidenceId,
    repositoryName: input.repositoryName,
    pullRequestNumber: input.pullRequestNumber,
    baseSha: input.baseSha,
    headSha: input.headSha,
    claimDeadlineAt,
    socketPath: payload.socketPath,
    controlToken: payload.controlToken,
    pid: process.pid,
    workerVersion: payload.workerVersion,
  };
  const persist = (phase: HostedJobRecord['phase']) =>
    writeHostedJobRecord(payload.recordPath, {
      ...baseRecord,
      phase,
      state: toHostedJobState(handle.state),
      cleanupRecoveryPending: handle.cleanupRecoveryPending,
    });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(payload.socketPath, () => resolve());
  });
  await chmod(payload.socketPath, 0o600);
  ready = true;
  await persist('ready');

  const runtime = createRunnerRuntime({
    log: {
      record: (event) => {
        console.error(JSON.stringify(event));
      },
    },
  });
  const executor = runtime.createExecutor({
    retire: () => undefined,
    scheduleCleanupRecovery: () => undefined,
    requestNextJob: () => undefined,
  });

  let shuttingDown = false;
  const requestShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    handle.abort();
    const timer = setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS);
    timer.unref?.();
  };
  process.on('SIGTERM', requestShutdown);
  process.on('SIGINT', requestShutdown);

  try {
    await executor.execute(input, handle);
  } finally {
    ready = false;
    await persist('terminal').catch(() => undefined);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 250).unref?.();
    });
  }
  process.exit(0);
};

await runHostedJobWorker();
