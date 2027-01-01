import { canonicalDashboardOrigin, createCloudflareOperationalLog } from '@compte-rendu/contracts';
import type { WebhookEnv } from '@compte-rendu/scm';
import { Effect, Result } from 'effect';
import { accessLogin, type AccessDependencies, type AccessEnv } from './access';
import { authRoute, noStore, requireOperator, sessionViewer } from './auth';
import { modelSettings, type LoginEnv } from './model-settings';
import { handleRunnerLlmControl } from '../../../../core/src/runner-llm-control';
import {
  scmPlatform,
  type CoreWorkerDependencies,
  type CoreWorkerEnv,
} from '../../../../core/src/core-worker';
import {
  CoreRuntime,
  makeCoreRuntimeHost,
  type CoreRuntimeShape,
} from '../../../../core/src/core-runtime';

export type ApplicationEnv = AccessEnv &
  LoginEnv &
  CoreWorkerEnv &
  WebhookEnv & { readonly RUNNER_CALLBACK_TOKEN?: string };

export interface ApplicationDependencies extends CoreWorkerDependencies, AccessDependencies {
  readonly readerLogin?: (request: Request) => Promise<string | undefined>;
}

type RequestContext = { waitUntil(task: Promise<unknown>): void };
const emptyNoStore = (status: number) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store' } });
const runnerAuthorized = (request: Request, env: ApplicationEnv) =>
  Boolean(env.RUNNER_CALLBACK_TOKEN?.trim()) &&
  request.headers.get('authorization') === `Bearer ${env.RUNNER_CALLBACK_TOKEN}`;

