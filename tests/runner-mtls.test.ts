import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRunner } from '../apps/runner/src/runner';
import { startRunnerMtlsListener } from '../apps/runner/src/runner-mtls';

const token = 'runner-mtls-test-token';
const serverName = 'runner.internal';
const modelConfig = JSON.stringify({
  id: 'opencode-go/deepseek-flash',
  baseUrl: 'https://inference.example/v1',
  definition: {
    name: 'DeepSeek V4.1 Flash',
    reasoning: true,
    interleaved: { field: 'reasoning_content' },
    limit: { context: 1000000, output: 384000 },
    cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
  },
});

type CertificateSet = {
  readonly directory: string;
  readonly serverCa: Buffer;
  readonly serverCertFile: string;
  readonly serverKeyFile: string;
  readonly clientCaFile: string;
  readonly clientCert: Buffer;
  readonly clientKey: Buffer;
  readonly wrongClientCert: Buffer;
  readonly wrongClientKey: Buffer;
};

let certificates: CertificateSet;

const openssl = (directory: string, args: readonly string[]) => {
  execFileSync('openssl', args, { cwd: directory, stdio: 'pipe' });
};

const createCertificates = (): CertificateSet => {
  const directory = mkdtempSync(join(tmpdir(), 'compte-rendu-runner-mtls-'));
  const path = (name: string) => join(directory, name);

  openssl(directory, [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'server-ca.key',
    '-out',
    'server-ca.crt',
    '-days',
    '2',
    '-subj',
    '/CN=Runner server test CA',
  ]);
  openssl(directory, [
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
    '-subj',
    `/CN=${serverName}`,
    '-addext',
    `subjectAltName=DNS:${serverName}`,
    '-addext',
    'extendedKeyUsage=serverAuth',
  ]);
  openssl(directory, [
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'server-ca.crt',
    '-CAkey',
    'server-ca.key',
    '-CAcreateserial',
    '-out',
    'server.crt',
    '-days',
    '2',
    '-copy_extensions',
    'copy',
  ]);
  openssl(directory, [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'client-ca.key',
    '-out',
    'client-ca.crt',
    '-days',
    '2',
    '-subj',
    '/CN=Runner client test CA',
  ]);
  const issueClient = (prefix: string, ca: string) => {
    openssl(directory, [
      'req',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      `${prefix}.key`,
      '-out',
      `${prefix}.csr`,
      '-subj',
      '/CN=standalone-compose',
      '-addext',
      'extendedKeyUsage=clientAuth',
    ]);
    openssl(directory, [
      'x509',
      '-req',
      '-in',
      `${prefix}.csr`,
      '-CA',
      `${ca}.crt`,
      '-CAkey',
      `${ca}.key`,
      '-CAcreateserial',
      '-out',
      `${prefix}.crt`,
      '-days',
      '2',
      '-copy_extensions',
      'copy',
    ]);
  };
  issueClient('client', 'client-ca');
  issueClient('wrong-client', 'server-ca');
  writeFileSync(path('server.ext'), 'subjectAltName=DNS:runner.internal\n');
  return {
    directory,
    serverCa: readFileSync(path('server-ca.crt')),
    serverCertFile: path('server.crt'),
    serverKeyFile: path('server.key'),
    clientCaFile: path('client-ca.crt'),
    clientCert: readFileSync(path('client.crt')),
    clientKey: readFileSync(path('client.key')),
    wrongClientCert: readFileSync(path('wrong-client.crt')),
    wrongClientKey: readFileSync(path('wrong-client.key')),
  };
};

beforeAll(() => {
  certificates = createCertificates();
});

afterAll(() => {
  rmSync(certificates.directory, { recursive: true, force: true });
});

