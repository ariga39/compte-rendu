import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerProgressReport, RunnerProgressSnapshot } from '../packages/contracts/src';
import { describe, expect, it } from 'vitest';
import {
  createRelayControl,
  createRunner,
  relayInferenceModelConfig,
  routeRelayControl,
  runnerJobFields,
  sharedEvidenceRoot,
  sessionExportJson,
} from './support/runner-harness';

const baseSha = '1111111111111111111111111111111111111111';
const headSha = '2222222222222222222222222222222222222222';
const primarySession = 'ses_primary';
const architectSession = 'ses_architect';
const selection = {
  revision: 1,
  selection: { reviewers: ['deepseek-review'], synthesis: 'deepseek-review' },
};
const multiSelection = {
  revision: 2,
  selection: { reviewers: ['review-a', 'review-b'], synthesis: 'deepseek-synthesis' },
};
const primaryMarkdown = '## Review:\n\nBlocking finding: the retry path drops the final attempt.';
// Together these overflow the 8 MiB publishable Markdown bound while each
// session export stays readable.
const largePrimaryMarkdown = `## Review:\n\n${'p'.repeat(4_500_000)}`;
const largeArchitectBody = 'a'.repeat(3_950_000);
const architectBody =
  'The same root cause keeps resurfacing across rounds.\n\n' +
  'Smallest next step: split the retry handling into its own pull request.';

type ArchitectRun =
  | 'none'
  | 'append'
  | 'timeout'
  | 'credential'
  | 'invalid'
  | 'oversize'
  | 'budget';

const architectOutput = (run: ArchitectRun) => {
  if (run === 'invalid') return 'The pull request should probably be split up.';
  if (run === 'oversize') return `DISPOSITION: continue\n\n${largeArchitectBody}`;
  return `DISPOSITION: split-pull-request\n\n${architectBody}`;
};

/**
 * One direct (single-reviewer) execution with an optional architect stage. The
 * fixture only models what the published behavior needs: the primary review
 * session, the architect stage and its evidence, and the relay grant.
 */