export function createApplication(env: ApplicationEnv, dependencies: ApplicationDependencies = {}) {
  const withCore = <A, E>(
    use: (core: CoreRuntimeShape) => Effect.Effect<A, E>,
    context?: RequestContext,
  ) =>
    Effect.suspend(() =>
      Effect.gen(function* () {
        const core = yield* CoreRuntime;
        return yield* use(core);
      }).pipe(Effect.provide(CoreRuntime.layer(env, dependencies, makeCoreRuntimeHost(context)))),
    );
  const runCore = <A, E>(
    use: (core: CoreRuntimeShape) => Effect.Effect<A, E>,
    context?: RequestContext,
  ) => Effect.runPromise(withCore(use, context));

  const runnerOperations: Record<
    string,
    (core: CoreRuntimeShape, request: Request) => Effect.Effect<Response, unknown>
  > = {
    '/runner-claim': (core, request) => core.claimRunnerJob(request),
    '/runner-callback': (core, request) => core.handleRunnerCallback(request),
    '/runner-evidence': (core, request) => core.handleRunnerEvidence(request),
    '/runner-progress': (core, request) => core.handleRunnerProgress(request),
  };

  type Edge = (
    request: Request,
    url: URL,
    context?: RequestContext,
  ) => Effect.Effect<Response | null, unknown>;
  const runnerRoutes =
    (operations: typeof runnerOperations) =>
    (request: Request, path: string, context?: RequestContext) => {
      if (path.startsWith('/runner-llm/'))
        return handleRunnerLlmControl(request, env, env.RUNNER_CALLBACK_TOKEN);
      const runnerOperation = operations[path];
      if (runnerOperation !== undefined) {
        const isClaimHead = path === '/runner-claim' && request.method === 'HEAD';
        if (request.method !== 'POST' && !isClaimHead)
          return Effect.succeed(new Response(null, { status: 405 }));
        if (!runnerAuthorized(request, env))
          return Effect.succeed(new Response(null, { status: 401 }));
        return withCore(
          (core) => (isClaimHead ? core.readRunnerConcurrency() : runnerOperation(core, request)),
          context,
        ).pipe(
          Effect.catch(() => Effect.succeed(new Response(null, { status: 503 }))),
          Effect.catchDefect(() => Effect.succeed(new Response(null, { status: 503 }))),
        );
      }
      return undefined;
    };
  const dashboardRead = (request: Request, url: URL) => {
    const path = url.pathname;
    if (path === '/api/dashboard-config' && request.method === 'GET')
      return withCore((core) => core.dashboardConfig());
    const publicRead =
      path === '/api/dashboard'
        ? () => withCore((core) => core.dashboardOverview())
        : path === '/api/jobs'
          ? () => withCore((core) => core.listPublicJobs(url.searchParams))
          : /^\/api\/jobs\/[^/]+$/.test(path)
            ? () => withCore((core) => core.publicJobDetail(path.slice('/api/jobs/'.length)))
            : undefined;
    if (request.method === 'GET' && publicRead !== undefined)
      return publicRead().pipe(
        Effect.catch(() => Effect.succeed(emptyNoStore(503))),
        Effect.catchDefect(() => Effect.succeed(emptyNoStore(503))),
      );
    return undefined;
  };
  const githubEdge = (): Edge => {
    const runner = runnerRoutes({
      ...runnerOperations,
      '/runner-read-token': (core, request) => core.renewRunnerReadToken(request),
    });
    return (request, url, context) => {
      const path = url.pathname;
      const machine = runner(request, path, context);
      if (machine) return machine;
      if (path === '/api/session') return Effect.tryPromise(() => sessionViewer(request, env));
      if (path.startsWith('/auth/')) return Effect.tryPromise(() => authRoute(request, env));
      if (path === '/api/model-settings') return modelSettings(request, env);
      const cancel = /^\/api\/jobs\/([A-Za-z0-9._~-]{1,128})\/cancel$/.exec(path);
      if (cancel) {
        if (request.method !== 'POST') return Effect.succeed(noStore(405));
        const origin = canonicalDashboardOrigin(env.DASHBOARD_ORIGIN);
        if (!origin || url.origin !== origin || request.headers.get('origin') !== origin)
          return Effect.succeed(noStore(403));
        return Effect.gen(function* () {
          const operator = yield* Effect.tryPromise(() =>
            requireOperator(
              request,
              env,
              'This GitHub account is not authorized to cancel reviews.',
            ),
          );
          if (operator instanceof Response) return operator;
          const response = yield* withCore(
            (core) => core.cancelReview(cancel[1], operator.id),
            context,
          );
          if (response.ok && context)
            context.waitUntil(
              runCore((core) => core.reconcileCancellations(Date.now(), cancel[1]), context),
            );
          return response;
        }).pipe(
          Effect.catch(() =>
            Effect.succeed(
              noStore(503, { error: 'Review cancellation is temporarily unavailable.' }),
            ),
          ),
          Effect.catchDefect(() =>
            Effect.succeed(
              noStore(503, { error: 'Review cancellation is temporarily unavailable.' }),
            ),
          ),
        );
      }
      const effortDetail = /^\/api\/jobs\/([A-Za-z0-9._~-]{1,128})\/effort-details$/.exec(path);
      if (effortDetail) {
        if (request.method !== 'GET') return Effect.succeed(noStore(405));
        return Effect.gen(function* () {
          const operator = yield* Effect.tryPromise(() =>
            requireOperator(
              request,
              env,
              'This GitHub account is not authorized to inspect review requests.',
            ),
          );
          if (operator instanceof Response) return operator;
          return yield* withCore((core) =>
            core.effortDetail(
              effortDetail[1],
              url.searchParams.get('cursor') ?? undefined,
              url.searchParams.get('route') ?? undefined,
            ),
          );
        }).pipe(
          Effect.catch(() =>
            Effect.succeed(
              noStore(503, { error: 'Effort request details are temporarily unavailable.' }),
            ),
          ),
          Effect.catchDefect(() =>
            Effect.succeed(
              noStore(503, { error: 'Effort request details are temporarily unavailable.' }),
            ),
          ),
        );
      }
      if (path === '/api/review-configuration/catalog') {
        if (request.method !== 'GET') return Effect.succeed(new Response(null, { status: 405 }));
        if (
          !env.REVIEW_CONFIGURATION_TOKEN?.trim() ||
          request.headers.get('authorization') !== 'Bearer ' + env.REVIEW_CONFIGURATION_TOKEN
        )
          return Effect.succeed(new Response(null, { status: 401 }));
        if (!env.INFERENCE_RELAY) return Effect.succeed(new Response(null, { status: 503 }));
        const params = url.searchParams;
        const detail = (name: string) => ['1', 'true'].includes(params.get(name) ?? '');
        const includeModels = detail('models') || detail('includeModels');
        return Effect.promise(async () =>
          Response.json(
            await env.INFERENCE_RELAY!.catalog(includeModels ? { includeModels: true } : undefined),
            { headers: { 'cache-control': 'no-store' } },
          ),
        ).pipe(
          Effect.catch(() => Effect.succeed(new Response(null, { status: 503 }))),
          Effect.catchDefect(() => Effect.succeed(new Response(null, { status: 503 }))),
        );
      }
      if (path === '/api/review-configuration')
        return withCore((core) => core.reviewConfiguration(request)).pipe(
          Effect.catch(() => Effect.succeed(emptyNoStore(503))),
          Effect.catchDefect(() => Effect.succeed(emptyNoStore(503))),
        );
      const read = dashboardRead(request, url);
      if (read) return read;
      if (path === '/api/model-settings/effort-reset')
        return Effect.succeed(new Response(null, { status: 404 }));
      if (
        request.method === 'POST' &&
        (path === '/' || path === '/webhooks/github' || path.startsWith('/api/'))
      )
        return withCore((core) => core.handleWebhook(request), context);
      if (path.startsWith('/api/')) return Effect.succeed(new Response(null, { status: 405 }));
      if (path.startsWith('/auth/') || path.startsWith('/runner-'))
        return Effect.succeed(new Response(null, { status: 404 }));
      return Effect.succeed(null);
    };
  };
  const giteaEdge = (): Edge => {
    const runner = runnerRoutes(runnerOperations);
    return (request, url, context) => {
      const path = url.pathname;
      if (request.method === 'POST' && path === '/webhooks/gitea')
        return withCore((core) => core.handleWebhook(request), context);
      if (
        request.method === 'POST' ||
        (request.method === 'HEAD' && path === '/runner-claim') ||
        path.startsWith('/runner-llm/')
      ) {
        const machine = runner(request, path, context);
        if (machine) return machine;
      }
      return Effect.gen(function* () {
        const login = yield* Effect.promise(async () => {
          if (!dependencies.readerLogin) return accessLogin(request, env, dependencies);
          try {
            return await dependencies.readerLogin(request);
          } catch {
            return undefined;
          }
        });
        if (!login) return emptyNoStore(401);
        if (path === '/api/session')
          return request.method === 'GET'
            ? noStore(200, { signedIn: true, account: { login }, operator: false })
            : emptyNoStore(405);
        const read = dashboardRead(request, url);
        if (read) return yield* read;
        if (
          path.startsWith('/api/') ||
          path.startsWith('/auth/') ||
          path.startsWith('/runner-') ||
          path.startsWith('/webhooks/')
        )
          return emptyNoStore(404);
        return null;
      });
    };
  };
  const edge = scmPlatform(env) === 'gitea' ? giteaEdge() : githubEdge();
  const handle = (request: Request, context?: RequestContext) =>
    Effect.runPromise(Effect.suspend(() => edge(request, new URL(request.url), context)));

  return {
    handle,
    async fetch(request: Request, context?: RequestContext): Promise<Response> {
      return (await handle(request, context)) ?? new Response(null, { status: 404 });
    },
  };
}

