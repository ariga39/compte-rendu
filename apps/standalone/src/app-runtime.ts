import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CoreWorkerEnv, R2BucketLike } from '../../core/src/core-worker';
import type { ApplicationEnv } from '../../dashboard/src/lib/server/application';
import { createGiteaBinding, createRunnerBinding } from './app-bindings';
import { loadStandaloneConfig, type StandaloneConfig } from './app-config';
import {
  createStandaloneServer,
  type DashboardHandler,
  type StandaloneServer,
  type StandaloneServerOptions,
} from './app-http';
import { createFileEvidenceBucket } from './evidence';
import { createRelayClient } from './relay-client';
import { openStandaloneDatabase, type StandaloneDatabase } from './sqlite';

export type StandaloneServerOverrides = Partial<
  Pick<
    StandaloneServerOptions,
    | 'createApplication'
    | 'runScheduled'
    | 'rateLimit'
    | 'webhookRateLimit'
    | 'logger'
    | 'startScheduler'
  >
>;

export interface StandaloneApplicationEnvironment {
  readonly config: StandaloneConfig;
  readonly database: StandaloneDatabase;
  readonly evidence: R2BucketLike;
  readonly relay: NonNullable<CoreWorkerEnv['INFERENCE_RELAY']>;
}

export const createStandaloneApplicationEnv = (
  input: StandaloneApplicationEnvironment,
): ApplicationEnv => {
  const { config, database, evidence, relay } = input;
  const giteaBinding = createGiteaBinding(config.giteaBaseUrl);
  const runnerBinding = createRunnerBinding(config.runnerOrigin, {
    ca: config.secrets.runnerCa,
    cert: config.secrets.runnerClientCert,
    key: config.secrets.runnerClientKey,
  });
  return {
    REVIEW_DB: database,
    EVIDENCE_BUCKET: evidence,
    SCM_PLATFORM: 'gitea',
    WEBHOOK_SECRET: config.secrets.webhookSecret,
    GITEA_ALLOWED_REPOSITORY_IDS: config.giteaAllowedRepositoryIds,
    GITEA_BASE_URL: config.giteaBaseUrl,
    ...(config.giteaPublicUrl === undefined ? {} : { GITEA_PUBLIC_URL: config.giteaPublicUrl }),
    GITEA_BOT_TOKEN: config.secrets.giteaBotToken,
    GITEA: giteaBinding,
    DASHBOARD_ORIGIN: config.dashboardOrigin,
    RUNNER_CALLBACK_TOKEN: config.secrets.runnerCallbackToken,
    RUNNER_AUTH_TOKEN: config.secrets.runnerAuthToken,
    RUNNER: runnerBinding,
    INFERENCE_RELAY: relay,
    RELAY_DEFAULT_MODEL_ROUTE: config.relayDefaultModelRoute,
  };
};

export const loadDashboardHandler = async (
  dashboardOrigin: string,
  workingDirectory = process.cwd(),
): Promise<DashboardHandler> => {
  process.env.ORIGIN = dashboardOrigin;
  const handlerUrl = pathToFileURL(join(workingDirectory, 'apps/dashboard/build/handler.js')).href;
  let module: { readonly handler?: unknown };
  try {
    module = (await import(handlerUrl)) as { readonly handler?: unknown };
  } catch {
    throw new Error('Standalone dashboard handler could not be loaded');
  }
  if (typeof module.handler !== 'function') {
    throw new Error('Standalone dashboard handler is unavailable');
  }
  return module.handler as DashboardHandler;
};

export interface StandaloneRuntimeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly secretsRoot?: string;
  readonly dataRoot?: string;
  readonly loadDashboardHandler?: (dashboardOrigin: string) => Promise<DashboardHandler>;
  readonly serverOptions?: StandaloneServerOverrides;
}

export interface StandaloneRuntime {
  readonly config: StandaloneConfig;
  readonly env: ApplicationEnv;
  readonly database: StandaloneDatabase;
  readonly server: StandaloneServer;
  close(timeoutMs?: number): Promise<{ readonly drained: boolean }>;
}

export const createStandaloneRuntime = async (
  options: StandaloneRuntimeOptions = {},
): Promise<StandaloneRuntime> => {
  const config = loadStandaloneConfig({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.secretsRoot === undefined ? {} : { secretsRoot: options.secretsRoot }),
    ...(options.dataRoot === undefined ? {} : { dataRoot: options.dataRoot }),
  });
  const loadHandler =
    options.loadDashboardHandler ?? ((origin: string) => loadDashboardHandler(origin));
  const dashboardHandler = await loadHandler(config.dashboardOrigin);

  mkdirSync(config.dataRoot, { recursive: true, mode: 0o700 });
  const database = openStandaloneDatabase(config.databasePath, 'core');
  let evidence: R2BucketLike;
  try {
    evidence = createFileEvidenceBucket(config.evidencePath);
  } catch (error) {
    database.close();
    throw error;
  }
  try {
    const relay = createRelayClient(config.relayControlUrl, config.secrets.relayControlToken);
    const env = createStandaloneApplicationEnv({
      config,
      database,
      evidence,
      relay,
    });
    const server = createStandaloneServer({
      env,
      dashboardOrigin: config.dashboardOrigin,
      tls: { cert: config.secrets.tlsCert, key: config.secrets.tlsKey },
      readers: config.secrets.readers,
      dashboardHandler,
      ...options.serverOptions,
    });
    return {
      config,
      env,
      database,
      server,
      async close(timeoutMs) {
        const result = await server.drain(timeoutMs);
        try {
          database.close();
        } catch {
          // Preserve the drain result if SQLite was already closed.
        }
        return result;
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
};
