import { createHash, randomUUID } from 'node:crypto';
import { spawn as spawnProcess, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { finished } from 'node:stream/promises';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { Option, Schema } from 'effect';
import {
  HostedJobRecord,
  HostedWorkerStatus,
  toHostedJobState,
  type HostedJobProbe,
  type JobHost,
} from './hosted-job.js';

const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const CONTROL_REQUEST_TIMEOUT_MS = 2_000;
const START_READY_TIMEOUT_MS = 30_000;

/**
 * Runtime directory for hosted-job records and Unix sockets. It must be short
 * enough for a Unix socket path and private to the service account. systemd
 * supplies XDG_RUNTIME_DIR for both system and user services.
 */
export const defaultRunnerRuntimeDir = (instanceRoot: string): string => {
  const configured = process.env.RUNNER_RUNTIME_DIR?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  // Two Runners can share one service account. Derive the directory from the
  // instance-specific evidence root so neither discovers the other's workers.
  const instanceKey = createHash('sha256').update(instanceRoot).digest('hex').slice(0, 12);
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdg !== undefined && xdg.length > 0) return join(xdg, `compte-rendu-${instanceKey}`);
  // A system service often has no XDG_RUNTIME_DIR. Keep the fallback inside a
  // service-user-owned state directory instead of a predictable shared /tmp
  // path that another local account could pre-create.
  const stateHome =
    process.env.XDG_STATE_HOME?.trim() ||
    join(process.env.HOME?.trim() || homedir(), '.local', 'state');
  return join(stateHome, 'compte-rendu', 'run', instanceKey);
};

const jobKey = (jobId: string) => createHash('sha256').update(jobId).digest('hex').slice(0, 24);

export const hostedJobPaths = (runtimeDir: string, jobId: string) => {
  const key = jobKey(jobId);
  return {
    recordPath: join(runtimeDir, `job-${key}.json`),
    socketPath: join(runtimeDir, `job-${key}.sock`),
  };
};

