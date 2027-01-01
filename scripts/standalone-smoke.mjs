import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, scryptSync, X509Certificate } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configOnly = process.argv.includes('--config-only');

const tempRoot = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-smoke-'));
const secretsDir = join(tempRoot, 'secrets');
const emptyEnvFile = join(tempRoot, 'empty.env');
const smokeOverride = join(tempRoot, 'compose.smoke.yaml');
mkdirSync(secretsDir, { mode: 0o700 });
chmodSync(tempRoot, 0o700);
chmodSync(secretsDir, 0o700);
writeFileSync(emptyEnvFile, '');
writeFileSync(
  smokeOverride,
  `services:
  app:
    ports: !reset []
  relay:
    ports: !reset []
  gitea:
    ports: !reset []
networks:
  app-net:
    internal: true
  relay-net:
    internal: true
`,
);

const project = `compte-rendu-smoke-${process.pid}-${Date.now()}`;
const appImage = `${project}-app:local`;
const relayImage = `${project}-relay:local`;
const commitSha = '0123456789abcdef0123456789abcdef01234567';
const smokePassword = randomBytes(16).toString('hex');
const login = 'smoke';
const dashboardHost = 'dashboard.smoke.test';
const inferenceHost = 'inference.smoke.test';
const giteaHost = 'forge.smoke.test';
const dashboardOrigin = `https://${dashboardHost}:8443`;
const inferenceOrigin = `https://${inferenceHost}`;
const relayControlUrl = 'http://172.29.51.3:8080';
const giteaSecretKey = randomBytes(32).toString('hex');
const catalogSources = JSON.stringify([
  {
    url: 'https://models.smoke.test/v1/models',
    prefix: 'smoke/',
    providerSlug: 'smoke-provider',
    credentialAlias: 'smoke-alias',
  },
]);

const openssl = (args) => {
  try {
    execFileSync('openssl', args, { stdio: 'pipe' });
  } catch (error) {
    const stderr = error?.stderr instanceof Buffer ? error.stderr.toString('utf8') : '';
    throw new Error(`openssl failed: ${stderr.trim() || args.join(' ')}`);
  }
};

const writeSecret = (name, value, mode = 0o444) => {
  const path = join(secretsDir, name);
  writeFileSync(path, value, { mode });
  chmodSync(path, mode);
};

const createCert = ({ name, caCert, caKey, san, usage = 'serverAuth' }) => {
  const keyPath = join(tempRoot, `${name}.key`);
  const csrPath = join(tempRoot, `${name}.csr`);
  const certPath = join(tempRoot, `${name}.crt`);
  const extPath = join(tempRoot, `${name}.ext`);
  openssl([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    csrPath,
    '-subj',
    `/CN=${name}`,
  ]);
  writeFileSync(
    extPath,
    [
      'basicConstraints=CA:FALSE',
      `keyUsage=${usage === 'serverAuth' ? 'digitalSignature,keyEncipherment' : 'digitalSignature'}`,
      `extendedKeyUsage=${usage}`,
      ...(san === undefined ? [] : [`subjectAltName=DNS:${san}`]),
      '',
    ].join('\n'),
  );
  openssl([
    'x509',
    '-req',
    '-in',
    csrPath,
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-set_serial',
    '0x' + randomBytes(16).toString('hex'),
    '-out',
    certPath,
    '-days',
    '2',
    '-extfile',
    extPath,
  ]);
  return {
    cert: readFileSync(certPath, 'utf8'),
    key: readFileSync(keyPath, 'utf8'),
  };
};

const createCa = (name) => {
  const keyPath = join(tempRoot, `${name}.key`);
  const certPath = join(tempRoot, `${name}.crt`);
  openssl([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-days',
    '2',
    '-subj',
    `/CN=${name}`,
  ]);
  return { certPath, keyPath, cert: readFileSync(certPath, 'utf8') };
};

