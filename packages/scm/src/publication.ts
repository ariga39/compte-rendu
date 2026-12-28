import type { ReviewResetOperation, CommitSha } from '@compte-rendu/contracts';
import type { ReviewOutcome } from './review-records';

type CommitShaValue = typeof CommitSha.Type;
export class ReviewResetError extends Error {
  constructor(
    readonly operation: ReviewResetOperation,
    readonly status?: number,
  ) {
    super(`Review reset failed during ${operation}`);
  }
}

export interface ScmPublicationAdapter {
  notifyFailure?(input: {
    outcome: ReviewOutcome;
    runId: string;
    claimed: boolean;
    notifyRequester: boolean;
  }): Promise<void>;
  notifySuperseded?(outcome: ReviewOutcome): Promise<void>;
  loadReviewTarget(input: {
    repositoryId: number;
    pullRequestNumber: number;
    installationId: number;
  }): Promise<unknown>;
  findReviewByMarker(input: {
    repositoryId: number;
    pullRequestNumber: number;
    installationId: number;
    marker: string;
    expected: { headSha: CommitShaValue; event: ReviewPublicationPayload['event'] };
  }): Promise<unknown>;
  resetPreviousVerdicts?(input: {
    repositoryId: number;
    pullRequestNumber: number;
    installationId: number;
    headSha: CommitShaValue;
    previousRunIds: readonly string[];
  }): Promise<void | { readonly kind: 'stale'; readonly currentHeadSha: CommitShaValue }>;
  createReview(input: {
    repositoryId: number;
    pullRequestNumber: number;
    installationId: number;
    payload: ReviewPublicationPayload;
  }): Promise<ReviewPublicationCreateResult>;
}

export interface ReviewPublicationPayload {
  readonly event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';
  readonly commit_id: CommitShaValue;
  readonly body: string;
}

export type ReviewPublicationCreateResult =
  | { readonly kind: 'created'; readonly review: unknown }
  | { readonly kind: 'stale'; readonly currentHeadSha: CommitShaValue };
