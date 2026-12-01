import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runSandboxStage } from './agent-runner.js';
import {
  ARCHITECT_AGENT_ID,
  markStage,
  parseArchitectDisposition,
} from './architect-disposition.js';
import type { CommandRunner } from './execution-commands.js';
import { remainingExecutionMs, type ExecutionJob, type StageRunStatus } from './execution-job.js';
import { MAX_AGENT_OUTPUT_BYTES } from './opencode-config.js';
import {
  extractReviewSubmission,
  finalAssistantText,
  routeModelIdentity,
  sessionSucceeded,
  type SessionIdentity,
} from './opencode-multi-review.js';
import { architectPrompt } from './review-prompt.js';
import { currentEpochMillis } from './runner-clock.js';
import type { JobSandbox, SandboxExecPort } from './sandbox-runtime.js';

// The stage shares the job's total deadline; this is only its own upper bound,
// and it covers the stage's exports as well as the model run.
export const ARCHITECT_BUDGET_MS = 4 * 60 * 1000;
const SESSION_EXPORT_BUDGET_MS = 2 * 60 * 1000;
const ARCHITECT_REVIEW_FILE = 'architect-review.md';

const exportSession = async (
  job: ExecutionJob,
  sandbox: JobSandbox,
  port: SandboxExecPort,
  sessionId: string,
  deadlineAt: number,
): Promise<unknown> => {
  const remaining = Math.min(deadlineAt - currentEpochMillis(), remainingExecutionMs(job));
  if (remaining <= 0) return undefined;
  const exported = await sandbox.exec(
    ['opencode', 'session', 'export', '--standalone', sessionId],
    port,
    {
      captureStdout: true,
      maxBytes: MAX_AGENT_OUTPUT_BYTES,
      timeoutMs: Math.min(SESSION_EXPORT_BUDGET_MS, remaining),
    },
  );
  if (exported.exitCode !== 0 || exported.timedOut || exported.truncated) return undefined;
  try {
    return JSON.parse(exported.stdout) as unknown;
  } catch {
    return undefined;
  }
};

/** Records a stage observation even when setup failed before the stage ran. */
const recordStage = (job: ExecutionJob, model: string, status: StageRunStatus, reason: string) => {
  if (job.stageRuns.some((stage) => stage.name === ARCHITECT_AGENT_ID)) {
    markStage(job, ARCHITECT_AGENT_ID, status, reason);
    return;
  }
  job.stageRuns.push({
    name: ARCHITECT_AGENT_ID,
    agent: ARCHITECT_AGENT_ID,
    model,
    jsonlFile: `stage-${ARCHITECT_AGENT_ID}.jsonl`,
    stderrFile: `stage-${ARCHITECT_AGENT_ID}.stderr`,
    status,
    reason,
    credentialObserved: false,
    stdout: '',
    stderr: '',
  });
};

/**
 * Runs the architect disposition as a second live stage in the same Sandbox,
 * after the primary stage and while the job grant is still active. It reads the
 * validated primary review from the exact primary session, so it never depends
 * on an unvalidated stdout parse, and it can never change the primary decision:
 * the finalizer's authoritative validation still produces the published result.
 *
 * Best effort throughout. A missing trigger, exhausted budget, timeout,
 * unusable output or credential leak degrades to the archive/failure behavior
 * that already owns the primary review; this stage only ever appends advice.
 */
