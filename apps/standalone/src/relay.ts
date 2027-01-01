import { mkdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { createSecureContext } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { canonicalDashboardOrigin } from '../../../packages/contracts/src/index';
import { RelayCatalogSources } from '../../inference-worker/src/catalog-config';
import { InferenceService, type InferenceWorkerEnv } from '../../inference-worker/src/service';
import { createRelayControlHandler } from './relay-control';
import { createNodeHttpBridge } from './relay-http';
import { scheduleHourlySweep } from './relay-sweep';
import { openStandaloneDatabase, type StandaloneDatabase } from './sqlite';

const DEFAULT_DATA_DIRECTORY = '/data';
const DEFAULT_TLS_CERT = '/run/secrets/tls.crt';
const DEFAULT_TLS_KEY = '/run/secrets/tls.key';
const DEFAULT_CONTROL_TOKEN = '/run/secrets/RELAY_CONTROL_TOKEN';
const DEFAULT_GATEWAY_RUN_TOKEN = '/run/secrets/AI_GATEWAY_RUN_TOKEN';
const DEFAULT_LISTEN_HOST = '0.0.0.0';
const DEFAULT_LISTEN_PORT = 8443;
const DEFAULT_DRAIN_TIMEOUT_MS = 3_000;
const GATEWAY_IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NO_STORE = { 'cache-control': 'no-store' } as const;

type Environment = Readonly<Record<string, string | undefined>>;

export interface RelayServeOptions {
  readonly env?: Environment;
  readonly dataDirectory?: string;
  readonly databasePath?: string;
  readonly tlsCertPath?: string;
  readonly tlsKeyPath?: string;
  readonly controlTokenPath?: string;
  readonly gatewayRunTokenPath?: string;
  readonly listenHost?: string;
  readonly listenPort?: number;
  readonly drainTimeoutMs?: number;
}

export interface RunningRelay {
  readonly inferenceOrigin: string;
  readonly controlUrl: string;
  readonly dataServer: HttpsServer;
  readonly controlServer: HttpServer;
  readonly dataAddress: AddressInfo;
  readonly controlAddress: AddressInfo;
  readonly service: InferenceService;
  readonly database: StandaloneDatabase;
  readonly databasePath: string;
  readonly close: (options?: { readonly timeoutMs?: number }) => Promise<void>;
}

const readSecretFile = (path: string, label: string): string => {
  let value: string;
  try {
    value = readFileSync(path, 'utf8').trim();
  } catch {
    throw new Error(`${label} secret is unreadable`);
  }
  if (value.length === 0 || /[\r\n]/.test(value)) throw new Error(`${label} secret is invalid`);
  return value;
};

const requiredEnv = (env: Environment, name: string): string => {
  const value = env[name]?.trim();
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`);
  return value;
};

const parseControlUrl = (
  value: string,
): { readonly origin: string; readonly host: string; readonly port: number } => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('RELAY_CONTROL_URL must be an absolute HTTP URL');
  }
  if (
    url.protocol !== 'http:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname === ''
  )
    throw new Error('RELAY_CONTROL_URL must be an HTTP origin without credentials or path');
  if (url.hostname === '0.0.0.0' || url.hostname === '::' || url.hostname === '[::]')
    throw new Error('RELAY_CONTROL_URL must bind a dedicated internal IP address');
  const port = url.port === '' ? 80 : Number(url.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error('RELAY_CONTROL_URL has an invalid port');
  return { origin: url.origin, host: url.hostname, port };
};

const validateCatalogSources = (value: string): void => {
  try {
    Schema.decodeUnknownSync(Schema.fromJsonString(RelayCatalogSources), {
      onExcessProperty: 'error',
    })(value);
  } catch {
    throw new Error('RELAY_CATALOG_SOURCES is invalid');
  }
};

const nodeUpstreamFetch = (url: string, init: RequestInit): Promise<Response> => {
  const duplex = (init as RequestInit & { readonly duplex?: string }).duplex;
  if (
    init.body !== null &&
    init.body !== undefined &&
    init.body instanceof ReadableStream &&
    duplex === undefined
  )
    return globalThis.fetch(url, { ...init, duplex: 'half' } as RequestInit);
  return globalThis.fetch(url, init);
};

const logBackgroundFailure = () => {
  try {
    console.warn(JSON.stringify({ level: 'warn', message: 'standalone.relay.background_failed' }));
  } catch {
    // Diagnostics never alter relay operation.
  }
};

const listen = (server: HttpsServer | HttpServer, port: number, host: string): Promise<void> =>
  new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

const closeServerOnce = (server: HttpsServer | HttpServer): Promise<void> => {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
};

export const startRelay = async (options: RelayServeOptions = {}): Promise<RunningRelay> => {
  const env = options.env ?? process.env;
  const inferenceOrigin = canonicalDashboardOrigin(requiredEnv(env, 'INFERENCE_ORIGIN'));
  if (inferenceOrigin === null)
    throw new Error('INFERENCE_ORIGIN must be an HTTPS origin without credentials or path');
  const parsedControl = parseControlUrl(requiredEnv(env, 'RELAY_CONTROL_URL'));
  const accountId = requiredEnv(env, 'AI_GATEWAY_ACCOUNT_ID');
  const gatewayId = requiredEnv(env, 'AI_GATEWAY_ID');
  if (!GATEWAY_IDENTITY.test(accountId) || !GATEWAY_IDENTITY.test(gatewayId))
    throw new Error('AI Gateway identity is invalid');
  const catalogSources = requiredEnv(env, 'RELAY_CATALOG_SOURCES');
  validateCatalogSources(catalogSources);

  const dataDirectory = options.dataDirectory ?? DEFAULT_DATA_DIRECTORY;
  const databasePath = options.databasePath ?? join(dataDirectory, 'state.sqlite');
  const controlToken = readSecretFile(
    options.controlTokenPath ?? DEFAULT_CONTROL_TOKEN,
    'RELAY_CONTROL_TOKEN',
  );
  const gatewayRunToken = readSecretFile(
    options.gatewayRunTokenPath ?? DEFAULT_GATEWAY_RUN_TOKEN,
    'AI_GATEWAY_RUN_TOKEN',
  );
  let tlsCert: Buffer;
  let tlsKey: Buffer;
  try {
    tlsCert = readFileSync(options.tlsCertPath ?? DEFAULT_TLS_CERT);
    tlsKey = readFileSync(options.tlsKeyPath ?? DEFAULT_TLS_KEY);
  } catch {
    throw new Error('TLS certificate or key is unreadable');
  }
  const listenHost = options.listenHost ?? DEFAULT_LISTEN_HOST;
  const listenPort = options.listenPort ?? DEFAULT_LISTEN_PORT;
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65_535)
    throw new Error('Relay listen port is invalid');
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  if (drainTimeoutMs < 0) throw new Error('Relay drain timeout must not be negative');
  let tlsContext;
  try {
    tlsContext = createSecureContext({ cert: tlsCert, key: tlsKey });
  } catch {
    throw new Error('TLS certificate or key is invalid');
  }

  mkdirSync(dirname(resolve(databasePath)), { recursive: true, mode: 0o700 });
  const database = openStandaloneDatabase(databasePath, 'inference-worker');

  const background = new Set<Promise<void>>();
  const track = (task: Promise<unknown>): Promise<void> => {
    let tracked: Promise<void>;
    tracked = Promise.resolve(task)
      .then(
        () => undefined,
        () => {
          logBackgroundFailure();
        },
      )
      .finally(() => {
        background.delete(tracked);
      });
    background.add(tracked);
    return tracked;
  };
  const waitUntil = (task: Promise<unknown>): void => {
    void track(task);
  };

  const serviceEnv: InferenceWorkerEnv = {
    RELAY_DB: database,
    RELAY_CATALOG_SOURCES: catalogSources,
    AI_GATEWAY_ACCOUNT_ID: accountId,
    AI_GATEWAY_ID: gatewayId,
    AI_GATEWAY_RUN_TOKEN: gatewayRunToken,
  };
  const service = new InferenceService(serviceEnv, waitUntil, nodeUpstreamFetch);
  const scheduler = scheduleHourlySweep(() => track(service.sweep().then(() => undefined)), {
    onError: logBackgroundFailure,
  });

  const expectedHost = new URL(inferenceOrigin).host.toLowerCase();
  const expectedServername = new URL(inferenceOrigin).hostname.toLowerCase();
  const dataHandler = (request: Request): Response | Promise<Response> => {
    const host = request.headers.get('host');
    if (host === null || host.toLowerCase() !== expectedHost)
      return new Response(null, { status: 421, headers: NO_STORE });
    return service.fetch(request);
  };
  const controlHandler = createRelayControlHandler(service, controlToken);
  const dataBridge = createNodeHttpBridge({ origin: inferenceOrigin, handler: dataHandler });
  const controlBridge = createNodeHttpBridge({
    origin: parsedControl.origin,
    handler: controlHandler,
  });
  const activeRequests = new Set<Promise<void>>();
  const trackRequest = (task: Promise<void>): void => {
    let tracked: Promise<void>;
    tracked = task
      .catch(() => undefined)
      .finally(() => {
        activeRequests.delete(tracked);
      });
    activeRequests.add(tracked);
  };

  const dataServer = createHttpsServer({
    cert: tlsCert,
    key: tlsKey,
    SNICallback(servername, callback) {
      if (servername.toLowerCase() !== expectedServername) {
        callback(new Error('unrecognized SNI'));
        return;
      }
      callback(null, tlsContext);
    },
  });
  const socketServername = (socket: TLSSocket): string =>
    typeof socket.servername === 'string' ? socket.servername.toLowerCase() : '';
  dataServer.on('secureConnection', (socket: TLSSocket) => {
    if (socketServername(socket) !== expectedServername) socket.destroy();
  });
  dataServer.on('tlsClientError', (_error: Error, _socket: Socket) => {
    // TLS client failures are rejected before any request handler runs.
  });
  dataServer.on('request', (request, response) => {
    const socket = request.socket as TLSSocket;
    if (socketServername(socket) !== expectedServername) {
      response.writeHead(421, NO_STORE);
      response.end();
      return;
    }
    trackRequest(dataBridge.handle(request, response));
  });

  const controlServer = createHttpServer();
  controlServer.headersTimeout = 10_000;
  controlServer.requestTimeout = 15_000;
  controlServer.keepAliveTimeout = 5_000;
  controlServer.on('request', (request, response) => {
    trackRequest(controlBridge.handle(request, response));
  });

  try {
    await listen(dataServer, listenPort, listenHost);
    await listen(controlServer, parsedControl.port, parsedControl.host);
  } catch (error) {
    scheduler.stop();
    await Promise.allSettled([closeServerOnce(dataServer), closeServerOnce(controlServer)]);
    database.close();
    throw error;
  }

  const dataAddress = dataServer.address();
  const controlAddress = controlServer.address();
  if (
    typeof dataAddress !== 'object' ||
    dataAddress === null ||
    typeof controlAddress !== 'object' ||
    controlAddress === null
  ) {
    scheduler.stop();
    await Promise.allSettled([closeServerOnce(dataServer), closeServerOnce(controlServer)]);
    database.close();
    throw new Error('Relay server address is unavailable');
  }
  const controlHostForUrl = parsedControl.host.includes(':')
    ? `[${parsedControl.host.replace(/^\[|\]$/g, '')}]`
    : parsedControl.host;
  const controlUrl = `http://${controlHostForUrl}:${controlAddress.port}`;

  const waitForIdle = async (deadline: number): Promise<boolean> => {
    while (activeRequests.size > 0 || background.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const tasks = [...activeRequests, ...background];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, Math.max(1, remaining));
        (timer as unknown as { readonly unref?: () => void }).unref?.();
      });
      await Promise.race([Promise.allSettled(tasks), timeout]);
      if (timer !== undefined) clearTimeout(timer);
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    }
    return true;
  };

  const waitWithTimeout = async (task: Promise<unknown>, milliseconds: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        task.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolveTimeout) => {
          timer = setTimeout(resolveTimeout, milliseconds);
          (timer as unknown as { readonly unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  let closing: Promise<void> | undefined;
  const close = (closeOptions: { readonly timeoutMs?: number } = {}): Promise<void> => {
    if (closing !== undefined) return closing;
    const timeoutMs = closeOptions.timeoutMs ?? drainTimeoutMs;
    if (timeoutMs < 0) return Promise.reject(new Error('Relay drain timeout must not be negative'));
    closing = (async () => {
      scheduler.stop();
      const serverClosures = [closeServerOnce(dataServer), closeServerOnce(controlServer)];
      dataServer.closeIdleConnections();
      controlServer.closeIdleConnections();
      const deadline = Date.now() + timeoutMs;
      const drained = await waitForIdle(deadline);
      if (!drained) {
        dataBridge.abortAll();
        controlBridge.abortAll();
        dataServer.closeAllConnections();
        controlServer.closeAllConnections();
        const forceDeadline = Date.now() + Math.max(20, Math.min(250, Math.floor(timeoutMs / 4)));
        await waitForIdle(forceDeadline);
      }
      await waitWithTimeout(
        Promise.allSettled(serverClosures),
        Math.max(20, Math.min(250, timeoutMs)),
      );
      dataServer.closeAllConnections();
      controlServer.closeAllConnections();
      database.close();
    })();
    return closing;
  };

  return {
    inferenceOrigin,
    controlUrl,
    dataServer,
    controlServer,
    dataAddress,
    controlAddress,
    service,
    database,
    databasePath,
    close,
  };
};

export const main = async (): Promise<void> => {
  const relay = await startRelay();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void relay.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
};

const invokedPath = process.argv[1] === undefined ? null : resolve(process.argv[1]);
if (invokedPath !== null && invokedPath === resolve(fileURLToPath(import.meta.url))) {
  main().catch(() => {
    try {
      console.error(JSON.stringify({ level: 'error', message: 'standalone.relay.startup_failed' }));
    } catch {
      // Startup still fails with a non-zero exit code.
    }
    process.exitCode = 1;
  });
}
