import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { RunnerJobResponse } from '../packages/contracts/src';
import {
  createDetachedJobHost,
  defaultRunnerRuntimeDir,
  hostedJobPaths,
  writeHostedJobRecord,
} from '../apps/runner/src/detached-job-host';
import type { HostedJobRecord } from '../apps/runner/src/hosted-job';
import { toHostedJobState } from '../apps/runner/src/hosted-job';
import { createJobHandle } from '../apps/runner/src/job-registry';
import type { JobExecutionInput } from '../apps/runner/src/execution-job';
import { runnerJobFields } from './support/runner-harness';

const baseSha = '1'.repeat(40);
const headSha = '2'.repeat(40);

const state = (id: string, status: RunnerJobResponse['status']): RunnerJobResponse => ({
  id,
  runId: `run-${id}`,
  attempt: 1,
  evidenceId: '11111111-1111-4111-8111-111111111111',
  evidence: { id: '11111111-1111-4111-8111-111111111111', status: 'pending' },
  status,
  stage: status === 'failed' ? 'cleanup' : 'agent',
  sandbox: { cleanup: status === 'failed' ? 'failed' : 'pending' },
});

const recordFor = (runtimeDir: string, id: string): HostedJobRecord => ({
  version: 1,
  jobId: id,
  runId: `run-${id}`,
  attempt: 1,
  evidenceId: '11111111-1111-4111-8111-111111111111',
  repositoryName: 'acme/reviewed',
  pullRequestNumber: 42,
  baseSha,
  headSha,
  claimDeadlineAt: Date.now() + 90 * 60 * 1000,
  phase: 'ready',
  socketPath: hostedJobPaths(runtimeDir, id).socketPath,
  controlToken: 'control-token',
  pid: 2_000_000_000,
  workerVersion: 'release-under-test',
  state: state(id, 'running'),
  cleanupRecoveryPending: false,
});

const jobInputFor = (id: string): JobExecutionInput => ({
  ...runnerJobFields,
  id,
  runId: `run-${id}`,
  attempt: 1,
  repositoryUrl: 'https://github.com/acme/reviewed.git',
  baseSha,
  headSha,
  claimDeadlineAt: Date.now() + 60_000,
});

const jobHandleFor = (input: JobExecutionInput, evidenceId: string) =>
  createJobHandle({
    id: input.id,
    runId: input.runId,
    attempt: input.attempt,
    repositoryName: input.repositoryName,
    pullRequestNumber: input.pullRequestNumber,
    baseSha: input.baseSha,
    headSha: input.headSha,
    admissionKey: input.id,
    claimDeadlineAt: input.claimDeadlineAt!,
    state: {
      id: input.id,
      runId: input.runId,
      attempt: input.attempt,
      evidenceId,
      evidence: { id: evidenceId, status: 'pending' },
      status: 'queued',
      stage: 'admission',
      sandbox: { cleanup: 'pending' },
    },
    abortRequested: false,
  });