const baseEnv = (overrides: Record<string, string | undefined> = {}) => ({
  RUNNER_AUTH_TOKEN: token,
  RUNNER_MTLS_BIND_ADDRESS: '127.0.0.1',
  RUNNER_MTLS_PORT: '8443',
  RUNNER_MTLS_SERVER_NAME: serverName,
  RUNNER_MTLS_SERVER_CERT_FILE: certificates.serverCertFile,
  RUNNER_MTLS_SERVER_KEY_FILE: certificates.serverKeyFile,
  RUNNER_MTLS_CLIENT_CA_FILE: certificates.clientCaFile,
  ...overrides,
});

const recordingHandler = () => {
  const received: Request[] = [];
  const handle = async (request: Request) => {
    received.push(request);
    return Response.json({ status: 'stop requested' }, { status: 202 });
  };
  return { received, handle };
};

type ClientOptions = {
  readonly port: number;
  readonly path?: string;
  readonly method?: string;
  readonly host?: string;
  readonly authorization?: string | null;
  readonly servername?: string | false;
  readonly client?: { readonly cert: Buffer; readonly key: Buffer } | 'none' | 'wrong';
  readonly rejectUnauthorized?: boolean;
  readonly headers?: Record<string, string>;
};

const send = (options: ClientOptions) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const client =
      options.client === 'none'
        ? undefined
        : options.client === 'wrong'
          ? { cert: certificates.wrongClientCert, key: certificates.wrongClientKey }
          : (options.client ?? { cert: certificates.clientCert, key: certificates.clientKey });
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'DELETE',
        path: options.path ?? '/jobs/job-one',
        ...(options.servername === false ? {} : { servername: options.servername ?? serverName }),
        ca: certificates.serverCa,
        ...(client === undefined ? {} : { cert: client.cert, key: client.key }),
        rejectUnauthorized: options.rejectUnauthorized ?? true,
        agent: false,
        headers: {
          host: options.host ?? `${serverName}:${options.port}`,
          ...(options.authorization === null
            ? {}
            : { authorization: options.authorization ?? `Bearer ${token}` }),
          ...options.headers,
        },
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.setTimeout(3_000, () => request.destroy(new Error('request timed out')));
    request.on('error', reject);
    request.end();
  });

