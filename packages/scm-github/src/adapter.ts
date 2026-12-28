import type { ScmPublicationAdapter } from '@compte-rendu/scm';
import type { GitHubSha, ReviewDecision } from '@compte-rendu/contracts';

type GitHubShaValue = typeof GitHubSha.Type;

export interface GitHubAdapter extends Partial<ScmPublicationAdapter> {
  addReaction?(input: {
    repositoryId: number;
    installationId: number;
    commentId: number;
    content: 'eyes' | 'confused' | '-1';
  }): Promise<void>;
  createIssueComment?(input: {
    repositoryId: number;
    pullRequestNumber: number;
    installationId: number;
    body: string;
  }): Promise<unknown>;
  getPullRequest?(input: {
    repositoryId: number;
    pullRequestNumber: number;
    installationId: number;
  }): Promise<unknown>;
  getCommenterPermission?(input: {
    repositoryId: number;
    pullRequestNumber: number;
    installationId: number;
    commenterLogin: string;
  }): Promise<unknown>;
  createCheckRun?(input: {
    pullRequestNumber: number;
    repositoryId: number;
    installationId: number;
    headSha: GitHubShaValue;
    runId: string;
  }): Promise<{ readonly id: number }>;
  updateCheckRun?(input: {
    pullRequestNumber: number;
    headSha: GitHubShaValue | null;
    runId: string;
    repositoryId: number;
    installationId: number;
    checkRunId: number;
    status: 'in_progress' | 'success' | 'failure' | 'cancelled';
    decision?: ReviewDecision;
    cancellationReason?: 'manual';
    retryBlocked?: 'cleanup-pending' | 'cleanup-failed';
    retryQueued?: boolean;
  }): Promise<void>;
  findCheckRunForSuite?(input: {
    repositoryId: number;
    installationId: number;
    checkSuiteId: number;
  }): Promise<unknown>;
  getRepositoryUrl?(input: { repositoryId: number; installationId: number }): Promise<unknown>;
  getRepositoryMetadata?(input: {
    repositoryId: number;
    installationId: number;
    signal?: AbortSignal;
  }): Promise<unknown>;
}
