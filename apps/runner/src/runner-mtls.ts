import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import { isIP } from 'node:net';
import { createSecureContext, type TLSSocket } from 'node:tls';
import { requestFor } from './node-request';

const JOB_PATH = /^\/jobs\/([A-Za-z0-9._~-]+)$/;
const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const SETTING_NAMES = {
  bindAddress: 'RUNNER_MTLS_BIND_ADDRESS',
  port: 'RUNNER_MTLS_PORT',
  serverName: 'RUNNER_MTLS_SERVER_NAME',
  serverCertFile: 'RUNNER_MTLS_SERVER_CERT_FILE',
  serverKeyFile: 'RUNNER_MTLS_SERVER_KEY_FILE',
  clientCaFile: 'RUNNER_MTLS_CLIENT_CA_FILE',
} as const;

const isWildcardAddress = (address: string): boolean => {
  if (isIP(address) === 4) return address.split('.').every((part) => Number(part) === 0);
  const normalized = new URL(`http://[${address}]/`).hostname;
  return normalized === '[::]' || normalized === '[::ffff:0:0]';
};

export type RunnerMtlsSettings = {
  readonly bindAddress: string;
  readonly port: number;
  readonly serverName: string;
  readonly serverCertFile: string;
  readonly serverKeyFile: string;
  readonly clientCaFile: string;
};

export type RunnerRequestHandler = (request: Request) => Promise<Response>;

export type RunnerMtlsListener = {
  readonly port: number;
  readonly close: () => Promise<void>;
};

const requireSetting = (env: NodeJS.ProcessEnv, key: string, name: string): string => {
  const raw = env[key];
  if (raw === undefined) throw new Error(`Runner mTLS requires ${name}`);
  const value = raw.trim();
  if (value.length === 0) throw new Error(`Runner mTLS requires a non-empty ${name}`);
  return value;
};

export const loadRunnerMtlsSettings = (
  env: NodeJS.ProcessEnv = process.env,
): RunnerMtlsSettings | undefined => {
  const entries = Object.values(SETTING_NAMES);
  const configured = entries.filter((name) => env[name] !== undefined);
  if (configured.length === 0) return undefined;
  const missing = entries.filter((name) => env[name] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `Runner mTLS settings must be configured together; missing ${missing.join(', ')}`,
    );
  }
  const bindAddress = requireSetting(env, SETTING_NAMES.bindAddress, SETTING_NAMES.bindAddress);
  if (isIP(bindAddress) === 0) {
    throw new Error('RUNNER_MTLS_BIND_ADDRESS must be an explicit IP address');
  }
  if (isWildcardAddress(bindAddress)) {
    throw new Error('RUNNER_MTLS_BIND_ADDRESS must not be a wildcard address');
  }
  const rawPort = requireSetting(env, SETTING_NAMES.port, SETTING_NAMES.port);
  if (!/^\d+$/.test(rawPort)) {
    throw new Error('RUNNER_MTLS_PORT must be an integer between 1 and 65535');
  }
  const port = Number(rawPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('RUNNER_MTLS_PORT must be an integer between 1 and 65535');
  }
  const rawServerName = requireSetting(env, SETTING_NAMES.serverName, SETTING_NAMES.serverName);
  if (isIP(rawServerName) !== 0 || !HOSTNAME.test(rawServerName)) {
    throw new Error('RUNNER_MTLS_SERVER_NAME must be a DNS hostname');
  }
  if (env.RUNNER_AUTH_TOKEN === undefined || env.RUNNER_AUTH_TOKEN.length === 0) {
    throw new Error('Runner mTLS requires the existing RUNNER_AUTH_TOKEN');
  }
  return {
    bindAddress,
    port,
    serverName: rawServerName.toLowerCase(),
    serverCertFile: requireSetting(env, SETTING_NAMES.serverCertFile, SETTING_NAMES.serverCertFile),
    serverKeyFile: requireSetting(env, SETTING_NAMES.serverKeyFile, SETTING_NAMES.serverKeyFile),
    clientCaFile: requireSetting(env, SETTING_NAMES.clientCaFile, SETTING_NAMES.clientCaFile),
  };
};

const readCredential = (key: string, file: string): Buffer => {
  try {
    const contents = readFileSync(file);
    if (contents.length === 0) throw new Error('empty');
    return contents;
  } catch {
    throw new Error(`Runner mTLS could not read ${key}`);
  }
};

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const writeResponse = async (response: ServerResponse, result: Response): Promise<void> => {
  response.statusCode = result.status;
  result.headers.forEach((value, name) => response.setHeader(name, value));
  response.end(Buffer.from(await result.arrayBuffer()));
};

export const startRunnerMtlsListener = async ({
  env = process.env,
  handle,
}: {
  env?: NodeJS.ProcessEnv;
  handle: RunnerRequestHandler;
}): Promise<RunnerMtlsListener | undefined> => {
  const settings = loadRunnerMtlsSettings(env);
  if (settings === undefined) return undefined;

  const serverCert = readCredential(SETTING_NAMES.serverCertFile, settings.serverCertFile);
  const serverKey = readCredential(SETTING_NAMES.serverKeyFile, settings.serverKeyFile);
  const clientCa = readCredential(SETTING_NAMES.clientCaFile, settings.clientCaFile);
  const secureContext = createSecureContext({
    cert: serverCert,
    key: serverKey,
    ca: clientCa,
  });

  const server = createServer(
    {
      cert: serverCert,
      key: serverKey,
      ca: clientCa,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      SNICallback: (servername, callback) => {
        if (servername.toLowerCase() !== settings.serverName) {
          callback(new Error('unexpected server name'));
          return;
        }
        callback(null, secureContext);
      },
    },
    async (request: IncomingMessage, response: ServerResponse) => {
      try {
        const socket = request.socket as TLSSocket;
        const servername = socket.servername;
        if (typeof servername !== 'string' || servername.toLowerCase() !== settings.serverName) {
          socket.destroy();
          return;
        }
        const address = server.address();
        const boundPort =
          typeof address === 'object' && address !== null ? address.port : settings.port;
        const host = request.headers.host;
        const allowedHosts = new Set([settings.serverName, `${settings.serverName}:${boundPort}`]);
        if (typeof host !== 'string' || !allowedHosts.has(host.toLowerCase())) {
          await writeResponse(response, json(421, { error: 'misdirected request' }));
          return;
        }
        const rawUrl = request.url;
        const match = rawUrl === undefined ? null : JOB_PATH.exec(rawUrl);
        if (
          match === null ||
          match[1] === '.' ||
          match[1] === '..' ||
          request.method !== 'DELETE'
        ) {
          await writeResponse(response, json(404, { error: 'not found' }));
          return;
        }
        const converted = await requestFor(request, `https://${host}${rawUrl}`);
        if (converted === undefined) {
          await writeResponse(response, json(413, { error: 'request too large' }));
          return;
        }
        const result = await handle(converted);
        await writeResponse(response, result);
      } catch {
        if (!response.headersSent) {
          response.statusCode = 500;
          response.end();
        } else {
          response.destroy();
        }
      }
    },
  );
  server.on('tlsClientError', (_error, socket) => {
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(settings.port, settings.bindAddress);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : settings.port;
  let closed = false;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        closed = true;
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
};
