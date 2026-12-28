import type { RunnerJobInput } from '@compte-rendu/contracts';

export function withoutScmEnvironment(keys: readonly string[]) {
  const env = { ...process.env };
  for (const key of keys) delete env[key];
  return env;
}
// The agent uses native `agents`/`permissions` rules, and the command runner is
// `shell`, not `bash`. Rules are ordered and last-match-wins, so the catch-all
// deny comes first and the specific allow rules follow.
export const localShellPermissionRules: ReadonlyArray<readonly [string, 'allow' | 'deny']> = [
  ['*', 'deny'],
  ['git diff', 'allow'],
  ['git diff *', 'allow'],
  ['git grep', 'allow'],
  ['git grep *', 'allow'],
  ['git log', 'allow'],
  ['git log *', 'allow'],
  ['git log *--output*', 'deny'],
  ['git show', 'allow'],
  ['git show *', 'allow'],
  ['git diff *--no-index*', 'deny'],
  ['git diff *--output*', 'deny'],
  ['git show *--output*', 'deny'],
  ['git diff *--extcmd*', 'deny'],
  ['git diff *>*', 'deny'],
  ['git show *>*', 'deny'],
  ['git grep *>*', 'deny'],
  ['git grep *--open-files-in-pager*', 'deny'],
  ['git grep *-O*', 'deny'],
  ['git *&*', 'deny'],
  ['git *;*', 'deny'],
  ['git *|*', 'deny'],
  ['git *>*', 'deny'],
  ['git *<*', 'deny'],
  ['git *$(*', 'deny'],
  ['git *`*', 'deny'],
  ['git *\n*', 'deny'],
  ['npm *', 'deny'],
  ['pnpm *', 'deny'],
  ['python *', 'deny'],
  ['./*', 'deny'],
];

export interface SandboxScmConfig {
  readonly checkoutMode: 'clone' | 'read-only';
  readonly readOnlyMounts: readonly string[];
  /** A proxied credential also grants HTTPS egress to its host. */
  readonly scmSecret?: {
    readonly service: string;
    readonly name: string;
    readonly host: string;
    readonly value: string;
  };
}

export interface ReadTokenLeaseHost {
  /** Tightens the job deadline to the refreshed credential's safe expiry. */
  applyFallback(fallbackAt: number): void;
  /** Stops the active execution when the limiting credential expires. */
  reachCredentialDeadline(): void;
}

export interface ReadTokenLease {
  readonly token: string;
  readonly expiresAt: number | undefined;
  readonly secrets: readonly string[];
  readonly failed: boolean;
  start(): void;
  ensureFresh(): Promise<void>;
  stop(): void;
  clearSecrets(): void;
}

export interface CheckoutSource {
  readonly repositoryUrl: string;
  readonly username: string;
  readonly token: string;
  readonly followRedirects: boolean;
}

export interface ScmReviewContext {
  readonly sandboxConfig: SandboxScmConfig;
  readonly promptProfile: {
    readonly shellPermissionRules: typeof localShellPermissionRules;
    readonly reviewScope: string;
    readonly architectScope: string;
    readonly platformLabel: string;
  };
  preflight?(
    exec: (
      args: readonly string[],
      command: string,
    ) => Promise<{ exitCode: number; timedOut: boolean }>,
  ): Promise<boolean>;
}

export interface RunnerScmAdapter {
  readonly checkoutSource: CheckoutSource;
  readonly lease?: ReadTokenLease;
  readonly credentialDeadlineAt?: number;
  readonly secrets: readonly string[];
  prepareContext(root: string, signal: AbortSignal): Promise<ScmReviewContext>;
}

export interface LeaseHost {
  readonly claimDeadlineAt: number;
  readonly sandbox: () => { updateScmReadToken?(token: string): Promise<void> } | undefined;
  readonly host: ReadTokenLeaseHost;
}

export type RunnerScmFactory = (
  input: RunnerJobInput,
  host: LeaseHost,
) => RunnerScmAdapter | undefined;
export interface ReadTokenIdentity {
  readonly runId: string;
  readonly jobId: string;
  readonly attempt: number;
}

export interface ReadTokenClient {
  readonly refresh: (
    identity: ReadTokenIdentity,
    signal?: AbortSignal,
  ) => Promise<{ readonly token: string; readonly expiresAt: number }>;
}