export const writeHostedJobRecord = async (
  recordPath: string,
  record: HostedJobRecord,
): Promise<void> => {
  const temporary = `${recordPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
    await rename(temporary, recordPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
};

export const readHostedJobRecord = async (
  recordPath: string,
): Promise<HostedJobRecord | undefined> => {
  try {
    const text = await readFile(recordPath, 'utf8');
    if (text.length > MAX_CONTROL_BODY_BYTES) return undefined;
    return Option.getOrUndefined(
      Schema.decodeUnknownOption(Schema.fromJsonString(HostedJobRecord))(text),
    );
  } catch {
    return undefined;
  }
};

const processAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

type SocketResponse = {
  readonly status: number;
  readonly body?: string;
};

const socketRequest = (
  socketPath: string,
  path: string,
  method: 'GET' | 'POST',
  controlToken: string,
  timeoutMs: number,
): Promise<SocketResponse> =>
  new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path,
        method,
        headers: { authorization: `Bearer ${controlToken}` },
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= MAX_CONTROL_BODY_BYTES) chunks.push(chunk);
          else response.destroy(new Error('control response too large'));
        });
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            body:
              size <= MAX_CONTROL_BODY_BYTES ? Buffer.concat(chunks).toString('utf8') : undefined,
          }),
        );
        response.on('error', () => resolve({ status: response.statusCode ?? 0 }));
      },
    );
    request.on('timeout', () => request.destroy(new Error('control timeout')));
    request.on('error', reject);
    request.end();
  });

const decodeStatus = (body: string | undefined) =>
  body === undefined
    ? undefined
    : Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(HostedWorkerStatus))(body),
      );

const mergeLiveRecord = (
  record: HostedJobRecord,
  status: ReturnType<typeof decodeStatus>,
): HostedJobRecord | undefined => {
  if (status === undefined) return undefined;
  if (
    status.jobId !== record.jobId ||
    status.runId !== record.runId ||
    status.attempt !== record.attempt
  ) {
    return undefined;
  }
  return {
    ...record,
    phase:
      status.state.status === 'queued' || status.state.status === 'running' ? 'ready' : 'terminal',
    state: status.state,
    cleanupRecoveryPending: status.cleanupRecoveryPending,
  };
};

export interface DetachedJobHostOptions {
  readonly runtimeDir?: string;
  /** Instance-unique base used to derive the runtime directory when unset. */
  readonly instanceRoot: string;
  readonly workerEntry: string;
  readonly nodePath?: string;
  readonly workerVersion?: string;
  readonly spawn?: typeof spawnProcess;
  readonly cwd?: string;
  readonly startReadyTimeoutMs?: number;
  readonly controlTimeoutMs?: number;
}

/**
 * One detached Node worker per job. The resident Runner hands the immutable job
 * input over a one-shot stdin pipe and discovers the worker through a private
 * record plus a Unix-socket status/cancel endpoint. Workers are detached so a
 * resident restart does not terminate an in-flight review; the systemd unit
 * uses KillMode=process for an ordinary replacement.
 */
export const createDetachedJobHost = (options: DetachedJobHostOptions): JobHost => {
  const runtimeDir = options.runtimeDir ?? defaultRunnerRuntimeDir(options.instanceRoot);
  const nodePath = options.nodePath ?? process.execPath;
  const workerVersion =
    options.workerVersion?.trim() || process.env.RUNNER_RELEASE_ID?.trim() || 'dev';
  const spawn = options.spawn ?? spawnProcess;
  const startReadyTimeoutMs = options.startReadyTimeoutMs ?? START_READY_TIMEOUT_MS;
  const controlTimeoutMs = options.controlTimeoutMs ?? CONTROL_REQUEST_TIMEOUT_MS;
  let directoryReady: Promise<void> | undefined;

  const ensureDirectory = () => {
    directoryReady ??= (async () => {
      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      const info = await lstat(runtimeDir);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new Error('RUNNER_RUNTIME_DIR must be a real directory, not a symbolic link');
      }
      if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
        throw new Error('RUNNER_RUNTIME_DIR must be owned by the Runner service account');
      }
      await chmod(runtimeDir, 0o700);
      const probeSocket = hostedJobPaths(runtimeDir, 'x'.repeat(64)).socketPath;
      if (Buffer.byteLength(probeSocket) > 100) {
        throw new Error(
          'RUNNER_RUNTIME_DIR is too long for a Unix socket path; configure a shorter absolute directory',
        );
      }
    })().catch((error: unknown) => {
      directoryReady = undefined;
      throw error;
    });
    return directoryReady;
  };

  const assertOwnedSocketPath = (socketPath: string) => {
    const resolvedRuntime = resolve(runtimeDir);
    const resolvedSocket = resolve(socketPath);
    const within = relative(resolvedRuntime, resolvedSocket);
    if (
      within.length === 0 ||
      within.startsWith('..') ||
      resolve(dirname(resolvedSocket)) !== resolvedRuntime
    ) {
      throw new Error('hosted job socket path is outside RUNNER_RUNTIME_DIR');
    }
  };

  const readPersistedRecord = async (
    record: HostedJobRecord,
  ): Promise<HostedJobRecord | undefined> => {
    const persisted = await readHostedJobRecord(
      hostedJobPaths(runtimeDir, record.jobId).recordPath,
    );
    if (
      persisted === undefined ||
      persisted.jobId !== record.jobId ||
      persisted.runId !== record.runId ||
      persisted.attempt !== record.attempt
    )
      return undefined;
    return persisted;
  };

  const probeRecord = async (record: HostedJobRecord): Promise<HostedJobProbe> => {
    const alive = processAlive(record.pid);
    if (record.phase === 'terminal') {
      return { record, reachable: false, processAlive: alive, ready: false };
    }
    const unreachable = async (): Promise<HostedJobProbe> => {
      // A worker writes its terminal record immediately before exiting. If the
      // socket closes between two polls, the in-memory record is stale; always
      // re-read the durable record before treating a dead pid as a lost job.
      const persisted = await readPersistedRecord(record);
      const current = persisted ?? record;
      return {
        record: current,
        reachable: false,
        processAlive: processAlive(current.pid),
        ready: false,
      };
    };
    try {
      assertOwnedSocketPath(record.socketPath);
      const response = await socketRequest(
        record.socketPath,
        '/status',
        'GET',
        record.controlToken,
        controlTimeoutMs,
      );
      const live = response.status === 200 ? decodeStatus(response.body) : undefined;
      const merged = mergeLiveRecord(record, live);
      if (merged === undefined || live === undefined) return unreachable();
      return { record: merged, reachable: true, processAlive: alive, ready: live.ready };
    } catch {
      return unreachable();
    }
  };

  const removeOwnedSocket = async (socketPath: string) => {
    await rm(socketPath, { force: true }).catch(() => undefined);
  };

  const removeOwnedRecord = async (recordPath: string) => {
    // Only a record this attempt wrote may be unlinked. Never recurse: a
    // pre-existing directory at this path belongs to someone else.
    await rm(recordPath, { force: true }).catch(() => undefined);
  };

  const deliverInput = async (child: ChildProcess, payload: unknown): Promise<void> => {
    const stdin = child.stdin;
    if (stdin === null) throw new Error('hosted job worker has no stdin');
    const written = finished(stdin, { cleanup: true });
    stdin.end(JSON.stringify(payload));
    await written;
  };

  const waitForReady = async (
    record: HostedJobRecord,
    exitState: { exited: boolean; error: Error | undefined },
  ) => {
    const deadline = Date.now() + startReadyTimeoutMs;
    while (Date.now() < deadline) {
      if (exitState.error !== undefined) throw exitState.error;
      const probe = await probeRecord(record);
      if (probe.record.phase === 'terminal') return probe.record;
      if (probe.reachable && probe.ready) return probe.record;
      if (exitState.exited && !probe.processAlive)
        throw new Error('hosted job worker exited before ready');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (exitState.error !== undefined) throw exitState.error;
    throw new Error('hosted job worker did not become ready');
  };

  const start: JobHost['start'] = async (input, handle) => {
    await ensureDirectory();
    const { recordPath, socketPath } = hostedJobPaths(runtimeDir, input.id);
    await rm(socketPath, { force: true });
    const child = spawn(nodePath, [options.workerEntry], {
      detached: true,
      stdio: ['pipe', 'ignore', 'inherit'],
      env: process.env,
      cwd: options.cwd ?? process.cwd(),
    });
    const exitState = { exited: false, error: undefined as Error | undefined };
    // Register both listeners before any await so an immediate spawn failure or
    // exit cannot surface as an unhandled error and take down the listener.
    child.once('error', (error) => {
      exitState.error = error;
    });
    child.once('exit', () => {
      exitState.exited = true;
    });
    child.stdin?.on('error', () => undefined);
    if (child.pid === undefined) {
      child.stdin?.destroy();
      throw new Error('hosted job worker did not start');
    }
    const record: HostedJobRecord = {
      version: 1,
      jobId: input.id,
      runId: input.runId,
      attempt: input.attempt,
      evidenceId: handle.state.evidence.id,
      repositoryName: input.repositoryName,
      pullRequestNumber: input.pullRequestNumber,
      baseSha: input.baseSha,
      headSha: input.headSha,
      claimDeadlineAt: handle.claimDeadlineAt,
      phase: 'starting',
      socketPath,
      controlToken: randomUUID(),
      pid: child.pid,
      workerVersion,
      state: toHostedJobState(handle.state),
      cleanupRecoveryPending: false,
    };
    let recordWritten = false;
    try {
      await writeHostedJobRecord(recordPath, record);
      recordWritten = true;
      await deliverInput(child, {
        version: 1,
        recordPath,
        socketPath,
        controlToken: record.controlToken,
        workerVersion,
        evidenceId: record.evidenceId,
        abortRequested: handle.abortRequested,
        input,
      });
    } catch (error) {
      // The worker cannot have received a complete job without a successful
      // record write and stdin finish. Close the pipe, stop this unstarted
      // process and remove only this attempt's record/socket.
      child.stdin?.destroy();
      try {
        child.kill('SIGKILL');
      } catch {
        // The process may already have exited.
      }
      await removeOwnedSocket(socketPath);
      if (recordWritten) await removeOwnedRecord(recordPath);
      throw error;
    }
    child.unref();
    try {
      return await waitForReady(record, exitState);
    } catch (error) {
      if (exitState.exited || !processAlive(child.pid)) {
        await removeOwnedSocket(socketPath);
        if (recordWritten) await removeOwnedRecord(recordPath);
      }
      throw error;
    }
  };

  const discover: JobHost['discover'] = async () => {
    await ensureDirectory();
    let entries: string[];
    // A failed inventory is not an empty inventory: the caller must keep the
    // claim loop closed rather than assuming no slots are in use.
    entries = await readdir(runtimeDir);
    const records: HostedJobRecord[] = [];
    let unresolved = 0;
    for (const entry of entries) {
      if (!entry.startsWith('job-') || !entry.endsWith('.json')) continue;
      const record = await readHostedJobRecord(join(runtimeDir, entry));
      if (record === undefined) {
        unresolved += 1;
        continue;
      }
      records.push(record);
    }
    return { records, unresolved };
  };

  const cancel: JobHost['cancel'] = async (record) => {
    if (record.phase === 'terminal') {
      return record.state.status === 'aborted' && record.state.sandbox.cleanup === 'destroyed'
        ? 'confirmed'
        : 'pending';
    }
    try {
      assertOwnedSocketPath(record.socketPath);
      const response = await socketRequest(
        record.socketPath,
        '/cancel',
        'POST',
        record.controlToken,
        controlTimeoutMs,
      );
      if (response.status === 200) {
        const live = decodeStatus(response.body);
        return live !== undefined &&
          live.jobId === record.jobId &&
          live.attempt === record.attempt &&
          live.state.status === 'aborted' &&
          live.state.sandbox.cleanup === 'destroyed'
          ? 'confirmed'
          : 'pending';
      }
      return response.status === 202 ? 'pending' : 'unreachable';
    } catch {
      return 'unreachable';
    }
  };

  const remove: JobHost['remove'] = async (record) => {
    assertOwnedSocketPath(record.socketPath);
    const { recordPath } = hostedJobPaths(runtimeDir, record.jobId);
    await rm(record.socketPath, { force: true });
    await rm(recordPath, { force: true });
  };

  return { survivesRestart: true, start, discover, probe: probeRecord, cancel, remove };
};