export const runArchitectStage = async (
  job: ExecutionJob,
  input: { readonly commands: CommandRunner; readonly evidencePath: string },
): Promise<void> => {
  const sandbox = job.sandbox;
  const configRoot = job.configRoot;
  const selection = job.input.reviewConfiguration?.selection ?? undefined;
  const primarySessionId = job.primarySessionId;
  const identity = job.submissionIdentity;
  const descriptors = job.descriptors;
  const priorNonApproveRounds = job.input.priorNonApproveRounds ?? 0;
  if (
    job.abortRequested ||
    priorNonApproveRounds < 2 ||
    sandbox === undefined ||
    configRoot === undefined ||
    selection === undefined ||
    primarySessionId === undefined ||
    identity === undefined ||
    descriptors === undefined
  ) {
    return;
  }

  const route = selection.reviewers.length === 1 ? selection.reviewers[0]! : selection.synthesis;
  const routeIdentity = routeModelIdentity(route, descriptors);
  const architectIdentity: SessionIdentity = {
    agent: ARCHITECT_AGENT_ID,
    model: { providerID: routeIdentity.providerID, id: routeIdentity.id },
  };
  const port: SandboxExecPort = {
    run: (program, args, processOptions, diagnostic) =>
      input.commands.runTracked(job, program, args, processOptions, diagnostic),
  };
  // One deadline owns the review export, the model run and the result export,
  // and never extends the job's own deadline.
  const stageDeadlineAt = Math.min(job.deadlineAt, currentEpochMillis() + ARCHITECT_BUDGET_MS);
  const stageRemaining = () => Math.max(0, stageDeadlineAt - currentEpochMillis());

  try {
    // The correction precheck already exported this exact session and kept its
    // validated submission: a later round that ends in an approval must not pay
    // for another export merely to discover that. Only a session with no
    // retained submission is exported again here, and only while the stage has
    // budget left to read it.
    let review = job.primaryReview;
    if (review === undefined) {
      const exported = await exportSession(job, sandbox, port, primarySessionId, stageDeadlineAt);
      if (exported !== undefined && sessionSucceeded(exported, primarySessionId)) {
        review = extractReviewSubmission(exported, identity).value;
      }
    }
    if (review?.decision === 'approve') return;
    if (stageRemaining() <= 0) {
      recordStage(job, routeIdentity.reference, 'skipped', 'deadline');
      return;
    }
    if (review === undefined) return;

    // The configuration root is mounted read-only at the same absolute path in
    // the live Sandbox, so the validated Markdown travels as a file instead of
    // an unbounded argument. The repository checkout stays untouched.
    const reviewFile = join(configRoot, ARCHITECT_REVIEW_FILE);
    await writeFile(reviewFile, review.markdown, { mode: 0o600 });
    const stage = await runSandboxStage(job, {
      sandbox,
      port,
      evidencePath: input.evidencePath,
      name: ARCHITECT_AGENT_ID,
      agent: ARCHITECT_AGENT_ID,
      model: routeIdentity.reference,
      inputFile: reviewFile,
      prompt: architectPrompt({
        repositoryName: job.input.repositoryName,
        pullRequestNumber: job.input.pullRequestNumber,
        baseSha: job.input.baseSha,
        headSha: job.input.headSha,
        priorNonApproveRounds,
        review: { decision: review.decision, filePath: reviewFile },
      }),
      timeoutMs: stageRemaining(),
    });
    if (stage.process.timedOut) {
      markStage(job, ARCHITECT_AGENT_ID, 'failed', 'timeout');
      return;
    }
    // An abort owns its own terminal state; keep the recorded status intact.
    if (job.abortRequested) return;
    const unusable = 'invalid-output';
    if (
      stage.process.exitCode !== 0 ||
      stage.process.truncated ||
      stage.process.streamError === true ||
      stage.sessionId === undefined
    ) {
      markStage(job, ARCHITECT_AGENT_ID, 'failed', unusable);
      return;
    }

    const exported = await exportSession(job, sandbox, port, stage.sessionId, stageDeadlineAt);
    if (stageRemaining() <= 0) {
      // The run consumed the stage budget; the advice cannot be read back.
      markStage(job, ARCHITECT_AGENT_ID, 'failed', 'deadline');
      return;
    }
    if (exported === undefined || !sessionSucceeded(exported, stage.sessionId)) {
      markStage(job, ARCHITECT_AGENT_ID, 'failed', unusable);
      return;
    }
    const assistant = finalAssistantText(exported, architectIdentity);
    if (assistant.cause !== undefined) {
      markStage(job, ARCHITECT_AGENT_ID, 'failed', unusable);
      return;
    }
    const advice = parseArchitectDisposition(assistant.text);
    if (advice === undefined) {
      markStage(job, ARCHITECT_AGENT_ID, 'failed', unusable);
      return;
    }
    markStage(job, ARCHITECT_AGENT_ID, 'succeeded', undefined, advice);
  } catch {
    if (!job.abortRequested) {
      recordStage(job, routeIdentity.reference, 'failed', 'stage-error');
    }
  }
};
