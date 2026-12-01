import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { archiveEvidence, redactEvidenceTextFiles } from '../apps/runner/src/evidence-store';
import { runSandboxStage } from '../apps/runner/src/agent-runner';
import type { ExecutionJob } from '../apps/runner/src/execution-job';
import type {
  JobSandbox,
  RunnerProcessResult,
  SandboxExecPort,
} from '../apps/runner/src/sandbox-runtime';

const ok: RunnerProcessResult = {
  exitCode: 0,
  stdout: '',
  timedOut: false,
  truncated: false,
};

describe('evidence archival', () => {
  it('publishes discovered session ids before a later archive failure', async () => {
    const evidencePath = await mkdtemp(join(tmpdir(), 'cr-archive-partial-'));
    const rootSessionIds: string[] = [];
    const childSessionIds: string[] = [];
    const sandbox = {
      metadata: { evidenceRoot: '/sandbox/evidence' },
      exec: async (args: readonly string[]) =>
        args.includes('session') && args.includes('list')
          ? { ...ok, stdout: '[{"id":"root-session"}]' }
          : ok,
      copyOut: async (source: string, destination: string) => {
        if (source.includes('opencode-export-root-session.json')) {
          await writeFile(destination, JSON.stringify({ info: { id: 'root-session' } }));
          return ok;
        }
        throw new Error('archive copy failed');
      },
    } as unknown as JobSandbox;
    const archivePort: SandboxExecPort = { run: async () => ok };
    try {
      await expect(
        archiveEvidence({
          evidencePath,
          sandbox,
          archivePort,
          agent: undefined,
          primarySessionId: 'root-session',
          multiSelection: undefined,
          rootSessionIds,
          childSessionIds,
        }),
      ).rejects.toThrow();
      expect(rootSessionIds).toEqual(['root-session']);
      expect(childSessionIds).toEqual([]);
    } finally {
      await rm(evidencePath, { recursive: true, force: true });
    }
  });

  it('archives every root session and enumerates children from the primary session', async () => {
    const evidencePath = await mkdtemp(join(tmpdir(), 'cr-archive-multi-root-'));
    await writeFile(join(evidencePath, 'opencode.jsonl'), '{}\n');
    await writeFile(join(evidencePath, 'opencode.stderr'), '');
    const roots = ['secondary-root', 'primary-root'];
    const sandbox = {
      metadata: { evidenceRoot: '/sandbox/evidence' },
      exec: async (args: readonly string[]) => {
        if (args.includes('session') && args.includes('list'))
          return { ...ok, stdout: JSON.stringify(roots.map((id) => ({ id }))) };
        if (args.includes('session.list'))
          return {
            ...ok,
            stdout: JSON.stringify({
              data: [
                {
                  id: 'child-a',
                  parentID: 'primary-root',
                  agent: 'reviewer-0',
                  outcome: 'succeeded',
                },
              ],
              cursor: { next: null },
            }),
          };
        return ok;
      },
      copyOut: async (source: string, destination: string) => {
        const exportId = /opencode-export-([A-Za-z0-9._:-]+)\.json$/.exec(source)?.[1];
        if (exportId !== undefined) {
          await writeFile(destination, JSON.stringify({ info: { id: exportId }, messages: [] }));
          return ok;
        }
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, 'opencode.db'), 'db');
        await writeFile(join(destination, 'review.log'), 'log');
        return ok;
      },
    } as unknown as JobSandbox;
    const archivePort: SandboxExecPort = { run: async () => ok };
    const rootSessionIds: string[] = [];
    const childSessionIds: string[] = [];
    try {
      const archived = await archiveEvidence({
        evidencePath,
        sandbox,
        archivePort,
        agent: undefined,
        primarySessionId: 'primary-root',
        multiSelection: { reviewers: ['reviewer-0'], synthesis: 'reviewer-0' },
        rootSessionIds,
        childSessionIds,
      });
      expect(archived).toMatchObject({ complete: true, terminal: false });
      expect(rootSessionIds).toEqual(roots);
      expect(childSessionIds).toEqual(['child-a']);
      expect(
        JSON.parse(await readFile(join(evidencePath, 'opencode-session-list.json'), 'utf8')),
      ).toEqual(roots.map((id) => ({ id })));
    } finally {
      await rm(evidencePath, { recursive: true, force: true });
    }
  });

  it('redacts partial child exports that never entered the successful session list', async () => {
    const evidencePath = await mkdtemp(join(tmpdir(), 'cr-archive-partial-child-'));
    const partial = join(evidencePath, 'opencode-export-child-partial.json');
    await writeFile(partial, '{"text":"read token grant-secret"}');
    try {
      expect(await redactEvidenceTextFiles(evidencePath, ['grant-secret'])).toBe(true);
      expect(await readFile(partial, 'utf8')).toBe('{"text":"read token [redacted]"}');
    } finally {
      await rm(evidencePath, { recursive: true, force: true });
    }
  });

  it('runs an additional stage with its own log files and session record', async () => {
    const evidencePath = await mkdtemp(join(tmpdir(), 'cr-archive-stage-'));
    const job = {
      abortRequested: false,
      deadlineAt: Date.now() + 60_000,
      stageRuns: [],
    } as unknown as ExecutionJob;
    const sandbox = {
      exec: async (
        args: readonly string[],
        _port: SandboxExecPort,
        options: {
          readonly stdoutFilePath?: string;
          readonly stderrFilePath?: string;
          readonly timeoutMs?: number;
        } = {},
      ) => {
        expect(args).toEqual(
          expect.arrayContaining(['--agent', 'architect', '--model', 'compte-rendu/architect']),
        );
        expect(options.timeoutMs).toBeLessThanOrEqual(60_000);
        await writeFile(options.stdoutFilePath!, '{"sessionID":"stage-session"}\n');
        await writeFile(options.stderrFilePath!, 'stage stderr\n');
        return {
          ...ok,
          stdout: '{"sessionID":"stage-session"}',
          stderr: 'stage stderr\n',
        };
      },
    } as unknown as JobSandbox;
    try {
      const stage = await runSandboxStage(job, {
        sandbox,
        port: { run: async () => ok },
        evidencePath,
        name: 'architect',
        agent: 'architect',
        model: 'compte-rendu/architect',
        prompt: 'disposition task',
      });

      expect(stage.sessionId).toBe('stage-session');
      expect(await readFile(join(evidencePath, 'stage-architect.jsonl'), 'utf8')).toBe(
        '{"sessionID":"stage-session"}\n',
      );
      expect(await readFile(join(evidencePath, 'stage-architect.stderr'), 'utf8')).toBe(
        'stage stderr\n',
      );
      expect(job.stageRuns).toEqual([
        {
          name: 'architect',
          agent: 'architect',
          model: 'compte-rendu/architect',
          sessionId: 'stage-session',
          jsonlFile: 'stage-architect.jsonl',
          stderrFile: 'stage-architect.stderr',
          status: 'succeeded',
          credentialObserved: false,
          stdout: '{"sessionID":"stage-session"}',
          stderr: 'stage stderr\n',
        },
      ]);
    } finally {
      await rm(evidencePath, { recursive: true, force: true });
    }
  });
});