let started = false;
let composeFiles = ['compose.yaml'];
const composeEnv = () => ({
  ...process.env,
  SECRETS_DIR: secretsDir,
  COMMIT_SHA: commitSha,
  APP_IMAGE: appImage,
  RELAY_IMAGE: relayImage,
  DASHBOARD_ORIGIN: dashboardOrigin,
  INFERENCE_ORIGIN: inferenceOrigin,
  DASHBOARD_HOSTNAME: dashboardHost,
  RUNNER_ORIGIN: `https://runner.smoke.test:8443`,
  GITEA_BASE_URL: `https://${giteaHost}:3000`,
  GITEA_PUBLIC_URL: `https://${giteaHost}:3000`,
  GITEA_DOMAIN: giteaHost,
  GITEA_ALLOWED_REPOSITORY_IDS: '[1]',
  RELAY_DEFAULT_MODEL_ROUTE: 'smoke/review',
  RELAY_CONTROL_URL: relayControlUrl,
  AI_GATEWAY_ACCOUNT_ID: 'smoke-account',
  AI_GATEWAY_ID: 'smoke-gateway',
  RELAY_CATALOG_SOURCES: catalogSources,
  DASHBOARD_BIND_ADDRESS: '127.0.0.1',
  DASHBOARD_HOST_PORT: '8443',
  INFERENCE_BIND_ADDRESS: '127.0.0.1',
  INFERENCE_HOST_PORT: '443',
  GITEA_BIND_ADDRESS: '127.0.0.1',
  GITEA_HOST_PORT: '3000',
});

const composeArgs = (files, args) => [
  'compose',
  '-p',
  project,
  '--env-file',
  emptyEnvFile,
  ...files.flatMap((file) => ['-f', file]),
  ...args,
];

const run = (command, args, { env = process.env, label = command } = {}) => {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error !== undefined) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) {
    const output = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
    throw new Error(
      `${label} failed (${result.status})${output ? `:\n${output.slice(-6000)}` : ''}`,
    );
  }
  return result.stdout ?? '';
};

const compose = (files, args) =>
  run('docker', composeArgs(files, args), {
    env: composeEnv(),
    label: `docker compose ${args[0]}`,
  });

const composeExec = (service, command, options = {}) => {
  const env = options.env ?? {};
  const envArgs = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  return compose(options.files ?? composeFiles, ['exec', '-T', ...envArgs, service, ...command]);
};

const execNode = (service, script, options = {}) =>
  composeExec(service, ['node', '--input-type=module', '-e', script], options);

const inspectContainer = (id) =>
  JSON.parse(run('docker', ['inspect', id], { label: 'docker inspect' }))[0];

const containerId = (service, files = composeFiles) => compose(files, ['ps', '-q', service]).trim();

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const waitFor = async (label, operation, timeoutMs = 60000, intervalMs = 400) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await operation();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
};

const cleanup = () => {
  if (started) {
    try {
      compose(
        ['compose.yaml', 'compose.gitea.yaml', smokeOverride],
        ['down', '--volumes', '--remove-orphans'],
      );
    } catch {
      // Best-effort cleanup of this script's unique project.
    }
  }
  for (const image of [appImage, relayImage]) {
    spawnSync('docker', ['image', 'rm', '-f', image], {
      cwd: root,
      env: composeEnv(),
      encoding: 'utf8',
    });
  }
  rmSync(tempRoot, { recursive: true, force: true });
};