const sendWithoutSni = (port: number) =>
  new Promise<string>((resolve) => {
    let received = '';
    const socket = tlsConnect(
      {
        host: '127.0.0.1',
        port,
        ca: certificates.serverCa,
        cert: certificates.clientCert,
        key: certificates.clientKey,
        rejectUnauthorized: true,
      },
      () => {
        socket.write(
          `DELETE /jobs/job-one HTTP/1.1\r\nHost: ${serverName}:${port}\r\n` +
            `Authorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
        );
      },
    );
    socket.setTimeout(3_000, () => socket.destroy(new Error('request timed out')));
    socket.on('data', (chunk) => {
      received += chunk.toString();
    });
    socket.on('error', () => resolve(received));
    socket.on('close', () => resolve(received));
  });

const availablePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

const start = async (
  env: Record<string, string | undefined>,
  handle: (request: Request) => Promise<Response>,
) => {
  const listener = await startRunnerMtlsListener({
    env: { ...env, RUNNER_MTLS_PORT: String(await availablePort()) },
    handle,
  });
  if (listener === undefined) throw new Error('expected mTLS listener');
  return listener;
};

describe('Runner LAN mTLS listener', () => {
  it('stays disabled when no mTLS setting is present', async () => {
    const { handle, received } = recordingHandler();
    await expect(
      startRunnerMtlsListener({ env: { RUNNER_AUTH_TOKEN: token }, handle }),
    ).resolves.toBeUndefined();
    expect(received).toEqual([]);
  });

  it.each([
    'RUNNER_MTLS_BIND_ADDRESS',
    'RUNNER_MTLS_PORT',
    'RUNNER_MTLS_SERVER_NAME',
    'RUNNER_MTLS_SERVER_CERT_FILE',
    'RUNNER_MTLS_SERVER_KEY_FILE',
    'RUNNER_MTLS_CLIENT_CA_FILE',
  ])('fails closed when %s is missing or empty', async (missing) => {
    const { handle, received } = recordingHandler();
    const missingEnv = baseEnv();
    delete missingEnv[missing as keyof typeof missingEnv];
    await expect(startRunnerMtlsListener({ env: missingEnv, handle })).rejects.toThrow();
    await expect(
      startRunnerMtlsListener({ env: baseEnv({ [missing]: ' ' }), handle }),
    ).rejects.toThrow();
    expect(received).toEqual([]);
  });

  it('requires the existing Runner bearer token and valid listener settings', async () => {
    const { handle } = recordingHandler();
    await expect(
      startRunnerMtlsListener({ env: baseEnv({ RUNNER_AUTH_TOKEN: undefined }), handle }),
    ).rejects.toThrow(/RUNNER_AUTH_TOKEN/);
    for (const invalid of [
      { RUNNER_MTLS_BIND_ADDRESS: 'not-an-address' },
      { RUNNER_MTLS_BIND_ADDRESS: '0.0.0.0' },
      { RUNNER_MTLS_BIND_ADDRESS: '::' },
      { RUNNER_MTLS_BIND_ADDRESS: '0::' },
      { RUNNER_MTLS_BIND_ADDRESS: '0:0:0:0:0:0:0:0' },
      { RUNNER_MTLS_BIND_ADDRESS: '::ffff:0.0.0.0' },
      { RUNNER_MTLS_PORT: '0' },
      { RUNNER_MTLS_PORT: '70000' },
      { RUNNER_MTLS_PORT: 'abc' },
      { RUNNER_MTLS_SERVER_NAME: '127.0.0.1' },
      { RUNNER_MTLS_SERVER_NAME: 'bad name' },
      { RUNNER_MTLS_SERVER_NAME: 'runner.internal.' },
      { RUNNER_MTLS_SERVER_CERT_FILE: join(certificates.directory, 'missing.crt') },
      { RUNNER_MTLS_CLIENT_CA_FILE: join(certificates.directory, 'missing-ca.crt') },
    ]) {
      await expect(startRunnerMtlsListener({ env: baseEnv(invalid), handle })).rejects.toThrow();
    }
  });

  it('accepts an authenticated DELETE for one job over real loopback mTLS', async () => {
    const { handle, received } = recordingHandler();
    const listener = await start(baseEnv(), handle);
    try {
      const response = await send({
        port: listener.port,
        headers: { 'x-compte-rendu-claim-deadline': '12345678' },
      });
      expect(response).toEqual({ status: 202, body: '{"status":"stop requested"}' });
      expect(received).toHaveLength(1);
      const forwarded = received[0]!;
      expect(forwarded.method).toBe('DELETE');
      expect(new URL(forwarded.url).protocol).toBe('https:');
      expect(new URL(forwarded.url).hostname).toBe(serverName);
      expect(new URL(forwarded.url).pathname).toBe('/jobs/job-one');
      expect(forwarded.headers.get('authorization')).toBe(`Bearer ${token}`);
      expect(forwarded.headers.get('x-compte-rendu-claim-deadline')).toBe('12345678');
    } finally {
      await listener.close();
    }
  });

  it('accepts the configured server name without a port in Host', async () => {
    const { handle, received } = recordingHandler();
    const listener = await start(baseEnv(), handle);
    try {
      const response = await send({ port: listener.port, host: serverName });
      expect(response.status).toBe(202);
      expect(received).toHaveLength(1);
    } finally {
      await listener.close();
    }
  });

  it('enforces the existing RUNNER_AUTH_TOKEN in the integrated Runner handler', async () => {
    const runner = createRunner({
      authToken: token,
      modelConfig,
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      claimUrl: 'https://ingress.test/runner-claim',
      claimFetch: async () => new Response(null, { status: 204 }),
      claimIntervalMs: 60_000,
      process: async () => ({ exitCode: 0, stdout: '', timedOut: false, truncated: false }),
    });
    try {
      const listener = await start(baseEnv(), (request) => runner.handle(request));
      try {
        for (const authorization of [null, '', 'Bearer wrong-token', `Bearer ${token}x`]) {
          const response = await send({
            port: listener.port,
            ...(authorization === null ? { authorization: null } : { authorization }),
          });
          expect(response.status).toBe(401);
        }
        const allowed = await send({ port: listener.port, path: '/jobs/unknown-job' });
        expect(allowed.status).toBe(404);
      } finally {
        await listener.close();
      }
    } finally {
      await runner.close();
    }
  });

  it('rejects a missing client certificate or a certificate from another CA', async () => {
    const { handle, received } = recordingHandler();
    const listener = await start(baseEnv(), handle);
    try {
      await expect(send({ port: listener.port, client: 'none' })).rejects.toThrow();
      await expect(send({ port: listener.port, client: 'wrong' })).rejects.toThrow();
      expect(received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it('rejects wrong and missing SNI server names during the TLS connection', async () => {
    const { handle, received } = recordingHandler();
    const listener = await start(baseEnv(), handle);
    try {
      await expect(
        send({
          port: listener.port,
          servername: 'other.internal',
          host: `other.internal:${listener.port}`,
          rejectUnauthorized: false,
        }),
      ).rejects.toThrow();
      await expect(sendWithoutSni(listener.port)).resolves.not.toContain('202');
      expect(received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it('rejects foreign Host authorities without dispatch', async () => {
    const { handle, received } = recordingHandler();
    const listener = await start(baseEnv(), handle);
    try {
      for (const host of [
        `localhost:${listener.port}`,
        `${serverName}:${listener.port + 1}`,
        `${serverName}.evil:${listener.port}`,
        `${serverName}.`,
        `127.0.0.1:${listener.port}`,
      ]) {
        const response = await send({ port: listener.port, host });
        expect(response.status).toBe(421);
      }
      expect(received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it.each([
    ['GET', '/jobs/job-one'],
    ['POST', '/jobs/job-one'],
    ['PUT', '/jobs/job-one'],
    ['DELETE', '/maintenance'],
    ['GET', '/maintenance'],
    ['POST', '/maintenance/drain'],
    ['POST', '/maintenance/resume'],
    ['POST', '/maintenance/recover-cleanup'],
    ['POST', '/runner-claim'],
    ['HEAD', '/runner-claim'],
    ['POST', '/runner-callback'],
    ['POST', '/runner-progress'],
    ['POST', '/runner-evidence'],
    ['DELETE', '/jobs/'],
    ['DELETE', '/jobs/job-one/'],
    ['DELETE', '/jobs/job-one/extra'],
    ['DELETE', '//jobs/job-one'],
    ['DELETE', '/jobs//job-one'],
    ['DELETE', '/jobs/../maintenance'],
    ['DELETE', '/jobs/..%2fmaintenance'],
    ['DELETE', '/jobs/%2e%2e/maintenance'],
    ['DELETE', '/jobs/job-one?query=1'],
    ['DELETE', '/jobs/.'],
    ['DELETE', '/jobs/..'],
    ['DELETE', '/jobs/job-one%2f'],
    ['DELETE', '/JOBS/job-one'],
    ['DELETE', '/other'],
  ])('rejects %s %s as an unavailable route', async (method, path) => {
    const { handle, received } = recordingHandler();
    const listener = await start(baseEnv(), handle);
    try {
      const response = await send({ port: listener.port, method, path });
      expect(response.status).toBe(404);
      expect(received).toEqual([]);
    } finally {
      await listener.close();
    }
  });

  it('stops accepting mTLS requests after close', async () => {
    const { handle } = recordingHandler();
    const listener = await start(baseEnv(), handle);
    await listener.close();
    await expect(send({ port: listener.port })).rejects.toThrow();
  });
});
