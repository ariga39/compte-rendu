import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RunnerJobResponse } from '../packages/contracts/src';
import { createRunner } from '../apps/runner/src/runner';
import type { HostedJobRecord, JobHost } from '../apps/runner/src/hosted-job';
import type { JobExecutionInput } from '../apps/runner/src/execution-job';
import {
  finalMarkdownJsonl,
  relayInferenceModelConfig,
  runAgentScenario,
  runnerJobFields,
  standardModelConfig,
} from './support/runner-harness';

const auth = { authorization: 'Bearer runner-test-token' };
const baseSha = '1'.repeat(40);
const headSha = '2'.repeat(40);

const runningState = (id: string, runId: string): RunnerJobResponse => ({
  id,
  runId,
  attempt: 1,
  evidenceId: '11111111-1111-4111-8111-111111111111',
  evidence: { id: '11111111-1111-4111-8111-111111111111', status: 'pending' },
  status: 'running',
  stage: 'agent',
  sandbox: { cleanup: 'pending' },
});

const hostedRecord = (input: {
  readonly id?: string;
  readonly runId?: string;
  readonly pullRequestNumber?: number;
  readonly deadline?: number;
  readonly phase?: HostedJobRecord['phase'];
  readonly state?: RunnerJobResponse;
  readonly cleanupRecoveryPending?: boolean;
  readonly evidenceId?: string;
}): HostedJobRecord => {
  const id = input.id ?? 'hosted-running-job';
  const runId = input.runId ?? `run-${id}`;
  const evidenceId = input.evidenceId ?? '11111111-1111-4111-8111-111111111111';
  const state = input.state ?? {
    ...runningState(id, runId),
    evidenceId,
    evidence: { id: evidenceId, status: 'pending' as const },
  };
  return {
    version: 1,
    jobId: id,
    runId,
    attempt: 1,
    evidenceId,
    repositoryName: 'acme/reviewed',
    pullRequestNumber: input.pullRequestNumber ?? 42,
    baseSha,
    headSha,
    claimDeadlineAt: input.deadline ?? Date.now() + 90 * 60 * 1000,
    phase: input.phase ?? 'ready',
    socketPath: `/run/user/1000/compte-rendu-test/job-${id}.sock`,
    controlToken: 'control-token',
    pid: 4242,
    workerVersion: 'old-release',
    state,
    cleanupRecoveryPending: input.cleanupRecoveryPending ?? false,
  };
};

const createFakeHost = (records: HostedJobRecord[] = []) => {
  const byId = new Map(records.map((record) => [record.jobId, record]));
  const removed: string[] = [];
  const cancelled: string[] = [];
  let discoveryError: Error | undefined;
  let probeError: Error | undefined;
  let unresolved = 0;
  let cancelOutcome: 'pending' | 'confirmed' | 'unreachable' = 'pending';
  let startError: Error | undefined;
  let startGate: Promise<void> | undefined;
  const started: JobExecutionInput[] = [];
  const host: JobHost = {
    survivesRestart: true,
    async start(input) {
      if (startError !== undefined) throw startError;
      started.push(input);
      await startGate;
      return byId.get(input.id);
    },
    async discover() {
      if (discoveryError !== undefined) throw discoveryError;
      return { records: [...byId.values()], unresolved };
    },
    async probe(record) {
      if (probeError !== undefined) throw probeError;
      const current = byId.get(record.jobId) ?? record;
      return {
        record: current,
        reachable: current.phase !== 'terminal',
        processAlive: current.phase !== 'terminal',
        ready: current.phase === 'ready',
      };
    },
    async cancel(record) {
      cancelled.push(record.jobId);
      const current = byId.get(record.jobId) ?? record;
      if (current.phase !== 'terminal') return cancelOutcome;
      return current.state.status === 'aborted' && current.state.sandbox.cleanup === 'destroyed'
        ? 'confirmed'
        : 'pending';
    },
    async remove(record) {
      removed.push(record.jobId);
      byId.delete(record.jobId);
    },
  };
  return {
    host,
    byId,
    removed,
    cancelled,
    started,
    setDiscoveryError(error: Error | undefined) {
      discoveryError = error;
    },
    setUnresolved(count: number) {
      unresolved = count;
    },
    setProbeError(error: Error | undefined) {
      probeError = error;
    },
    setCancelOutcome(outcome: 'pending' | 'confirmed' | 'unreachable') {
      cancelOutcome = outcome;
    },
    setStartError(error: Error | undefined) {
      startError = error;
    },
    setStartGate(gate: Promise<void>) {
      startGate = gate;
    },
  };
};

