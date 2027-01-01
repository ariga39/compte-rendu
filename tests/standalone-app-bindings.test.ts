import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createRunnerJobClient } from '../apps/core/src/runner-job-client';
import { createGiteaBinding, createRunnerBinding } from '../apps/standalone/src/app-bindings';

const certificateFixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-tls-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: root, stdio: 'pipe' });
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.crt',
    '-days',
    '1',
    '-subj',
    '/CN=standalone-test-ca',
  );
  writeFileSync(
    join(root, 'ext.cnf'),
    'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n',
  );
  openssl(
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
    '-subj',
    '/CN=127.0.0.1',
  );
  openssl(
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.crt',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'server.crt',
    '-days',
    '1',
    '-extfile',
    'ext.cnf',
  );
  writeFileSync(join(root, 'client-ext.cnf'), 'extendedKeyUsage=clientAuth\n');
  openssl(
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'client.key',
    '-out',
    'client.csr',
    '-subj',
    '/CN=standalone-runner-client',
  );
  openssl(
    'x509',
    '-req',
    '-in',
    'client.csr',
    '-CA',
    'ca.crt',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'client.crt',
    '-days',
    '1',
    '-extfile',
    'client-ext.cnf',
  );
  const read = (name: string) => readFileSync(join(root, name), 'utf8');
  return {
    ca: read('ca.crt'),
    cert: read('server.crt'),
    key: read('server.key'),
    clientCert: read('client.crt'),
    clientKey: read('client.key'),
  };
};

