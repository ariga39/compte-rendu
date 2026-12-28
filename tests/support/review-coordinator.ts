import {
  githubPublication,
  createReviewAdmission,
  createGitHubStatus,
  type GitHubAdapter,
} from '@compte-rendu/scm-github';
import { completeReviewEffect } from '../../apps/core/src/review-publication';
import { Effect } from 'effect';
import {
  createAdmissionPorts,
  type ReviewAdmissionStore,
} from '../../apps/core/src/review-admission';
import type { OperationalLog } from '../../packages/contracts/src';
import type { CancelRunnerJob, ReviewCheckSetupDefer, ReviewDisposition } from '@compte-rendu/scm';

/**
 * Test-edge execution of the actual typed admission and publication Effects.
 * Production runs the same operations from the application and Worker entry
 * points; this helper adds no disposition or error mapping.
 */
export const createReviewCoordinator = (dependencies: {
  readonly github: GitHubAdapter;
  readonly stateStore: ReviewAdmissionStore;
  readonly cancelRunnerJob?: CancelRunnerJob;
  readonly deferCheckSetup?: ReviewCheckSetupDefer;
  readonly log?: OperationalLog;
}) => {
  const publication = githubPublication(dependencies.github);
  const status = createGitHubStatus(
    dependencies.github,
    dependencies.stateStore,
    dependencies.deferCheckSetup,
  );
  const admission = createReviewAdmission({
    ...dependencies,
    ...createAdmissionPorts(dependencies),
    publication,
    status,
  });
  return {
    handleReviewEvent: (event: unknown): Promise<ReviewDisposition> =>
      Effect.runPromise(admission.handleReviewEvent(event)),
    completeReview: (input: {
      runId: string;
      output: unknown;
      reconcileClaimedAt?: string;
    }): Promise<ReviewDisposition> =>
      Effect.runPromise(
        completeReviewEffect(input, publication, dependencies.stateStore, dependencies.log, status),
      ),
  };
};