describe('detached hosted job runtime records', () => {
  it('spawns a detached worker, hands input over stdin, and controls it through its socket', async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), 'cr-detached-spawn-'));
    const id = 'detached-spawn-job';
    const evidenceId = '22222222-2222-4222-8222-222222222222';
    const workerEntry = fileURLToPath(
      new URL('./fixtures/hosted-worker-fixture.mjs', import.meta.url),
    );
    const host = createDetachedJobHost({
      runtimeDir,
      instanceRoot: runtimeDir,
      workerEntry,
      controlTimeoutMs: 500,
      startReadyTimeoutMs: 5_000,
    });
    const input = {
      ...runnerJobFields,
      id,
      runId: `run-${id}`,
      attempt: 1,
      repositoryUrl: 'https://github.com/acme/reviewed.git',
      baseSha,
      headSha,
      claimDeadlineAt: Date.now() + 60_000,
    } as JobExecutionInput;
    const handle = createJobHandle({
      id,
      runId: input.runId,
      attempt: 1,
      repositoryName: input.repositoryName,
      pullRequestNumber: input.pullRequestNumber,
      baseSha,
      headSha,
      admissionKey: id,
      claimDeadlineAt: input.claimDeadlineAt!,
      state: {
        id,
        runId: input.runId,
        attempt: 1,
        evidenceId,
        evidence: { id: evidenceId, status: 'pending' },
        status: 'queued',
        stage: 'admission',
        sandbox: { cleanup: 'pending' },
      },
      abortRequested: false,
    });
    let started: HostedJobRecord | undefined;
    try {
      const readyRecord = await host.start(input, handle);
      if (readyRecord === undefined) throw new Error('worker did not start');
      started = readyRecord;
      expect(readyRecord).toMatchObject({ phase: 'ready', jobId: id });
      await expect(host.probe(readyRecord)).resolves.toMatchObject({
        reachable: true,
        ready: true,
        record: { state: { status: 'running' } },
      });
      await expect(host.cancel(readyRecord)).resolves.toBe('pending');
      await vi.waitFor(
        async () => {
          const probe = await host.probe(readyRecord);
          expect(probe.record.phase).toBe('terminal');
          expect(probe.record.state).toMatchObject({
            status: 'aborted',
            sandbox: { cleanup: 'destroyed' },
          });
        },
        { timeout: 5_000 },
      );
      await host.remove(readyRecord);
    } finally {
      if (started !== undefined) {
        try {
          process.kill(started.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      await rm(runtimeDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('treats a blank worker version as unset', async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), 'cr-detached-version-'));
    const host = createDetachedJobHost({
      runtimeDir,
      instanceRoot: runtimeDir,
      workerEntry: fileURLToPath(new URL('./fixtures/hosted-worker-fixture.mjs', import.meta.url)),
      workerVersion: '   ',
      controlTimeoutMs: 500,
      startReadyTimeoutMs: 5_000,
    });
    const input = jobInputFor('blank-version-job');
    let started: HostedJobRecord | undefined;
    try {
      const readyRecord = await host.start(
        input,
        jobHandleFor(input, '33333333-3333-4333-8333-333333333333'),
      );
      if (readyRecord === undefined) throw new Error('worker did not start');
      started = readyRecord;
      expect(readyRecord.workerVersion).toBe('dev');
    } finally {
      if (started !== undefined) {
        try {
          process.kill(started.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      await rm(runtimeDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('survives workers that cannot start or exit early without leaving stale records', async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), 'cr-detached-broken-'));
    const exitWorker = fileURLToPath(
      new URL('./fixtures/hosted-worker-exit-fixture.mjs', import.meta.url),
    );
    const normalWorker = fileURLToPath(
      new URL('./fixtures/hosted-worker-fixture.mjs', import.meta.url),
    );
    try {
      for (const [id, workerEntry, nodePath] of [
        ['early-exit-job', exitWorker, undefined],
        ['missing-node-job', normalWorker, join(runtimeDir, 'missing-node')],
      ] as const) {
        const host = createDetachedJobHost({
          runtimeDir,
          instanceRoot: runtimeDir,
          workerEntry,
          ...(nodePath === undefined ? {} : { nodePath }),
          controlTimeoutMs: 100,
          startReadyTimeoutMs: 1_000,
        });
        const input = jobInputFor(id);
        await expect(
          host.start(input, jobHandleFor(input, '44444444-4444-4444-8444-444444444444')),
        ).rejects.toThrow();
        expect(await readdir(runtimeDir)).toEqual([]);
        await expect(host.discover()).resolves.toMatchObject({ records: [], unresolved: 0 });
      }
    } finally {
      await rm(runtimeDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('keeps a pre-existing path and the host usable when the record write fails', async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), 'cr-detached-write-failure-'));
    const failedId = 'write-failure-job';
    const recordPath = hostedJobPaths(runtimeDir, failedId).recordPath;
    await mkdir(recordPath);
    await writeFile(join(recordPath, 'sentinel'), 'keep', 'utf8');
    const host = createDetachedJobHost({
      runtimeDir,
      instanceRoot: runtimeDir,
      workerEntry: fileURLToPath(new URL('./fixtures/hosted-worker-fixture.mjs', import.meta.url)),
      controlTimeoutMs: 500,
      startReadyTimeoutMs: 5_000,
    });
    let started: HostedJobRecord | undefined;
    try {
      const failedInput = jobInputFor(failedId);
      await expect(
        host.start(failedInput, jobHandleFor(failedInput, '55555555-5555-4555-8555-555555555555')),
      ).rejects.toThrow();
      await expect(readFile(join(recordPath, 'sentinel'), 'utf8')).resolves.toBe('keep');
      await expect(access(hostedJobPaths(runtimeDir, failedId).socketPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });

      const nextInput = jobInputFor('write-failure-next-job');
      const readyRecord = await host.start(
        nextInput,
        jobHandleFor(nextInput, '66666666-6666-4666-8666-666666666666'),
      );
      if (readyRecord === undefined) throw new Error('worker did not start');
      started = readyRecord;
      expect(readyRecord.phase).toBe('ready');
      await expect(host.cancel(readyRecord)).resolves.toBe('pending');
      await vi.waitFor(
        async () => {
          expect((await host.probe(readyRecord)).record.phase).toBe('terminal');
        },
        { timeout: 5_000 },
      );
      await host.remove(readyRecord);
    } finally {
      if (started !== undefined) {
        try {
          process.kill(started.pid, 'SIGKILL');
        } catch {
          // Already exited.
        }
      }
      await rm(runtimeDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('keeps the review body out of the inter-process status record', () => {
    const hosted = toHostedJobState({
      ...state('large-review-job', 'succeeded'),
      result: {
        version: 2,
        decision: 'comment',
        markdown: 'x'.repeat(200_000),
      },
    });
    expect(hosted).not.toHaveProperty('result');
    expect(JSON.stringify(hosted).length).toBeLessThan(4_096);
  });

  it('re-reads the durable terminal record when the worker socket has gone', async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), 'cr-detached-record-'));
    try {
      const id = 'detached-terminal-record';
      const record = recordFor(runtimeDir, id);
      const { recordPath } = hostedJobPaths(runtimeDir, id);
      await writeHostedJobRecord(recordPath, record);
      const host = createDetachedJobHost({
        runtimeDir,
        instanceRoot: runtimeDir,
        workerEntry: '/bin/false',
        controlTimeoutMs: 50,
      });
      const discovery = await host.discover();
      expect(discovery).toMatchObject({ unresolved: 0 });
      expect(discovery.records).toHaveLength(1);

      await writeHostedJobRecord(recordPath, {
        ...record,
        phase: 'terminal',
        state: { ...state(id, 'failed'), sandbox: { cleanup: 'failed' } },
        cleanupRecoveryPending: true,
      });
      const probe = await host.probe(discovery.records[0]!);
      expect(probe.reachable).toBe(false);
      expect(probe.record.phase).toBe('terminal');
      expect(probe.record.state).toMatchObject({
        status: 'failed',
        sandbox: { cleanup: 'failed' },
      });
      expect(probe.record.cleanupRecoveryPending).toBe(true);

      await host.remove(probe.record);
      await expect(readFile(recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(runtimeDir, { recursive: true, force: true });
    }
  });

  it('rejects a symbolic-link runtime directory', async () => {
    const target = await mkdtemp(join(tmpdir(), 'cr-detached-target-'));
    const link = join(tmpdir(), `cr-detached-link-${randomUUID()}`);
    await symlink(target, link, 'dir');
    try {
      const host = createDetachedJobHost({
        runtimeDir: link,
        instanceRoot: link,
        workerEntry: '/bin/false',
      });
      await expect(host.discover()).rejects.toThrow(/symbolic link/);

      await rm(link, { force: true });
      await mkdir(link, { recursive: true, mode: 0o700 });

      await expect(host.discover()).resolves.toMatchObject({ records: [], unresolved: 0 });
    } finally {
      await rm(link, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    }
  });

  it('derives a different default directory for two instance roots', () => {
    expect(defaultRunnerRuntimeDir('/srv/instances/alpha/evidence')).not.toBe(
      defaultRunnerRuntimeDir('/srv/instances/beta/evidence'),
    );
  });

  it('refuses to remove a socket path outside the runtime directory', async () => {
    const runtimeDir = await mkdtemp(join(tmpdir(), 'cr-detached-contain-'));
    try {
      const record = recordFor(runtimeDir, 'detached-contain');
      const host = createDetachedJobHost({
        runtimeDir,
        instanceRoot: runtimeDir,
        workerEntry: '/bin/false',
      });
      await expect(
        host.remove({ ...record, socketPath: '/tmp/not-this-runtime.sock' }),
      ).rejects.toThrow(/outside RUNNER_RUNTIME_DIR/);
    } finally {
      await rm(runtimeDir, { recursive: true, force: true });
    }
  });
});