describe('standalone fixed HTTPS bindings', () => {
  it('sends Gitea API requests directly to the fixed HTTPS base URL', async () => {
    const tls = certificateFixture();
    const observed: Array<{
      method?: string;
      url?: string;
      authorization?: string;
      body: string;
    }> = [];
    const server = createHttpsServer({ cert: tls.cert, key: tls.key }, (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        observed.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (request.url === '/forge/api/v1/redirect') {
          response.writeHead(302, { location: 'https://other.test/' });
          response.end();
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json', 'x-test': 'bound' });
        response.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const address = server.address() as AddressInfo;
    const base = `https://127.0.0.1:${address.port}/forge`;
    const binding = createGiteaBinding(base, { ca: tls.ca });
    const response = await binding.fetch(`${base}/api/v1/repos/team/project/pulls/4`, {
      method: 'POST',
      headers: { authorization: 'token bot-token', 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'COMMENT' }),
      redirect: 'error',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-test')).toBe('bound');
    expect(await response.json()).toEqual({ ok: true });
    expect(observed).toEqual([
      {
        method: 'POST',
        url: '/forge/api/v1/repos/team/project/pulls/4',
        authorization: 'token bot-token',
        body: '{"event":"COMMENT"}',
      },
    ]);

    const redirect = await binding.fetch(`${base}/api/v1/redirect`, { redirect: 'error' });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('https://other.test/');
    await redirect.body?.cancel();

    await expect(
      binding.fetch('https://other.test/forge/api/v1/repos/team/project/pulls/4'),
    ).rejects.toThrow();
    await expect(
      binding.fetch(`https://127.0.0.1:${address.port}/api/v1/outside`),
    ).rejects.toThrow();
    expect(() => createGiteaBinding('http://forge.test/forge')).toThrow();
  });

  it('cancels stalled fixed HTTPS responses when their body or signal aborts after headers', async () => {
    const tls = certificateFixture();
    const startStalled = async () => {
      let closeResolve!: () => void;
      const closed = new Promise<void>((resolve) => {
        closeResolve = resolve;
      });
      const server = createHttpsServer({ cert: tls.cert, key: tls.key }, (request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"partial":');
        response.flushHeaders();
        response.on('close', () => closeResolve());
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      onTestFinished(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      );
      const address = server.address() as AddressInfo;
      const base = `https://127.0.0.1:${address.port}/forge`;
      return { base, binding: createGiteaBinding(base, { ca: tls.ca }), closed };
    };
    const bounded = <A>(promise: Promise<A>, label: string) =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error(label)), 1000);
          timer.unref?.();
        }),
      ]);

    const cancelled = await startStalled();
    const response = await cancelled.binding.fetch(cancelled.base + '/api/v1/stall');
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await bounded(cancelled.closed, 'response body cancel did not close upstream');

    const aborted = await startStalled();
    const controller = new AbortController();
    const stalled = await aborted.binding.fetch(aborted.base + '/api/v1/stall', {
      signal: controller.signal,
    });
    const stalledReader = stalled.body!.getReader();
    expect((await stalledReader.read()).done).toBe(false);
    const pending = stalledReader.read();
    controller.abort();
    await expect(pending).rejects.toThrow();
    await bounded(aborted.closed, 'request abort did not close upstream');
  });

  it('connects to the fixed Runner origin with mutual TLS for only the Core job URL', async () => {
    const tls = certificateFixture();
    const observed: Array<{
      method?: string;
      url?: string;
      authorization?: string;
      authorized: boolean;
    }> = [];
    const server = createHttpsServer(
      {
        cert: tls.cert,
        key: tls.key,
        ca: tls.ca,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (request, response) => {
        observed.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization,
          authorized: (request.socket as { authorized?: boolean }).authorized === true,
        });
        const path = new URL(request.url ?? '/', 'http://runner.internal').pathname;
        const jobId = path.slice('/jobs/'.length);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            id: jobId,
            runId: 'run-1',
            attempt: 1,
            evidence: { id: 'evidence-1', status: 'complete' },
            status: 'aborted',
            stage: 'cleanup',
            sandbox: { cleanup: 'destroyed' },
          }),
        );
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    const address = server.address() as AddressInfo;
    const binding = createRunnerBinding(`https://127.0.0.1:${address.port}`, {
      ca: tls.ca,
      cert: tls.clientCert,
      key: tls.clientKey,
    });

    const core = createRunnerJobClient({ binding, authToken: 'runner-auth' });
    await expect(core.cancelJob('job-1')).resolves.toBeUndefined();
    expect(observed).toEqual([
      {
        method: 'DELETE',
        url: '/jobs/job-1',
        authorization: 'Bearer runner-auth',
        authorized: true,
      },
    ]);

    const allowed = await binding.fetch(
      new Request('http://runner.internal/jobs/job.1_~-', { method: 'DELETE' }),
    );
    expect(allowed.status).toBe(200);
    await allowed.body?.cancel();
    expect(observed.at(-1)).toMatchObject({
      method: 'DELETE',
      url: '/jobs/job.1_~-',
      authorized: true,
    });

    for (const url of [
      'http://attacker.example/jobs/job-2',
      'https://runner.internal/jobs/job-2',
      'http://runner.internal:8443/jobs/job-2',
      'http://runner.internal/jobs/job-2?x=1',
      'http://runner.internal/jobs/job-2?',
      'http://runner.internal/jobs/job-2#x',
      'http://runner.internal/jobs/job-2#',
      'http://runner.internal/jobs/job-2/',
      'http://runner.internal/jobs//job-2',
      'http://runner.internal//jobs/job-2',
      'http://runner.internal/jobs/job-2/extra',
      'http://runner.internal/jobs/',
      'http://runner.internal/jobs/..',
      'http://runner.internal/jobs/a%2Fb',
      'http://runner.internal/jobs/bad!id',
      'http://runner.internal/maintenance',
    ]) {
      await expect(binding.fetch(new Request(url, { method: 'DELETE' })), url).rejects.toThrow();
    }
    for (const method of ['GET', 'POST', 'PATCH']) {
      await expect(
        binding.fetch(new Request('http://runner.internal/jobs/job-1', { method })),
        method,
      ).rejects.toThrow();
    }
    expect(observed).toHaveLength(2);
    expect(() =>
      createRunnerBinding('http://runner.internal', {
        ca: tls.ca,
        cert: tls.clientCert,
        key: tls.clientKey,
      }),
    ).toThrow();
  });
});