const runScenario = async (input: {
  readonly priorNonApproveRounds: number;
  readonly decision?: 'approve' | 'request_changes' | 'comment';
  readonly architect?: ArchitectRun;
  readonly roster?: 'single' | 'multi';
  readonly markdown?: string;
  /** Job deadline from admission; used to exhaust the architect's budget. */
  readonly deadlineMs?: number;
  readonly architectDurationMs?: number;
  readonly architectRoundThreshold?: number;
}) => {
  const decision = input.decision ?? 'request_changes';
  const architect = input.architect ?? 'none';
  const architectRan = architect !== 'none';
  const multi = input.roster === 'multi';
  const markdown = input.markdown ?? primaryMarkdown;
  const reviewConfiguration = multi ? multiSelection : selection;
  const primaryAgent = multi ? 'multi-review-supervisor' : 'review';
  // A multi roster screens the primary through the supervisor and runs the
  // architect on the same synthesis route.
  const primaryRoute = multi ? 'deepseek-synthesis' : 'deepseek-review';
  const architectRoute = primaryRoute;
  const claimDeadlineAt =
    input.deadlineMs === undefined ? undefined : Date.now() + input.deadlineMs;
  const relay = createRelayControl();
  const agentCommands: string[][] = [];
  let sandboxCreates = 0;
  let configContent: string | undefined;
  let deliveredReview: string | undefined;
  const progressReports: RunnerProgressReport[] = [];
  const callbacks: Array<{ lifecycle?: RunnerProgressSnapshot }> = [];

  const primaryExport = sessionExportJson(primarySession, {
    decision,
    markdown,
    agent: primaryAgent,
    model: { providerID: 'compte-rendu', id: primaryRoute },
  });
  const architectExport = sessionExportJson(architectSession, {
    text: architectOutput(architect),
    agent: 'architect',
    model: { providerID: 'compte-rendu', id: architectRoute },
  });
  // A timed-out architect still leaves its started root session behind.
  const rootSessions = JSON.stringify([
    { id: primarySession },
    ...(architectRan ? [{ id: architectSession }] : []),
  ]);
  const sessionExports: string[] = [];

  const runner = createRunner({
    evidenceRoot: sharedEvidenceRoot,
    authToken: 'runner-test-token',
    modelConfig: relayInferenceModelConfig(),
    callbackUrl: 'https://ingress.test/runner-callback',
    callbackToken: 'callback-token',
    callbackFetch: routeRelayControl(relay, async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/runner-callback') {
        callbacks.push((await request.clone().json()) as { lifecycle?: RunnerProgressSnapshot });
      }
      return new Response(null, { status: 202 });
    }),
    progressFetch: async (input, init) => {
      progressReports.push((await new Request(input, init).json()) as RunnerProgressReport);
      return new Response(null, { status: 202 });
    },
    process: async (_command, args, options = {}) => {
      const ok = { exitCode: 0, stdout: '', timedOut: false, truncated: false };
      if (args[0] === 'create') {
        sandboxCreates += 1;
        const configRoot = args
          .find((value) => value.startsWith('XDG_CONFIG_HOME='))
          ?.slice('XDG_CONFIG_HOME='.length);
        if (configRoot !== undefined)
          configContent = await readFile(join(configRoot, 'opencode', 'opencode.json'), 'utf8');
        return ok;
      }
      if (args[0] === 'exec' && args.includes('--agent')) {
        const agent = args[args.indexOf('--agent') + 1]!;
        agentCommands.push([...args]);
        const output =
          agent === 'architect'
            ? JSON.stringify({
                type: 'text',
                sessionID: architectSession,
                part: {
                  type: 'text',
                  messageID: 'msg-architect',
                  text: architectOutput(architect),
                },
              })
            : JSON.stringify({
                type: 'text',
                sessionID: primarySession,
                part: {
                  type: 'text',
                  messageID: 'msg-final',
                  text: `DECISION: ${decision}\n\n${markdown}`,
                },
              });
        if (agent === 'architect') {
          const attachment = args.indexOf('--file');
          if (attachment !== -1) deliveredReview = await readFile(args[attachment + 1]!, 'utf8');
          if (
            architect === 'timeout' ||
            (input.architectDurationMs ?? 0) > (options.timeoutMs ?? Infinity)
          )
            return { ...ok, exitCode: 1, timedOut: true };
        }
        if (agent === primaryAgent && claimDeadlineAt !== undefined) {
          // Let the job deadline pass while the primary stage still succeeds.
          const wait = Math.max(0, claimDeadlineAt - Date.now() + 50);
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        await writeFile(options.stdoutFilePath!, `${output}\n`, { mode: 0o600 });
        await writeFile(options.stderrFilePath!, `${agent} stderr\n`, { mode: 0o600 });
        return {
          ...ok,
          stdout: `${output}\n`,
          ...(agent === 'architect' && architect === 'credential'
            ? { credentialObserved: true }
            : {}),
        };
      }
      if (args[0] === 'exec' && args.includes('session') && args.includes('list')) {
        return { ...ok, stdout: `${rootSessions}\n` };
      }
      if (args[0] === 'exec' && args.includes('session') && args.includes('export')) {
        const sessionId = args.at(-1)!;
        sessionExports.push(sessionId);
        // A failed architect can leave a root whose export is unreadable.
        if (sessionId === architectSession && architect === 'timeout')
          return { ...ok, stdout: 'not-json\n' };
        return {
          ...ok,
          stdout: `${sessionId === architectSession ? architectExport : primaryExport}\n`,
        };
      }
      if (args[0] === 'cp') {
        const exported = /opencode-export-([A-Za-z0-9._:-]+)\.json$/.exec(args[1])?.[1];
        if (exported === undefined) {
          await mkdir(args[2], { recursive: true, mode: 0o700 });
          await writeFile(join(args[2], 'opencode.db'), 'db', { mode: 0o600 });
          await writeFile(join(args[2], 'review.log'), 'log', { mode: 0o600 });
        } else {
          await writeFile(
            args[2],
            exported === architectSession ? architectExport : primaryExport,
            {
              mode: 0o600,
            },
          );
        }
        return ok;
      }
      return { ...ok, stdout: args.includes('rev-parse') ? `${baseSha}\n${headSha}\n` : '' };
    },
  });

  const job = {
    ...runnerJobFields,
    id: 'runner-architect-job',
    runId: 'run-architect',
    attempt: 1,
    repositoryUrl: 'https://github.com/acme/reviewed.git',
    baseSha,
    headSha,
    reviewConfiguration,
    priorNonApproveRounds: input.priorNonApproveRounds,
    ...(input.architectRoundThreshold === undefined
      ? {}
      : { architectRoundThreshold: input.architectRoundThreshold }),
    ...(claimDeadlineAt === undefined ? {} : { claimDeadlineAt }),
  };
  runner.enqueue(job);
  const { terminal } = await runner.waitForTerminal(job.id);
  const evidencePath = join(sharedEvidenceRoot, terminal.evidenceId as string);
  const read = async (name: string) => {
    try {
      return await readFile(join(evidencePath, name), 'utf8');
    } catch {
      return undefined;
    }
  };
  const manifest = JSON.parse((await read('manifest.json'))!) as {
    stages?: Array<{ name: string; agent?: string; status: string; reason?: string }>;
  };
  return {
    terminal,
    manifest,
    stages: manifest.stages ?? [],
    validatedReview: await read('validated-review.md'),
    architectJsonl: await read('stage-architect.jsonl'),
    architectStderr: await read('stage-architect.stderr'),
    agentCommands,
    sandboxCreates,
    sessionExports,
    deliveredReview,
    progressReports,
    callbacks,
    config: JSON.parse(configContent ?? '{}') as {
      agents?: Record<
        string,
        {
          model?: string;
          permissions?: Array<{ action: string; resource: string; effect: string }>;
          system?: string;
        }
      >;
    },
    revokedGrants: relay.revoked,
  };
};

