import {
  DEFAULT_ARCHITECT_ROUND_THRESHOLD,
  ReviewResult,
  type StructuredReviewResult,
} from '@compte-rendu/contracts';
import { Option, Schema } from 'effect';
import type { ExecutionJob, StageRunStatus } from './execution-job.js';
import { ARCHITECT_DISPOSITION_LABELS, ARCHITECT_DISPOSITIONS } from './review-prompt.js';

export const ARCHITECT_AGENT_ID = 'architect';

/**
 * True when this attempt's non-approve review reaches the operator threshold,
 * counting the current round. Core decodes the positive integer; a missing
 * value keeps the historical third-round default.
 */
export const architectRoundReached = (
  priorNonApproveRounds: number,
  threshold: number | undefined,
): boolean => priorNonApproveRounds + 1 >= (threshold ?? DEFAULT_ARCHITECT_ROUND_THRESHOLD);

const ArchitectDispositionSchema = Schema.Literals(ARCHITECT_DISPOSITIONS);
const DispositionHeader = /^DISPOSITION: ([a-z-]+)\r?\n\r?\n/;

/**
 * Parses the architect's reply: one `DISPOSITION:` header naming one of the four
 * options, a blank line, then the rationale and smallest next step. Anything
 * else is unusable advice, never a partial review.
 */
export const parseArchitectDisposition = (text: string): string | undefined => {
  const header = DispositionHeader.exec(text);
  if (header === null) return undefined;
  const disposition = Option.getOrUndefined(
    Schema.decodeUnknownOption(ArchitectDispositionSchema)(header[1]),
  );
  if (disposition === undefined) return undefined;
  const body = text.slice(header[0].length).trim();
  if (body.length === 0) return undefined;
  return `## Architect disposition\n\n**${ARCHITECT_DISPOSITION_LABELS[disposition]}**\n\n${body}\n`;
};

export const markStage = (
  job: ExecutionJob,
  name: string,
  status: StageRunStatus,
  reason?: string,
  result?: string,
) => {
  const index = job.stageRuns.findIndex((stage) => stage.name === name);
  if (index === -1) return;
  job.stageRuns[index] = {
    ...job.stageRuns[index]!,
    status,
    ...(result === undefined ? {} : { result }),
    ...(reason === undefined ? {} : { reason }),
  };
};

/**
 * Appends the architect section to the validated primary review. The primary
 * decision always stands; advice that would break the publishable Markdown
 * contract (for example the byte bound) is dropped and reported as a skipped
 * stage instead of altering the review.
 */
export const applyArchitectAdvice = (
  job: ExecutionJob,
  result: StructuredReviewResult,
): StructuredReviewResult => {
  const advice = job.stageRuns.find((stage) => stage.name === ARCHITECT_AGENT_ID)?.result;
  if (advice === undefined) return result;
  // The validated primary Markdown keeps its exact bytes; the section is
  // appended after one separator newline.
  const separator = result.markdown.endsWith('\n') ? '\n' : '\n\n';
  const markdown = `${result.markdown}${separator}${advice}`;
  if (!Schema.is(ReviewResult)(markdown)) {
    markStage(job, ARCHITECT_AGENT_ID, 'skipped', 'result-too-large');
    return result;
  }
  return { ...result, markdown };
};