const maintenance = async (runner: ReturnType<typeof createRunner>) => {
  const response = await runner.handle(new Request('http://runner/maintenance', { headers: auth }));
  return (await response.json()) as {
    draining: boolean;
    upgradeable: boolean;
    drained: boolean;
    activeJobs: number;
    pendingHandoffs: number;
    cleanupBlockedJobs: number;
    discoveryBlocked: boolean;
  };
};

describe('Runner hosted job adoption', () => {
  it('adopts a live worker, keeps its slot, and marks drain as upgradeable', async () => {
    const fake = createFakeHost([hostedRecord({})]);
    let claims = 0;
    const runner = createRunner({
      authToken: 'runner-test-token',
      evidenceRoot: join(tmpdir(), 'cr-hosted-adoption'),
      claimUrl: 'https://ingress.test/runner-claim',
      claimFetch: async (_input, init) => {
        if (init?.method !== 'HEAD') claims += 1;
        return new Response(null, { status: 204 });
      },
      claimIntervalMs: 10,
      claimProbeIntervalMs: 1_000_000,
      concurrency: 1,
      jobHost: fake.host,
      modelConfig: standardModelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: async () => new Response(null, { status: 202 }),
    } as Parameters<typeof createRunner>[0]);
    try {
      await runner.ready;
      expect(await maintenance(runner)).toMatchObject({
        activeJobs: 1,
        pendingHandoffs: 0,
        discoveryBlocked: false,
      });

      const status = await runner.handle(
        new Request('http://runner/jobs/hosted-running-job', { headers: auth }),
      );
      expect(status.status).toBe(200);
      await expect(status.json()).resolves.toMatchObject({
        id: 'hosted-running-job',
        status: 'running',
        sandbox: { cleanup: 'pending' },
      });

      await runner.handle(
        new Request('http://runner/maintenance/drain', { method: 'POST', headers: auth }),
      );
      expect(await maintenance(runner)).toMatchObject({
        draining: true,
        upgradeable: true,
        drained: false,
        activeJobs: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(claims).toBe(0);
    } finally {
      await runner.close();
    }
  });

  it('forwards cancellation and only reports confirmed cleanup after destruction', async () => {
    const fake = createFakeHost([hostedRecord({})]);
    const runner = createRunner({
      authToken: 'runner-test-token',
      evidenceRoot: join(tmpdir(), 'cr-hosted-cancel'),
      claimUrl: '',
      jobHost: fake.host,
      modelConfig: standardModelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: async () => new Response(null, { status: 202 }),
    } as Parameters<typeof createRunner>[0]);
    try {
      await runner.ready;
      const pending = await runner.handle(
        new Request('http://runner/jobs/hosted-running-job', {
          method: 'DELETE',
          headers: { ...auth, 'x-compte-rendu-claim-deadline': String(Date.now() + 60_000) },
        }),
      );
      expect(pending.status).toBe(202);
      expect(fake.cancelled).toEqual(['hosted-running-job']);

      const record = fake.byId.get('hosted-running-job')!;
      fake.byId.set('hosted-running-job', {
        ...record,
        phase: 'terminal',
        state: {
          ...record.state,
          status: 'aborted',
          sandbox: { cleanup: 'destroyed' },
        },
      });
      const confirmed = await runner.handle(
        new Request('http://runner/jobs/hosted-running-job', {
          method: 'DELETE',
          headers: auth,
        }),
      );
      expect(confirmed.status).toBe(200);
      await expect(confirmed.json()).resolves.toMatchObject({
        status: 'aborted',
        sandbox: { cleanup: 'destroyed' },
      });
      expect(fake.removed).toContain('hosted-running-job');
    } finally {
      await runner.close();
    }
  });

  it('removes a normally completed hosted record instead of leaving it in inventory', async () => {
    const completed = hostedRecord({
      id: 'hosted-completed-job',
      phase: 'terminal',
      state: {
        ...runningState('hosted-completed-job', 'run-hosted-completed-job'),
        status: 'succeeded',
        stage: 'cleanup',
        sandbox: { cleanup: 'destroyed' },
      },
    });
    const fake = createFakeHost([completed]);
    const runner = createRunner({
      authToken: 'runner-test-token',
      evidenceRoot: join(tmpdir(), 'cr-hosted-completed'),
      claimUrl: '',
      jobHost: fake.host,
      modelConfig: standardModelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: async () => new Response(null, { status: 202 }),
    } as Parameters<typeof createRunner>[0]);
    try {
      await runner.ready;
      expect(await maintenance(runner)).toMatchObject({
        activeJobs: 0,
        cleanupBlockedJobs: 0,
      });
      expect(fake.removed).toEqual(['hosted-completed-job']);
      const status = await runner.handle(
        new Request('http://runner/jobs/hosted-completed-job', { headers: auth }),
      );
      expect(status.status).toBe(404);
    } finally {
      await runner.close();
    }
  });

  it('answers pending and forwards a stop received during the ready handoff', async () => {
    const id = 'hosted-handoff-job';
    const fake = createFakeHost([]);
    let releaseStart!: () => void;
    fake.setStartGate(
      new Promise<void>((resolve) => {
        releaseStart = resolve;
      }),
    );
    const job = {
      ...runnerJobFields,
      id,
      runId: `run-${id}`,
      attempt: 1,
      repositoryUrl: 'https://github.com/acme/reviewed.git',
      baseSha,
      headSha,
      reviewConfiguration: {
        revision: 1,
        selection: { reviewers: ['deepseek-review'], synthesis: 'deepseek-review' },
      },
    };
    let claims = 0;
    const runner = createRunner({
      authToken: 'runner-test-token',
      evidenceRoot: join(tmpdir(), 'cr-hosted-handoff'),
      claimUrl: 'https://ingress.test/runner-claim',
      claimFetch: async (_input, init) => {
        if (init?.method === 'HEAD') return new Response(null, { status: 204 });
        claims += 1;
        return claims === 1 ? Response.json(job) : new Response(null, { status: 204 });
      },
      claimIntervalMs: 10,
      concurrency: 1,
      jobHost: fake.host,
      modelConfig: standardModelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: async () => new Response(null, { status: 202 }),
      process: async () => ({ exitCode: 0, stdout: '', timedOut: false, truncated: false }),
    } as Parameters<typeof createRunner>[0]);
    try {
      await runner.ready;
      await vi.waitFor(() => expect(fake.started).toHaveLength(1), { timeout: 2_000 });
      const pending = await Promise.race([
        runner.handle(
          new Request(`http://runner/jobs/${id}`, {
            method: 'DELETE',
            headers: { ...auth, 'x-compte-rendu-claim-deadline': String(Date.now() + 60_000) },
          }),
        ),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 500)),
      ]);
      expect(pending).not.toBe('timeout');
      expect((pending as Response).status).toBe(202);

      fake.byId.set(id, hostedRecord({ id }));
      releaseStart();
      await vi.waitFor(() => expect(fake.cancelled).toContain(id), { timeout: 2_000 });
    } finally {
      releaseStart();
      await runner.close();
    }
  });

  it('does not release capacity or claims when discovery fails', async () => {
    const fake = createFakeHost([]);
    fake.setDiscoveryError(new Error('runtime directory unavailable'));
    let claims = 0;
    const runner = createRunner({
      authToken: 'runner-test-token',
      evidenceRoot: join(tmpdir(), 'cr-hosted-discovery-failure'),
      claimUrl: 'https://ingress.test/runner-claim',
      claimFetch: async (_input, init) => {
        if (init?.method !== 'HEAD') claims += 1;
        return new Response(null, { status: 204 });
      },
      claimIntervalMs: 10,
      concurrency: 3,
      jobHost: fake.host,
      process: async () => ({ exitCode: 0, stdout: '', timedOut: false, truncated: false }),
      modelConfig: standardModelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: async () => new Response(null, { status: 202 }),
    } as Parameters<typeof createRunner>[0]);
    try {
      await runner.ready;
      expect(await maintenance(runner)).toMatchObject({
        discoveryBlocked: true,
        drained: false,
      });
      await runner.handle(
        new Request('http://runner/maintenance/drain', { method: 'POST', headers: auth }),
      );
      expect(await maintenance(runner)).toMatchObject({
        draining: true,
        upgradeable: false,
        discoveryBlocked: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(claims).toBe(0);

      fake.setDiscoveryError(undefined);
      await vi.waitFor(
        async () => {
          expect(await maintenance(runner)).toMatchObject({ discoveryBlocked: false });
        },
        { timeout: 3_000 },
      );
      fake.setUnresolved(1);
      // A later unresolved record blocks a fresh Runner. Existing Runner keeps
      // its already-adopted capacity until the new inventory is rechecked.
      expect(await maintenance(runner)).toMatchObject({ discoveryBlocked: false });
      fake.setUnresolved(0);
      await runner.handle(
        new Request('http://runner/maintenance/resume', { method: 'POST', headers: auth }),
      );
      await vi.waitFor(() => expect(claims).toBeGreaterThan(0), { timeout: 3_000 });
    } finally {
      await runner.close();
    }
  });

  it('keeps claims closed when a runtime record cannot be read', async () => {
    const fake = createFakeHost([]);
    fake.setUnresolved(1);
    let claims = 0;
    const runner = createRunner({
      authToken: 'runner-test-token',
      evidenceRoot: join(tmpdir(), 'cr-hosted-unreadable-record'),
      claimUrl: 'https://ingress.test/runner-claim',
      claimFetch: async (_input, init) => {
        if (init?.method !== 'HEAD') claims += 1;
        return new Response(null, { status: 204 });
      },
      claimIntervalMs: 10,
      concurrency: 3,
      jobHost: fake.host,
      process: async () => ({ exitCode: 0, stdout: '', timedOut: false, truncated: false }),
      modelConfig: standardModelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: async () => new Response(null, { status: 202 }),
    } as Parameters<typeof createRunner>[0]);
    try {
      await runner.ready;
      expect(await maintenance(runner)).toMatchObject({ discoveryBlocked: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(claims).toBe(0);
      fake.setUnresolved(0);
      await vi.waitFor(() => expect(claims).toBeGreaterThan(0), { timeout: 3_000 });
    } finally {
      await runner.close();
    }
  });

  it('keeps claims closed when a discovered worker cannot be probed', async () => {
    const fake = createFakeHost([hostedRecord({ id: 'unprobeable-job' })]);
    fake.setProbeError(new Error('control channel unavailable'));
    let claims = 0;
    const runner = createRunner({
      authToken: 'runner-test-token',
      evidenceRoot: join(tmpdir(), 'cr-hosted-unprobeable'),
      claimUrl: 'https://ingress.test/runner-claim',
      claimFetch: async (_input, init) => {
        if (init?.method !== 'HEAD') claims += 1;
        return new Response(null, { status: 204 });
      },
      claimIntervalMs: 10,
      concurrency: 3,
      jobHost: fake.host,
      process: async () => ({ exitCode: 0, stdout: '', timedOut: false, truncated: false }),
      modelConfig: standardModelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: async () => new Response(null, { status: 202 }),
    } as Parameters<typeof createRunner>[0]);
    try {
      await runner.ready;
      expect(await maintenance(runner)).toMatchObject({ discoveryBlocked: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(claims).toBe(0);
      fake.setProbeError(undefined);
      await vi.waitFor(() => expect(claims).toBeGreaterThan(0), { timeout: 3_000 });
    } finally {
      await runner.close();
    }
  });
});

describe('Runner hosted cleanup recovery', () => {
  it('recovers a terminal failed cleanup left by a departed worker after restart', async () => {
    const evidenceRoot = await mkdtemp(join(tmpdir(), 'cr-hosted-cleanup-'));
    try {
      const runId = 'run-hosted-cleanup';
      const scenario = await runAgentScenario({
        runId,
        output: finalMarkdownJsonl(),
        cleanupFailure: true,
        evidenceRoot,
      });
      expect(scenario.terminal).toMatchObject({
        status: 'failed',
        sandbox: { cleanup: 'failed' },
      });
      const evidenceId = scenario.terminal.evidenceId as string;
      const manifest = JSON.parse(
        await readFile(join(evidenceRoot, evidenceId, 'manifest.json'), 'utf8'),
      ) as { baseSha: string; headSha: string };
      const record = {
        ...hostedRecord({
          id: runnerJobFields.id,
          runId,
          phase: 'terminal',
          evidenceId,
          cleanupRecoveryPending: true,
          state: {
            ...scenario.terminal,
            status: 'failed',
            sandbox: { cleanup: 'failed' },
          },
        }),
        baseSha: manifest.baseSha,
        headSha: manifest.headSha,
      };
      const fake = createFakeHost([record]);
      const callbackRequests: Request[] = [];
      const ok = { exitCode: 0, stdout: '', timedOut: false, truncated: false };
      const runner = createRunner({
        authToken: 'runner-test-token',
        evidenceRoot,
        claimUrl: '',
        modelConfig: relayInferenceModelConfig(),
        callbackUrl: 'https://ingress.test/runner-callback',
        callbackToken: 'callback-token',
        claimIntervalMs: 10,
        callbackFetch: async (input, init) => {
          const request = new Request(input, init);
          if (new URL(request.url).pathname.startsWith('/runner-llm/'))
            return new Response(null, { status: 204 });
          callbackRequests.push(request);
          return new Response(null, { status: 202 });
        },
        process: async (_command, args) => {
          if (args[0] === 'ls' && args[1] === '-q') return { ...ok, stdout: '' };
          if (args[0] === 'policy' && args[1] === 'ls') return { ...ok, stdout: '{"rules":[]}' };
          if (args[0] === 'secret' && args[1] === 'ls')
            return { ...ok, stdout: '{"secrets":[],"custom_secrets":[]}' };
          if (args[0] === 'inspect')
            return { ...ok, exitCode: 1, stderr: `error: sandbox '${args[1]}' not found` };
          return ok;
        },
        jobHost: fake.host,
      } as Parameters<typeof createRunner>[0]);
      try {
        await runner.ready;
        expect(await maintenance(runner)).toMatchObject({
          activeJobs: 0,
          cleanupBlockedJobs: 1,
        });
        await vi.waitFor(
          async () => {
            expect(await maintenance(runner)).toMatchObject({ cleanupBlockedJobs: 0 });
          },
          { timeout: 5_000 },
        );
        expect(callbackRequests).toHaveLength(1);
        expect(fake.removed).toContain(runnerJobFields.id);
        await runner.handle(
          new Request('http://runner/maintenance/drain', { method: 'POST', headers: auth }),
        );
        await vi.waitFor(
          async () => {
            expect(await maintenance(runner)).toMatchObject({
              drained: true,
              activeJobs: 0,
              cleanupBlockedJobs: 0,
            });
          },
          { timeout: 5_000 },
        );
      } finally {
        await runner.close();
      }
    } finally {
      await rm(evidenceRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
