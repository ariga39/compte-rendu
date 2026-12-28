import type { ScmPublicationAdapter, ReviewOutcome } from '@compte-rendu/scm';
import type { GitHubAdapter } from './adapter';

const formatReviewFailureComment = (runId: string) =>
  `Review job failed. Check the reviews on this commit before retrying with \`/ai-review\`.\n\n<!-- compte-rendu:failure:run:${runId} -->`;

export function githubPublication(github: GitHubAdapter): ScmPublicationAdapter {
  async function react(outcome: ReviewOutcome, content: 'confused' | '-1') {
    if (outcome.trigger !== 'manual' || outcome.commentId === undefined) return;
    await github
      .addReaction?.({
        repositoryId: outcome.repositoryId,
        installationId: outcome.installationId,
        commentId: outcome.commentId,
        content,
      })
      .catch(() => undefined);
  }
  return {
    async loadReviewTarget(input) {
      if (!github.loadReviewTarget) throw new Error('Review target unavailable');
      return github.loadReviewTarget(input);
    },
    async findReviewByMarker(input) {
      return github.findReviewByMarker?.(input);
    },
    async createReview(input) {
      if (!github.createReview) throw new Error('Review publication unavailable');
      return github.createReview(input);
    },
    resetPreviousVerdicts: github.resetPreviousVerdicts?.bind(github),
    notifySuperseded: (outcome) => react(outcome, 'confused'),
    async notifyFailure({ outcome, runId, claimed, notifyRequester }) {
      if (notifyRequester) await react(outcome, '-1');
      if (claimed)
        await github.createIssueComment?.({
          repositoryId: outcome.repositoryId,
          pullRequestNumber: outcome.pullRequestNumber,
          installationId: outcome.installationId,
          body: formatReviewFailureComment(runId),
        });
    },
  };
}
