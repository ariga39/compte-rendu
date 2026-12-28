export type RepositoryVisibility = 'public' | 'private' | 'unknown';

export interface RepositoryMetadataRow {
  installationId: number;
  repositoryId: number;
  fullName: string | null;
  visibility: RepositoryVisibility;
  verifiedAt: string | null;
  identityExpiresAt: string | null;
  nextRefreshAt: string | null;
  revision: number;
  updatedAt: string;
}

export interface MetadataStore {
  listDueRepositoryMetadata(input: {
    now: string;
    limit: number;
  }): Promise<readonly RepositoryMetadataRow[]>;
  claimRepositoryRefresh(input: {
    installationId: number;
    repositoryId: number;
    expectedRevision: number;
    claimedAt: string;
    staleBefore: string;
  }): Promise<boolean>;
  recordRepositoryRefresh(input: {
    installationId: number;
    repositoryId: number;
    expectedRevision: number;
    claimedAt: string;
    fullName: string;
    visibility: 'public' | 'private';
    verifiedAt: string;
    identityExpiresAt: string | null;
    nextRefreshAt: string;
    updatedAt: string;
  }): Promise<boolean>;
  deferRepositoryRefresh(input: {
    installationId: number;
    repositoryId: number;
    expectedRevision: number;
    claimedAt: string;
    nextRefreshAt: string;
    updatedAt: string;
  }): Promise<boolean>;
  invalidateRepositoryMetadata(input: {
    installationId: number;
    repositoryId: number;
    visibility: 'private' | 'unknown';
    expectedRevision?: number;
    updatedAt: string;
    nextRefreshAt: string;
  }): Promise<boolean>;
  invalidateRepositoryMetadataBatch(input: {
    installationId: number;
    repositoryIds: readonly number[];
    visibility: 'private' | 'unknown';
    updatedAt: string;
    nextRefreshAt: string;
  }): Promise<number>;
  getRepositoryRefreshBacklog(input: {
    now: string;
  }): Promise<{ due: number; oldestDueAt: string | null }>;
  getRefreshCooldown(): Promise<string | undefined>;
  setRefreshCooldown(input: { nextAllowedAt: string }): Promise<void>;
}

export interface CheckRunStore {
  claimCheckSetup(input: {
    runId: string;
    claimedAt: string;
    staleBefore: string;
  }): Promise<boolean>;
  recordCheckRun(input: {
    runId: string;
    checkRunId: number;
    setupClaim?: string;
  }): Promise<boolean>;
  markCheckSetupFailed(input: { runId: string; setupClaim?: string }): Promise<boolean>;
}