try {
  const lanCa = createCa('lan-ca');
  const runnerCa = createCa('runner-ca');
  const appTls = createCert({
    name: 'app-tls',
    caCert: lanCa.certPath,
    caKey: lanCa.keyPath,
    san: dashboardHost,
  });
  const relayTls = createCert({
    name: 'relay-tls',
    caCert: lanCa.certPath,
    caKey: lanCa.keyPath,
    san: inferenceHost,
  });
  const giteaTls = createCert({
    name: 'gitea-tls',
    caCert: lanCa.certPath,
    caKey: lanCa.keyPath,
    san: giteaHost,
  });
  const runnerClient = createCert({
    name: 'runner-client',
    caCert: runnerCa.certPath,
    caKey: runnerCa.keyPath,
    usage: 'clientAuth',
  });

  writeSecret('lan-ca.crt', lanCa.cert);
  writeSecret('runner-ca.crt', runnerCa.cert);
  writeSecret('runner-client.crt', runnerClient.cert);
  writeSecret('runner-client.key', runnerClient.key);
  writeSecret('app-tls.crt', appTls.cert);
  writeSecret('app-tls.key', appTls.key);
  writeSecret('relay-tls.crt', relayTls.cert);
  writeSecret('relay-tls.key', relayTls.key);
  writeSecret('gitea-tls.crt', giteaTls.cert);
  writeSecret('gitea-tls.key', giteaTls.key);
  writeSecret('gitea-secret-key', giteaSecretKey);
  writeSecret('AI_GATEWAY_RUN_TOKEN', randomBytes(32).toString('hex'));
  writeSecret('GITEA_BOT_TOKEN', randomBytes(32).toString('hex'));
  writeSecret('RELAY_CONTROL_TOKEN', randomBytes(32).toString('hex'));
  writeSecret('RUNNER_AUTH_TOKEN', randomBytes(32).toString('hex'));
  writeSecret('RUNNER_CALLBACK_TOKEN', randomBytes(32).toString('hex'));
  writeSecret('WEBHOOK_SECRET', randomBytes(32).toString('hex'));
  const readerSalt = randomBytes(16);
  const readerHash = scryptSync(smokePassword, readerSalt, 64);
  writeSecret(
    'READERS',
    JSON.stringify({ [login]: `${readerSalt.toString('hex')}:${readerHash.toString('hex')}` }),
  );

  const baseRendered = JSON.parse(compose(['compose.yaml'], ['config', '--format', 'json']));
  const fullRendered = JSON.parse(
    compose(['compose.yaml', 'compose.gitea.yaml'], ['config', '--format', 'json']),
  );
  const appSecretSources = baseRendered.services.app.secrets.map((secret) => secret.source);
  const relaySecretSources = baseRendered.services.relay.secrets.map((secret) => secret.source);
  assert.ok(appSecretSources.includes('app-tls.crt'));
  assert.ok(appSecretSources.includes('app-tls.key'));
  assert.ok(
    !appSecretSources.includes('relay-tls.crt') && !appSecretSources.includes('relay-tls.key'),
  );
  assert.ok(relaySecretSources.includes('relay-tls.crt'));
  assert.ok(relaySecretSources.includes('relay-tls.key'));
  assert.ok(
    !relaySecretSources.includes('app-tls.crt') && !relaySecretSources.includes('app-tls.key'),
  );
  assert.ok(!appSecretSources.includes('AI_GATEWAY_RUN_TOKEN'));
  assert.ok(!relaySecretSources.includes('GITEA_BOT_TOKEN'));
  assert.ok(
    (fullRendered.services.app.networks['app-net']?.aliases ?? []).includes(dashboardHost),
    'app network alias matches the dashboard hostname',
  );
  assert.equal(fullRendered.services.gitea.environment.GITEA__server__DOMAIN, giteaHost);
  assert.ok(
    (fullRendered.services.gitea.networks['app-net']?.aliases ?? []).includes(giteaHost),
    'Gitea network alias matches GITEA_DOMAIN',
  );
  assert.equal(fullRendered.services.gitea.environment.GITEA__server__PROTOCOL, 'https');
  assert.equal(
    fullRendered.services.gitea.environment.GITEA__server__ROOT_URL,
    `https://${giteaHost}:3000`,
  );
  assert.equal(
    fullRendered.services.gitea.environment.GITEA__webhook__ALLOWED_HOST_LIST,
    dashboardHost,
  );
  assert.ok(!Object.hasOwn(fullRendered.services.gitea.environment, 'GITEA__security__SECRET_KEY'));
  for (const service of ['app', 'relay', 'gitea']) {
    assert.equal(
      fullRendered.services[service].user,
      service === 'app' ? '10001:10001' : service === 'relay' ? '10002:10002' : '1000:1000',
    );
  }
  assert.ok(fullRendered.secrets['gitea-secret-key'].file.endsWith('/gitea-secret-key'));

  if (configOnly) {
    console.log('Standalone Compose configuration checks passed');
  } else {
    composeFiles = ['compose.yaml', 'compose.gitea.yaml', smokeOverride];
    compose(composeFiles, ['config', '--quiet']);

    compose(['compose.yaml'], ['build', 'app', 'relay']);
    composeFiles = ['compose.yaml', 'compose.gitea.yaml', smokeOverride];
    started = true;
    compose(composeFiles, ['up', '-d', '--no-build', 'app', 'relay', 'gitea']);

    const appId = containerId('app');
    const relayId = containerId('relay');
    const giteaId = containerId('gitea');
    assert.ok(appId && relayId && giteaId);

    const basicAuth = 'Basic ' + Buffer.from(`${login}:${smokePassword}`).toString('base64');
    const appScript = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import http from 'node:http';
      import https from 'node:https';
      import { X509Certificate } from 'node:crypto';
      const origin = new URL(process.env.DASHBOARD_ORIGIN);
      const ca = fs.readFileSync('/run/secrets/lan-ca.crt');
      const cert = new X509Certificate(fs.readFileSync('/run/secrets/tls.crt'));
      assert.ok(cert.subjectAltName?.includes('DNS:' + origin.hostname));
      assert.ok(!cert.subjectAltName?.includes('DNS:${inferenceHost}'));
      const request = (options = {}) => new Promise((resolveRequest) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolveRequest(value); } };
        const headers = { host: origin.host, connection: 'close', ...(options.headers ?? {}) };
        const req = https.request({
          host: '127.0.0.1', port: 8443, path: options.path ?? '/', method: options.method ?? 'GET',
          servername: options.servername ?? origin.hostname, headers, ca,
        }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => body += chunk);
          res.on('end', () => finish({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', (error) => finish({ error }));
        req.end();
      });
      const unauth = await request({ path: '/' });
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers['www-authenticate'] ?? '', /^Basic /);
      const auth = { authorization: process.env.SMOKE_BASIC };
      const root = await request({ path: '/', headers: auth });
      assert.equal(root.status, 200, 'first authenticated root');
      assert.match(String(root.headers['cache-control']), /no-store/);
      assert.ok(root.body.includes('Compte-rendu review'));
      assert.ok(root.body.includes('data-testid="list-heading">Overview'));
      assert.ok(root.body.includes('/_app/immutable/'));
      const session = await request({ path: '/api/session', headers: auth });
      assert.equal(session.status, 200);
      const sessionValue = JSON.parse(session.body);
      assert.equal(sessionValue.signedIn, true);
      assert.equal(sessionValue.account.login, '${login}');
      const wrongHost = await request({ path: '/', headers: { ...auth, host: '${inferenceHost}' } });
      assert.equal(wrongHost.status, 421);
      const wrongSni = await request({ path: '/', servername: '${inferenceHost}', headers: auth });
      assert.ok(wrongSni.error || wrongSni.status >= 400);
      const controlUrl = new URL(process.env.RELAY_CONTROL_URL);
      const token = fs.readFileSync('/run/secrets/RELAY_CONTROL_TOKEN', 'utf8').trim();
      const control = (authorization) => new Promise((resolveRequest) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolveRequest(value); } };
        const req = http.request({
          hostname: controlUrl.hostname, port: controlUrl.port, path: '/catalog', method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': '2', ...(authorization ? { authorization } : {}) },
        }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => body += chunk);
          res.on('end', () => finish({ status: res.statusCode, body }));
        });
        req.on('error', (error) => finish({ error }));
        req.end('{}');
      });
      const catalog = await control('Bearer ' + token);
      assert.equal(catalog.status, 200);
      assert.ok(Array.isArray(JSON.parse(catalog.body).routes));
      const denied = await control(undefined);
      assert.equal(denied.status, 401);
      const dataUrl = new URL('https://${giteaHost}:3000/api/healthz');
      const gitea = await new Promise((resolveRequest) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolveRequest(value); } };
        const req = https.request({
          host: '${giteaHost}', port: 3000, path: dataUrl.pathname, method: 'GET', ca,
          servername: '${giteaHost}', rejectUnauthorized: true,
          headers: { host: '${giteaHost}:3000', connection: 'close' },
        }, (res) => { res.resume(); res.on('end', () => finish({ status: res.statusCode })); });
        req.on('error', (error) => finish({ error }));
        req.end();
      });
      assert.equal(gitea.status, 200, 'Gitea HTTPS health');
      assert.equal(fs.statSync('/data').mode & 0o777, 0o700);
      assert.ok(fs.statSync('/data/evidence').isDirectory());
      assert.ok(fs.existsSync('/data/state.sqlite'));
      console.log('app smoke checks passed');
    `;
    const appReadyScript = `
      import https from 'node:https';
      import fs from 'node:fs';
      const origin = new URL(process.env.DASHBOARD_ORIGIN);
      await new Promise((resolveReady, rejectReady) => {
        const req = https.request({
          host: '127.0.0.1', port: 8443, path: '/', method: 'GET',
          servername: origin.hostname, headers: { host: origin.host, connection: 'close' },
          ca: fs.readFileSync('/run/secrets/lan-ca.crt'),
        }, (res) => { res.resume(); res.on('end', () => resolveReady()); });
        req.on('error', rejectReady);
        req.end();
      });
    `;
    await waitFor('app HTTPS', () => execNode('app', appReadyScript), 60000);
    const giteaReadyScript = `
      import https from 'node:https';
      import fs from 'node:fs';
      const ca = fs.readFileSync('/run/secrets/lan-ca.crt');
      await new Promise((resolveReady, rejectReady) => {
        const req = https.request({
          host: '${giteaHost}', port: 3000, path: '/api/healthz', method: 'GET', ca,
          servername: '${giteaHost}', headers: { host: '${giteaHost}:3000', connection: 'close' },
        }, (res) => {
          res.resume();
          res.on('end', () => res.statusCode === 200 ? resolveReady() : rejectReady(new Error('Gitea health ' + res.statusCode)));
        });
        req.on('error', rejectReady);
        req.end();
      });
    `;
    await waitFor('Gitea HTTPS health', () => execNode('app', giteaReadyScript), 60000);
    console.log(execNode('app', appScript, { env: { SMOKE_BASIC: basicAuth } }).trim());

    const relayScript = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import https from 'node:https';
      import net from 'node:net';
      import { X509Certificate } from 'node:crypto';
      const origin = new URL(process.env.INFERENCE_ORIGIN);
      const ca = Buffer.from(process.env.SMOKE_CA, 'base64');
      const cert = new X509Certificate(fs.readFileSync('/run/secrets/tls.crt'));
      assert.ok(cert.subjectAltName?.includes('DNS:' + origin.hostname));
      assert.ok(!cert.subjectAltName?.includes('DNS:${dashboardHost}'));
      const request = (options = {}) => new Promise((resolveRequest) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolveRequest(value); } };
        const req = https.request({
          host: '127.0.0.1', port: 8443, path: options.path ?? '/', method: options.method ?? 'GET',
          servername: options.servername ?? origin.hostname,
          headers: { host: options.host ?? origin.host, connection: 'close' },
          ca,
        }, (res) => {
          res.resume();
          res.on('end', () => finish({ status: res.statusCode }));
        });
        req.on('error', (error) => finish({ error }));
        req.end();
      });
      const notFound = await request({ path: '/v1/does-not-exist' });
      assert.equal(notFound.status, 404);
      const wrongHost = await request({ path: '/v1/does-not-exist', host: '${dashboardHost}:8443' });
      assert.equal(wrongHost.status, 421);
      const wrongSni = await request({ path: '/v1/does-not-exist', servername: '${dashboardHost}' });
      assert.ok(wrongSni.error || wrongSni.status >= 400);
      const loopbackControl = await new Promise((resolveRequest) => {
        const socket = net.connect(8080, '127.0.0.1');
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; socket.destroy(); resolveRequest(value); } };
        socket.setTimeout(1500);
        socket.on('connect', () => finish('connected'));
        socket.on('error', () => finish('refused'));
        socket.on('timeout', () => finish('timeout'));
      });
      assert.notEqual(loopbackControl, 'connected');
      assert.equal(fs.statSync('/data').mode & 0o777, 0o700);
      assert.ok(fs.existsSync('/data/state.sqlite'));
      console.log('relay smoke checks passed');
    `;
    const relayCa = Buffer.from(lanCa.cert).toString('base64');
    const relayReadyScript = `
      import https from 'node:https';
      import fs from 'node:fs';
      const origin = new URL(process.env.INFERENCE_ORIGIN);
      await new Promise((resolveReady, rejectReady) => {
        const req = https.request({
          host: '127.0.0.1', port: 8443, path: '/v1/does-not-exist', method: 'GET',
          servername: origin.hostname, headers: { host: origin.host, connection: 'close' },
          ca: Buffer.from(process.env.SMOKE_CA, 'base64'),
        }, (res) => { res.resume(); res.on('end', () => resolveReady()); });
        req.on('error', rejectReady);
        req.end();
      });
    `;
    await waitFor(
      'relay HTTPS',
      () => execNode('relay', relayReadyScript, { env: { SMOKE_CA: relayCa } }),
      60000,
    );
    console.log(execNode('relay', relayScript, { env: { SMOKE_CA: relayCa } }).trim());

    await waitFor(
      'Gitea HTTPS startup',
      () => {
        const output = composeExec('gitea', ['cat', '/etc/gitea/app.ini']);
        assert.match(output, /PROTOCOL = https/);
        assert.match(output, /CERT_FILE = \/run\/secrets\/tls\.crt/);
        assert.match(output, /KEY_FILE = \/run\/secrets\/tls\.key/);
        assert.ok(output.includes(`ALLOWED_HOST_LIST = ${dashboardHost}`));
        assert.ok(output.includes(`SECRET_KEY = ${giteaSecretKey}`));
        return true;
      },
      60000,
    );

    const appCert = composeExec('app', ['cat', '/run/secrets/tls.crt']);
    const relayCert = composeExec('relay', ['cat', '/run/secrets/tls.crt']);
    assert.notEqual(appCert, relayCert);
    const appX509 = new X509Certificate(appCert);
    const relayX509 = new X509Certificate(relayCert);
    assert.ok(appX509.subjectAltName?.includes(`DNS:${dashboardHost}`));
    assert.ok(relayX509.subjectAltName?.includes(`DNS:${inferenceHost}`));
    assert.notEqual(
      composeExec('app', ['cat', '/run/secrets/tls.key']),
      composeExec('relay', ['cat', '/run/secrets/tls.key']),
    );
    composeExec('app', [
      'sh',
      '-ec',
      `
      test "$(id -u)" = 10001
      test "$(stat -c %a /data)" = 700
      test "$(stat -c %u /data)" = 10001
      test -d /data/evidence
      test -f /data/state.sqlite
      test -r /run/secrets/READERS
      test ! -e /run/secrets/AI_GATEWAY_RUN_TOKEN
      test -f /srv/apps/standalone/dist/app.mjs
      test -f /srv/apps/dashboard/build/handler.js
      test -f /srv/apps/core/migrations/001_initial.sql || ls /srv/apps/core/migrations/*.sql >/dev/null
      ! touch /srv/.smoke 2>/dev/null
      touch /tmp/.smoke && rm /tmp/.smoke
    `,
    ]);
    composeExec('relay', [
      'sh',
      '-ec',
      `
      test "$(id -u)" = 10002
      test "$(stat -c %a /data)" = 700
      test "$(stat -c %u /data)" = 10002
      test -f /data/state.sqlite
      test -r /run/secrets/AI_GATEWAY_RUN_TOKEN
      test ! -e /run/secrets/GITEA_BOT_TOKEN
      test ! -e /run/secrets/READERS
      test -f /srv/apps/standalone/dist/relay.mjs
      ls /srv/apps/inference-worker/migrations/*.sql >/dev/null
      ! touch /srv/.smoke 2>/dev/null
      touch /tmp/.smoke && rm /tmp/.smoke
    `,
    ]);

    const expectedSecrets = {
      app: [
        'GITEA_BOT_TOKEN',
        'WEBHOOK_SECRET',
        'RUNNER_CALLBACK_TOKEN',
        'RUNNER_AUTH_TOKEN',
        'READERS',
        'RELAY_CONTROL_TOKEN',
        'runner-ca.crt',
        'runner-client.crt',
        'runner-client.key',
        'lan-ca.crt',
        'tls.crt',
        'tls.key',
      ],
      relay: ['AI_GATEWAY_RUN_TOKEN', 'RELAY_CONTROL_TOKEN', 'tls.crt', 'tls.key'],
      gitea: ['lan-ca.crt', 'tls.crt', 'tls.key', 'gitea-secret-key'],
    };
    const expectedUid = { app: 10001, relay: 10002, gitea: 1000 };
    const containers = {
      app: inspectContainer(appId),
      relay: inspectContainer(relayId),
      gitea: inspectContainer(giteaId),
    };
    for (const service of ['app', 'relay', 'gitea']) {
      const info = containers[service];
      assert.equal(info.State.Running, true, `${service} running`);
      assert.equal(info.Config.User, `${expectedUid[service]}:${expectedUid[service]}`);
      assert.equal(info.HostConfig.Privileged, false);
      if (service !== 'gitea') {
        assert.equal(info.HostConfig.ReadonlyRootfs, true);
        assert.ok(info.HostConfig.CapDrop.includes('ALL'));
        assert.ok((info.HostConfig.SecurityOpt ?? []).includes('no-new-privileges:true'));
      }
      const secretMounts = info.Mounts.filter((mount) =>
        mount.Destination?.startsWith('/run/secrets/'),
      );
      const mounted = new Set(
        secretMounts.map((mount) => mount.Destination.slice('/run/secrets/'.length)),
      );
      assert.deepEqual(
        [...mounted].sort((left, right) => left.localeCompare(right)),
        [...expectedSecrets[service]].sort((left, right) => left.localeCompare(right)),
        `${service} secrets`,
      );
      for (const mount of secretMounts)
        assert.equal(mount.RW, false, `${service} ${mount.Destination} read-only`);
      const volumeDestinations = service === 'gitea' ? ['/var/lib/gitea', '/etc/gitea'] : ['/data'];
      for (const destination of volumeDestinations) {
        const stateMount = info.Mounts.find((mount) => mount.Destination === destination);
        assert.ok(stateMount && stateMount.Type === 'volume', `${service} ${destination} volume`);
      }
      assert.equal(
        info.Mounts.some((mount) => mount.Destination === '/data'),
        service !== 'gitea',
        `${service} data mount expectation`,
      );
      const ports = info.NetworkSettings.Ports ?? {};
      for (const bindings of Object.values(ports)) {
        assert.ok(
          bindings === null || bindings.length === 0,
          `${service} has no published host ports`,
        );
      }
      const controlEndpoint = Object.values(info.NetworkSettings.Networks ?? {}).find(
        (endpoint) =>
          endpoint.IPAddress ===
          (service === 'app' ? '172.29.51.2' : service === 'relay' ? '172.29.51.3' : ''),
      );
      if (service !== 'gitea') {
        assert.ok(controlEndpoint, `${service} control endpoint`);
        const network = JSON.parse(
          run('docker', ['network', 'inspect', controlEndpoint.NetworkID], {
            label: 'docker network inspect',
          }),
        )[0];
        assert.equal(network.Internal, true, `${service} control network internal`);
      }
      for (const endpoint of Object.values(info.NetworkSettings.Networks ?? {})) {
        const network = JSON.parse(
          run('docker', ['network', 'inspect', endpoint.NetworkID], {
            label: 'docker network inspect',
          }),
        )[0];
        assert.equal(
          network.Internal,
          true,
          `${service} network ${network.Name} internal in smoke`,
        );
      }
    }
    assert.equal(Object.keys(containers.app.NetworkSettings.Networks).length, 2);
    assert.equal(Object.keys(containers.relay.NetworkSettings.Networks).length, 2);
    assert.ok(
      !Object.values(containers.gitea.Config.Env ?? []).some((entry) =>
        entry.includes(giteaSecretKey),
      ),
    );
    assert.ok(
      !containers.app.HostConfig.PortBindings ||
        Object.keys(containers.app.HostConfig.PortBindings).length === 0,
    );
    assert.ok(
      !containers.relay.HostConfig.PortBindings ||
        Object.keys(containers.relay.HostConfig.PortBindings).length === 0,
    );

    const appDataEndpoint = Object.values(containers.app.NetworkSettings.Networks).find(
      (endpoint) => endpoint.IPAddress !== '172.29.51.2',
    );
    assert.ok(appDataEndpoint);
    const appDataNetwork = JSON.parse(
      run('docker', ['network', 'inspect', appDataEndpoint.NetworkID], {
        label: 'docker network inspect',
      }),
    )[0];
    const webhookProbe = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        appDataNetwork.Name,
        '-e',
        `SMOKE_CA=${Buffer.from(lanCa.cert).toString('base64')}`,
        '-e',
        `SMOKE_HOST=${dashboardHost}`,
        '--entrypoint',
        'node',
        appImage,
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
        import https from 'node:https';
        const host = process.env.SMOKE_HOST;
        const ca = Buffer.from(process.env.SMOKE_CA, 'base64');
        const body = '{}';
        const result = await new Promise((resolve) => {
          let settled = false;
          const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
          const req = https.request({
            host, port: 8443, path: '/webhooks/gitea', method: 'POST',
            servername: host, ca,
            headers: {
              host: host + ':8443',
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              'x-gitea-event': 'pull_request',
              'x-gitea-delivery': 'smoke-invalid-signature',
              'x-gitea-signature': '0'.repeat(64),
              connection: 'close',
            },
          }, (res) => { res.resume(); res.on('end', () => finish({ status: res.statusCode })); });
          req.on('error', (error) => finish({ error }));
          req.end(body);
        });
        assert.equal(result.status, 400, JSON.stringify(result));`,
      ],
      { cwd: root, env: composeEnv(), encoding: 'utf8' },
    );
    assert.equal(
      webhookProbe.status,
      0,
      `webhook alias denial failed: ${webhookProbe.stderr || webhookProbe.stdout}`,
    );

    const relayEndpoint = Object.values(containers.relay.NetworkSettings.Networks).find(
      (endpoint) => endpoint.IPAddress !== '172.29.51.3',
    );
    assert.ok(relayEndpoint);
    const relayDataNetwork = JSON.parse(
      run('docker', ['network', 'inspect', relayEndpoint.NetworkID], {
        label: 'docker network inspect',
      }),
    )[0];
    const probe = spawnSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        relayDataNetwork.Name,
        '--entrypoint',
        'node',
        relayImage,
        '--input-type=module',
        '-e',
        `import net from 'node:net'; const s = net.connect(8080, '${relayEndpoint.IPAddress}'); s.setTimeout(2000); s.on('connect', () => process.exit(1)); s.on('error', () => process.exit(0)); s.on('timeout', () => { s.destroy(); process.exit(0); });`,
      ],
      { cwd: root, env: composeEnv(), encoding: 'utf8' },
    );
    assert.equal(probe.status, 0, 'relay control must not listen on the data network address');

    console.log('Standalone Compose container smoke checks passed');
  }
} catch (error) {
  if (started) {
    try {
      const logs = compose(
        ['compose.yaml', 'compose.gitea.yaml', smokeOverride],
        ['logs', '--no-color', '--tail', '80'],
      );
      if (logs.trim().length > 0) console.error(logs.slice(-6000));
    } catch {
      // Logs are best-effort diagnostics.
    }
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  cleanup();
}
