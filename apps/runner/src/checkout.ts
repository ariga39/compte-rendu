import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CommitSha } from '@compte-rendu/contracts';
import { Schema } from 'effect';
import type { CheckoutSource } from '@compte-rendu/scm/runner';
import { hostEnvironment } from './scm-environment.js';
import type { CommandRunner } from './execution-commands.js';
import { waitForNetworkRetry } from './runner-clock.js';
import { remainingExecutionMs, type ExecutionJob } from './execution-job.js';

const askpassScript =
  '#!/bin/sh\ncase "$1" in *[Uu]sername*) printf %s "$CHECKOUT_USERNAME" ;; *) printf %s "$CHECKOUT_TOKEN" ;; esac\n';

/**
 * Fetches the immutable base/head revisions into a fresh host directory and
 * verifies the merge base. Returns `undefined` when the checkout cannot prove
 * the exact admitted revisions; the caller fails the job as a checkout
 * failure.
 */
export const prepareCheckout = async (
  job: ExecutionJob,
  { runTracked }: Pick<CommandRunner, 'runTracked'>,
  instanceRoot: string,
  source: CheckoutSource,
  signal: AbortSignal,
): Promise<string | undefined> => {
  const root = await mkdtemp(join(tmpdir(), 'compte-rendu-review-'));
  job.checkoutRoot = root;
  const checkoutPath = join(root, 'checkout');
  const askpassPath = join(root, 'askpass');
  await writeFile(askpassPath, askpassScript, { mode: 0o700 });
  const env = {
    ...hostEnvironment(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  const git = async (command: string, args: string[], remote = false) => {
    for (let retry = 0; !signal.aborted && remainingExecutionMs(job) > 0; retry++) {
      const result = await runTracked(
        job,
        'git',
        !source.followRedirects ? ['-c', 'http.followRedirects=false', ...args] : args,
        {
          env: remote
            ? {
                ...env,
                CHECKOUT_USERNAME: source.username,
                CHECKOUT_TOKEN: source.token,
                GIT_ASKPASS: askpassPath,
              }
            : env,
        },
        { stage: 'checkout', command },
      );
      if (result.timedOut) return false;
      if (result.exitCode === 0) return true;
      if (
        !remote ||
        result.exitCode !== 128 ||
        !/TLS connection was non-properly terminated|Connection reset by peer|Could not resolve host:|Failed to connect to .*Connection timed out/i.test(
          result.stderr ?? '',
        ) ||
        !(await waitForNetworkRetry(retry, signal))
      )
        return false;
    }
    return false;
  };
  const { repositoryUrl } = source;
  const { baseSha, headSha, pullRequestNumber } = job.input;
  if (baseSha.length !== headSha.length) return undefined;
  const format = headSha.length === 64 ? 'sha256' : 'sha1';
  const init = ['init', '--quiet', '--template=', `--object-format=${format}`];
  if (!(await git('init', [...init, checkoutPath]))) return undefined;
  const cacheRoot = join(instanceRoot, '.git-cache');
  const repositoryKey = createHash('sha256').update(repositoryUrl).digest('hex');
  const cache = join(cacheRoot, format === 'sha1' ? repositoryKey : `${repositoryKey}-sha256`);
  if (!existsSync(cache)) {
    await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
    // Detached workers can race the first checkout. Publish only a complete repository.
    const staging = await mkdtemp(join(cacheRoot, 'init-'));
    try {
      if (!(await git('init-cache', [...init, '--bare', staging]))) return undefined;
      try {
        await rename(staging, cache);
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error;
      }
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  const fetch = (directory: string, source: string, refs: string) => [
    '-C',
    directory,
    '-c',
    'core.logAllRefUpdates=false',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'submodule.recurse=false',
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-recurse-submodules',
    '--no-write-fetch-head',
    source,
    `+${baseSha}:${refs}/review-base`,
    `+${headSha}:${refs}/review-head`,
  ];
  // A SHA-only fetch can skip the transport entirely on a warm cache.
  if (!(await git('verify-access', ['ls-remote', '--exit-code', repositoryUrl, 'HEAD'], true)))
    return undefined;
  if (!(await git('fetch', fetch(cache, repositoryUrl, `refs/reviews/${pullRequestNumber}`), true)))
    return undefined;

  // Transfer only reachable objects. Never mount the cache or share its object store.
  if (
    !(await git(
      'materialize',
      fetch(checkoutPath, pathToFileURL(cache).href, 'refs/remotes/origin'),
    ))
  )
    return undefined;
  const checkout = await runTracked(
    job,
    'git',
    [
      '-C',
      checkoutPath,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'submodule.recurse=false',
      'checkout',
      '--quiet',
      '--detach',
      'refs/remotes/origin/review-head',
    ],
    { env },
    { stage: 'checkout', command: 'detach' },
  );
  if (checkout.exitCode !== 0 || checkout.timedOut) return undefined;
  const commits = await runTracked(
    job,
    'git',
    [
      '-C',
      checkoutPath,
      'rev-parse',
      'refs/remotes/origin/review-base^{commit}',
      'refs/remotes/origin/review-head^{commit}',
    ],
    { captureStdout: true, maxBytes: 4 * 1024, env },
    { stage: 'checkout', command: 'verify-revision' },
  );
  if (commits.exitCode !== 0 || commits.timedOut) return undefined;
  const reported = commits.stdout.trim().split(/\s+/);
  if (
    reported.length !== 2 ||
    reported[0] !== job.input.baseSha ||
    reported[1] !== job.input.headSha
  ) {
    return undefined;
  }
  const mergeBase = await runTracked(
    job,
    'git',
    [
      '-C',
      checkoutPath,
      'merge-base',
      'refs/remotes/origin/review-base^{commit}',
      'refs/remotes/origin/review-head^{commit}',
    ],
    { captureStdout: true, maxBytes: 4 * 1024, env },
    { stage: 'checkout', command: 'verify-merge-base' },
  );
  if (mergeBase.exitCode !== 0 || mergeBase.timedOut || mergeBase.truncated) return undefined;
  const mergeBaseSha = mergeBase.stdout.trim();
  if (mergeBaseSha.length !== headSha.length || !Schema.is(CommitSha)(mergeBaseSha))
    return undefined;
  const removeAskpass = await runTracked(
    job,
    'git',
    ['-C', checkoutPath, 'config', '--local', '--unset-all', 'credential.helper'],
    { env },
    { stage: 'checkout', command: 'remove-credential' },
  );
  if (removeAskpass.exitCode !== 0 && removeAskpass.exitCode !== 5) return undefined;
  const removeHook = await runTracked(
    job,
    'git',
    ['-C', checkoutPath, 'config', '--local', '--unset-all', 'core.askPass'],
    { env },
    { stage: 'checkout', command: 'remove-askpass' },
  );
  if (removeHook.exitCode !== 0 && removeHook.exitCode !== 5) return undefined;
  await rm(askpassPath, { force: true });
  return mergeBaseSha;
};