export async function runApplicationScheduled(
  controller: { scheduledTime: number },
  env: CoreWorkerEnv,
): Promise<void> {
  const scheduled = Effect.gen(function* () {
    const core = yield* CoreRuntime;
    const [metadata, relay, recoveries] = yield* Effect.all(
      [
        core.refreshMetadata().pipe(Effect.catchDefect((defect) => Effect.fail(defect))),
        core
          .refreshCatalog(controller.scheduledTime)
          .pipe(Effect.catchDefect((defect) => Effect.fail(defect))),
        core
          .reconcileRecoveries(controller.scheduledTime)
          .pipe(Effect.catchDefect((defect) => Effect.fail(defect))),
      ],
      { mode: 'result', concurrency: 'unbounded' },
    );
    if (Result.isFailure(relay)) {
      yield* Effect.promise(async () => {
        try {
          await createCloudflareOperationalLog().record({
            phase: 'relay',
            outcome: 'refresh_failed',
          });
        } catch {
          // Operational logging is best-effort and cannot skip recovery reporting.
        }
      });
    }
    const failures: unknown[] = [];
    const labels: string[] = [];
    if (Result.isFailure(metadata)) {
      failures.push(metadata.failure);
      labels.push('metadata refresh');
    }
    if (Result.isFailure(recoveries)) {
      failures.push(recoveries.failure);
      labels.push('review recovery');
    }
    if (failures.length === 1) return yield* Effect.fail(failures[0]);
    if (failures.length > 1)
      return yield* Effect.fail(
        new AggregateError(failures, `Scheduled reconciliation failed: ${labels.join(', ')}`),
      );
  });
  await Effect.runPromise(scheduled.pipe(Effect.provide(CoreRuntime.layer(env))));
}