const architectStartedAt = (milestones: RunnerProgressSnapshot['milestones']) =>
  milestones.find((milestone) => milestone.stage === 'agent')?.architectStartedAt;

describe('Architect disposition stage', () => {
  it('runs no architect stage for an approved review even after several rounds', async () => {
    const outcome = await runScenario({ priorNonApproveRounds: 2, decision: 'approve' });

    expect(outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
    ]);
    expect(outcome.stages.map((stage) => stage.name)).not.toContain('architect');
    // The approval is read from the export the correction precheck already
    // made; discovering it costs no additional sandbox export.
    expect(outcome.sessionExports).toEqual([primarySession]);
    expect(outcome.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'approve', markdown: primaryMarkdown },
    });
    expect(outcome.terminal.result?.architect).toBeUndefined();
  });

  it('runs no architect stage before the third non-approve round', async () => {
    const outcome = await runScenario({ priorNonApproveRounds: 1, decision: 'request_changes' });

    expect(outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
    ]);
    expect(outcome.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'request_changes', markdown: primaryMarkdown },
    });
  });

  it('triggers on the first non-approval when the threshold is one', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 0,
      decision: 'request_changes',
      architect: 'append',
      architectRoundThreshold: 1,
    });

    expect(outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
      'architect',
    ]);
    const architectPrompt = outcome.agentCommands
      .find((args) => args.includes('architect'))
      ?.at(-1);
    expect(architectPrompt).toContain('first non-approving review round since the last approval');
    expect(architectPrompt).not.toContain('Several published review rounds');
    // The eligible precheck retains the validated primary submission, so the
    // Architect reads it without exporting the same primary session again.
    expect(outcome.sessionExports).toEqual([primarySession, architectSession]);
    expect(outcome.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'request_changes' },
    });
    expect(outcome.terminal.result?.markdown).toContain('## Architect disposition');
  });

  it('waits for the configured non-approval round and never triggers on an approval', async () => {
    const later = await runScenario({
      priorNonApproveRounds: 2,
      decision: 'request_changes',
      architect: 'append',
      architectRoundThreshold: 4,
    });
    expect(later.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
    ]);
    expect(later.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'request_changes', markdown: primaryMarkdown },
    });

    const approved = await runScenario({
      priorNonApproveRounds: 0,
      decision: 'approve',
      architectRoundThreshold: 1,
    });
    expect(approved.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
    ]);
    expect(approved.stages.map((stage) => stage.name)).not.toContain('architect');
    expect(approved.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'approve', markdown: primaryMarkdown },
    });
  });

  it.each(['request_changes', 'comment'] as const)(
    'appends the disposition while keeping the %s decision on the third round',
    async (decision) => {
      const outcome = await runScenario({
        priorNonApproveRounds: 2,
        decision,
        architect: 'append',
      });

      const agents = outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1]);
      expect(agents).toEqual(['review', 'architect']);
      expect(outcome.sandboxCreates).toBe(1);
      expect(outcome.deliveredReview).toBe(primaryMarkdown);
      expect(outcome.sessionExports).toEqual([primarySession, architectSession]);
      expect(outcome.architectJsonl).not.toBeUndefined();
      expect(outcome.architectStderr).not.toBeUndefined();
      expect(outcome.stages).toContainEqual(
        expect.objectContaining({ name: 'architect', agent: 'architect', status: 'succeeded' }),
      );
      const markdown = outcome.terminal.result?.markdown ?? '';
      expect(outcome.terminal).toMatchObject({
        status: 'succeeded',
        result: { decision },
      });
      expect(markdown.startsWith(primaryMarkdown)).toBe(true);
      expect(markdown).toContain('## Architect disposition');
      expect(markdown).toContain('**Split the pull request**');
      expect(markdown).toContain(architectBody);
      expect(outcome.validatedReview).toBe(markdown);
      expect(outcome.revokedGrants).toEqual([outcome.terminal.id]);
    },
  );

  it('carries the validated advice separately while preserving the primary decision', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      decision: 'request_changes',
      architect: 'append',
    });

    const result = outcome.terminal.result;
    expect(result).toMatchObject({
      decision: 'request_changes',
      architect: {
        disposition: 'split-pull-request',
        adviceLength: architectBody.length,
      },
    });
    expect(result?.markdown.slice(-(architectBody.length + 1), -1)).toBe(architectBody);
    expect(result?.markdown.endsWith(`${architectBody}\n`)).toBe(true);
  });

  it('publishes advice from a five-minute Architect run while the job has time remaining', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      architect: 'append',
      architectDurationMs: 5 * 60_000,
    });
    expect(outcome.terminal.result?.markdown).toContain(architectBody);
  });

  it('publishes the validated review unchanged when the architect stage fails', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      decision: 'request_changes',
      architect: 'timeout',
    });

    expect(outcome.agentCommands.filter((args) => args.includes('architect'))).toHaveLength(1);
    const lifecycle = outcome.callbacks.at(-1)?.lifecycle;
    expect(lifecycle).toBeDefined();
    expect(architectStartedAt(lifecycle!.milestones)).toEqual(expect.any(String));
    expect(
      outcome.progressReports.some(
        (report) => report.stage === 'agent' && architectStartedAt(report.milestones) !== undefined,
      ),
    ).toBe(true);
    expect(outcome.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'request_changes', markdown: primaryMarkdown },
      sandbox: { cleanup: 'destroyed' },
      // The failed stage's unreadable extra root never invalidates the archive
      // of an otherwise publishable primary review.
      evidence: { status: 'complete' },
    });
    expect(outcome.validatedReview).toBe(primaryMarkdown);
    expect(outcome.terminal.result?.architect).toBeUndefined();
    expect(outcome.stages).toContainEqual(
      expect.objectContaining({ name: 'architect', status: 'failed', reason: 'timeout' }),
    );
    expect(outcome.revokedGrants).toEqual([outcome.terminal.id]);
  });

  it('fails closed without publishing when the architect stage leaks a credential', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      decision: 'request_changes',
      architect: 'credential',
    });

    expect(outcome.terminal).toMatchObject({
      status: 'failed',
      sandbox: { cleanup: 'destroyed' },
    });
    expect(outcome.terminal.result).toBeUndefined();
    expect(outcome.revokedGrants).toEqual([outcome.terminal.id]);
  });

  it('publishes the primary review when the architect reply is unusable', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      architect: 'invalid',
    });

    expect(outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
      'architect',
    ]);
    expect(outcome.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'request_changes', markdown: primaryMarkdown },
    });
    expect(outcome.validatedReview).toBe(primaryMarkdown);
    expect(outcome.terminal.result?.architect).toBeUndefined();
    expect(outcome.stages).toContainEqual(
      expect.objectContaining({ name: 'architect', status: 'failed', reason: 'invalid-output' }),
    );
  });

  it('drops advice that would overflow the publishable Markdown bound', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      architect: 'oversize',
      markdown: largePrimaryMarkdown,
    });

    expect(outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
      'architect',
    ]);
    expect(outcome.terminal.result?.markdown).toBe(largePrimaryMarkdown);
    expect(outcome.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'request_changes' },
    });
    expect(outcome.validatedReview).toBe(largePrimaryMarkdown);
    expect(outcome.terminal.result?.architect).toBeUndefined();
    expect(outcome.stages).toContainEqual(
      expect.objectContaining({ name: 'architect', status: 'skipped', reason: 'result-too-large' }),
    );
  }, 20_000);

  it('skips the architect stage and records it when the budget is exhausted', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      architect: 'budget',
      deadlineMs: 2_500,
    });

    expect(outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'review',
    ]);
    const lifecycles = [
      ...outcome.progressReports.map((report) => report.milestones),
      ...outcome.callbacks.map((callback) => callback.lifecycle?.milestones ?? []),
    ];
    expect(lifecycles.some((milestones) => architectStartedAt(milestones) !== undefined)).toBe(
      false,
    );
    expect(outcome.terminal).toMatchObject({
      status: 'succeeded',
      result: { decision: 'request_changes', markdown: primaryMarkdown },
    });
    expect(outcome.validatedReview).toBe(primaryMarkdown);
    expect(outcome.terminal.result?.architect).toBeUndefined();
    expect(outcome.stages).toContainEqual(
      expect.objectContaining({ name: 'architect', status: 'skipped', reason: 'deadline' }),
    );
  }, 15_000);

  it('routes the architect to the synthesis model for a multi-reviewer roster', async () => {
    const outcome = await runScenario({
      priorNonApproveRounds: 2,
      architect: 'append',
      roster: 'multi',
    });

    expect(outcome.agentCommands.map((args) => args[args.indexOf('--agent') + 1])).toEqual([
      'multi-review-supervisor',
      'architect',
    ]);
    const architectCommand = outcome.agentCommands.find((args) => args.includes('architect'))!;
    expect(architectCommand[architectCommand.indexOf('--model') + 1]).toBe(
      'compte-rendu/deepseek-synthesis',
    );
    expect(outcome.config.agents?.architect?.model).toBe('compte-rendu/deepseek-synthesis');
    expect(outcome.terminal.result?.markdown).toContain('## Architect disposition');
    expect(outcome.terminal.result?.decision).toBe('request_changes');
  });

  it('registers the architect as a read-only agent using the frozen route', async () => {
    const outcome = await runScenario({ priorNonApproveRounds: 0 });
    const architectAgent = outcome.config.agents?.architect;

    expect(architectAgent?.model).toBe('compte-rendu/deepseek-review');
    expect(architectAgent?.permissions).toEqual(
      expect.arrayContaining([
        { action: 'edit', resource: '*', effect: 'deny' },
        { action: 'webfetch', resource: '*', effect: 'deny' },
        { action: 'subagent', resource: '*', effect: 'deny' },
      ]),
    );
    for (const disposition of [
      'continue',
      'merge-with-follow-ups',
      'split-pull-request',
      'rewrite',
    ])
      expect(architectAgent?.system).toContain(disposition);
    expect(architectAgent?.system).toContain('DISPOSITION:');
    expect(architectAgent?.system).not.toContain('DECISION:');
  });
});
