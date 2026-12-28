import { describe, expect, it } from 'vitest';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const cliPath = resolve(repositoryRoot, 'scripts/render-wrangler-config.mts');
const githubAppId = '4715786';
const d1DatabaseId = '01234567-89ab-4cde-8123-456789abcdef';
const runnerVpcServiceId = '11234567-89ab-4cde-8123-456789abcdef';
const canonicalRunnerVpcServiceId = '01a04174-56d3-7160-ab77-fc3de2b68c57';
const allowedInstallationIds = '[7]';

type WranglerConfig = {
  workers_dev?: boolean;
  assets?: { directory: string; binding: string; run_worker_first: boolean; html_handling: string };
  vars?: {
    GITHUB_APP_ID?: string;
    GITHUB_CHECK_NAME?: string;
    DASHBOARD_ORIGIN?: string;
    ALLOWED_INSTALLATION_IDS?: string;
  };
  secrets?: { required?: readonly string[] };
  d1_databases?: readonly { database_id?: string }[];
  r2_buckets?: readonly { binding?: string; bucket_name?: string }[];
  migrations?: readonly {
    tag?: string;
    new_sqlite_classes?: readonly string[];
    deleted_classes?: readonly string[];
  }[];
  triggers?: { crons?: readonly string[] };
  containers?: unknown;
  durable_objects?: unknown;
};

const readConfig = (path: string) => readFileSync(resolve(repositoryRoot, path), 'utf8');
const parseConfigText = (source: string) =>
  JSON.parse(source.replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1')) as WranglerConfig;
const parseConfig = (path: string) => parseConfigText(readConfig(path));

type DeploymentFixture = {
  run: (instanceName: string) => string;
  runWithRunnerId: (instanceName: string, runnerId: string) => string;
  runWithoutRunnerId: (instanceName: string) => string;
  runWithoutInstallationIds: (instanceName: string) => string;
  runWithInstallationIds: (instanceName: string, installationIds: string) => string;
  runWithCheckName: (instanceName: string, name: string) => string;
  outputs: (instanceName: string) => { application: string };
  read: (instanceName: string) => { application: string };
};

const withDeploymentFixture = <T>(callback: (fixture: DeploymentFixture) => T): T => {
  const root = mkdtempSync(join(tmpdir(), 'compte-rendu-render-'));
  const directory = join(root, 'apps/dashboard');
  mkdirSync(directory, { recursive: true });
  copyFileSync(
    resolve(repositoryRoot, 'apps/dashboard/wrangler.jsonc'),
    join(directory, 'wrangler.jsonc'),
  );
  const outputs = (instanceName: string) => ({
    application: join(directory, `wrangler.${instanceName}.jsonc`),
  });
  const invoke = (
    instanceName: string,
    runnerId?: string,
    configuredInstallationIds: string | null = allowedInstallationIds,
    checkName?: string,
  ) =>
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        cliPath,
        instanceName,
        githubAppId,
        d1DatabaseId,
        ...(runnerId === undefined ? [] : [runnerId]),
        ...(configuredInstallationIds === null ? [] : [configuredInstallationIds]),
        ...(checkName === undefined ? [] : [checkName]),
      ],
      { cwd: root, encoding: 'utf8', stdio: 'pipe' },
    );
  const read = (instanceName: string) => {
    const paths = outputs(instanceName);
    return {
      application: readFileSync(paths.application, 'utf8'),
    };
  };

  try {
    return callback({
      run: (instanceName) => invoke(instanceName, runnerVpcServiceId),
      runWithRunnerId: (instanceName, runnerId) => invoke(instanceName, runnerId),
      runWithoutRunnerId: (instanceName) => invoke(instanceName),
      runWithoutInstallationIds: (instanceName) => invoke(instanceName, runnerVpcServiceId, null),
      runWithInstallationIds: (instanceName, installationIds) =>
        invoke(instanceName, runnerVpcServiceId, installationIds),
      runWithCheckName: (instanceName, name) =>
        invoke(instanceName, runnerVpcServiceId, allowedInstallationIds, name),
      outputs,
      read,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe('Wrangler deployment tooling', () => {
  it('renders gitignored configs through the documented root pnpm command', () => {
    const instanceName = 'package-script-invocation';
    const outputPaths = {
      application: resolve(repositoryRoot, 'apps/dashboard', `wrangler.${instanceName}.jsonc`),
      inference: resolve(repositoryRoot, 'apps/inference-worker', `wrangler.${instanceName}.jsonc`),
    };
    const relayRoot = mkdtempSync(join(tmpdir(), 'compte-rendu-relay-config-'));
    const relayConfigPath = join(relayRoot, 'relay.json');
    writeFileSync(
      relayConfigPath,
      JSON.stringify({
        accountId: '0123456789abcdef0123456789abcdef',
        databaseId: '11234567-89ab-4cde-8123-456789abcdef',
        hostname: 'inference.example.net',
        gatewayId: 'review',
        defaultRoute: 'review-provider/deepseek-v4.1-flash',
        catalogSources: [
          {
            url: 'https://models.example.net/v1/models',
            prefix: 'review-provider/',
            providerSlug: 'custom-review',
            credentialAlias: 'default',
          },
        ],
      }),
      { mode: 0o600 },
    );
    const documentedCommand = readFileSync(resolve(repositoryRoot, 'docs/installation.md'), 'utf8')
      .match(/^\s*corepack pnpm render:wrangler.*$/m)?.[0]
      ?.trim();

    expect(documentedCommand).toBeDefined();
    expect(existsSync(outputPaths.application)).toBe(false);
    expect(existsSync(outputPaths.inference)).toBe(false);

    const rendererArguments = documentedCommand!
      .replace('corepack pnpm ', '')
      .replaceAll('<INSTANCE_NAME>', instanceName)
      .replaceAll('<GITHUB_APP_ID>', githubAppId)
      .replaceAll('<D1_DATABASE_ID>', d1DatabaseId)
      .replaceAll('<RUNNER_VPC_SERVICE_ID>', runnerVpcServiceId)
      .replaceAll('<GITHUB_INSTALLATION_IDS_JSON>', allowedInstallationIds)
      .replaceAll('<GITHUB_CHECK_NAME>', '')
      .replaceAll('<RELAY_CONFIG_FILE>', relayConfigPath)
      .split(/\s+/)
      .map((argument) => argument.replace(/^'(.*)'$/, '$1'));

    try {
      execFileSync('corepack', ['pnpm', ...rendererArguments], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        stdio: 'pipe',
      });

      expect(
        execFileSync(
          'git',
          ['check-ignore', '--no-index', `apps/dashboard/wrangler.${instanceName}.jsonc`],
          {
            cwd: repositoryRoot,
            encoding: 'utf8',
            stdio: 'pipe',
          },
        ),
      ).toContain(`wrangler.${instanceName}.jsonc`);
      expect(readFileSync(outputPaths.application, 'utf8')).toContain(
        `"name": "${instanceName}-ingress"`,
      );
      expect(readFileSync(outputPaths.application, 'utf8')).toContain(
        `"ALLOWED_INSTALLATION_IDS": "${allowedInstallationIds}"`,
      );
      expect(readFileSync(outputPaths.application, 'utf8')).toContain(
        '"binding":"INFERENCE_RELAY"',
      );
      expect(readFileSync(outputPaths.application, 'utf8')).toContain(
        '"RELAY_DEFAULT_MODEL_ROUTE": "review-provider/deepseek-v4.1-flash"',
      );
      expect(readFileSync(outputPaths.application, 'utf8')).not.toContain('POSTHOG');
      expect(readFileSync(outputPaths.inference, 'utf8')).toContain(
        '"database_name": "package-script-invocation-relay-grants"',
      );
    } finally {
      rmSync(outputPaths.application, { force: true });
      rmSync(outputPaths.inference, { force: true });
      rmSync(relayRoot, { recursive: true, force: true });
    }
  });

  it('renders independent named deployments through the real CLI', () => {
    withDeploymentFixture(({ run, read }) => {
      run('petit-chiba');
      run('second-instance');
      const first = read('petit-chiba');
      const second = read('second-instance');

      expect(first.application).toContain('"name": "petit-chiba-ingress"');
      expect(first.application).toContain('"database_name": "petit-chiba-review-state"');
      expect(first.application).toContain('"main": "worker.ts"');
      expect(first.application).toContain('"migrations_dir": "../core/migrations"');
      expect(first.application).toContain('"binding": "RUNNER"');
      expect(first.application).toContain(`"GITHUB_APP_ID": "${githubAppId}"`);
      expect(first.application).toContain(`"database_id": "${d1DatabaseId}"`);
      expect(first.application).toContain('"name": "petit-chiba-ingress"');
      expect(first.application).not.toContain('"binding": "CORE"');
      expect(first.application).toContain(
        `"ALLOWED_INSTALLATION_IDS": "${allowedInstallationIds}"`,
      );

      expect(second.application).toContain('"name": "second-instance-ingress"');
      expect(second.application).toContain('"database_name": "second-instance-review-state"');
      expect(second.application).not.toContain('"binding": "CORE"');
      expect(first.application).not.toContain('second-instance');
      expect(second.application).not.toContain('petit-chiba');
    });
  });

  it('renders per-instance Check names safely and leaves omitted names at the default', () => {
    withDeploymentFixture(({ run, runWithCheckName, read }) => {
      run('default-review');
      expect(parseConfigText(read('default-review').application).vars?.GITHUB_CHECK_NAME).toBe('');
      runWithCheckName('named-review', 'Ariga39 "AI" Review $$ $&');
      expect(parseConfigText(read('named-review').application).vars?.GITHUB_CHECK_NAME).toBe(
        'Ariga39 "AI" Review $$ $&',
      );
    });
  });

  it('rejects obsolete JSON configuration in the Check name slot before writing output', () => {
    withDeploymentFixture(({ runWithCheckName: run, outputs }) => {
      let error: unknown;
      try {
        run('legacy-bots', '[12345]');
      } catch (cause) {
        error = cause;
      }
      expect(error).toBeInstanceOf(Error);
      const stderr = (error as { stderr?: Buffer | string }).stderr;
      const diagnosis = stderr?.toString() ?? (error as Error).message;
      expect(diagnosis).toContain('GitHub Check name');
      expect(existsSync(outputs('legacy-bots').application)).toBe(false);
    });
  });

  it('rejects empty, unsafe, or overlong instances before creating output', () => {
    withDeploymentFixture(({ run, outputs }) => {
      for (const instanceName of ['', 'unsafe/name', 'a'.repeat(51)]) {
        expect(() => run(instanceName)).toThrow();
        const paths = outputs(instanceName);
        expect(existsSync(paths.application)).toBe(false);
      }
    });
  });

  it('requires a Runner VPC Service UUID at the real renderer CLI seam', () => {
    withDeploymentFixture(({ runWithoutRunnerId: run, outputs }) => {
      expect(() => run('missing-runner-vpc')).toThrow();
      expect(existsSync(outputs('missing-runner-vpc').application)).toBe(false);
    });
  });

  it('requires an installation allowlist at the real renderer CLI seam', () => {
    withDeploymentFixture(({ runWithoutInstallationIds: run, outputs }) => {
      expect(() => run('missing-installation-allowlist')).toThrow();
      expect(existsSync(outputs('missing-installation-allowlist').application)).toBe(false);
    });
  });

  it('rejects malformed installation IDs before creating output', () => {
    withDeploymentFixture(({ runWithInstallationIds: run, outputs }) => {
      expect(() => run('malformed-installation-allowlist', 'not-json')).toThrow();
      expect(existsSync(outputs('malformed-installation-allowlist').application)).toBe(false);
    });
  });

  it('accepts the canonical Cloudflare UUIDv7 Runner VPC Service ID at the real renderer CLI seam', () => {
    withDeploymentFixture(({ runWithRunnerId: run, read }) => {
      run('canonical-vpc', canonicalRunnerVpcServiceId);

      expect(read('canonical-vpc').application).toContain(
        `"service_id": "${canonicalRunnerVpcServiceId}"`,
      );
    });
  });

  it('rejects a canonical-shape UUIDv6 Runner VPC Service ID before creating output', () => {
    const unsupportedRunnerVpcServiceId = '01a04174-56d3-6160-ab77-fc3de2b68c57';
    withDeploymentFixture(({ runWithRunnerId: run, outputs }) => {
      expect(() => run('unsupported-v6', unsupportedRunnerVpcServiceId)).toThrow();

      expect(existsSync(outputs('unsupported-v6').application)).toBe(false);
    });
  });

  it('does not overwrite existing generated configs', () => {
    withDeploymentFixture(({ run, read }) => {
      run('petit-chiba');
      const original = read('petit-chiba');

      expect(() => run('petit-chiba')).toThrow();
      expect(read('petit-chiba')).toEqual(original);
    });
  });

  it('keeps the unified template neutral and includes the required deployment resources', () => {
    const config = parseConfig('apps/dashboard/wrangler.jsonc');
    expect(config.workers_dev).toBe(true);
    expect(config.vars?.ALLOWED_INSTALLATION_IDS).toBe('REPLACE_WITH_GITHUB_INSTALLATION_IDS');
    expect(config.secrets?.required).toEqual([
      'GITHUB_APP_PRIVATE_KEY',
      'RUNNER_AUTH_TOKEN',
      'WEBHOOK_SECRET',
      'RUNNER_CALLBACK_TOKEN',
    ]);
    expect(config.vars?.GITHUB_APP_ID).toBe('REPLACE_WITH_GITHUB_APP_ID');
    expect(config.d1_databases?.[0]?.database_id).toBe('REPLACE_WITH_D1_DATABASE_ID');
    expect(config.r2_buckets).toEqual([
      { binding: 'EVIDENCE_BUCKET', bucket_name: 'compte-rendu-review-evidence' },
    ]);
    withDeploymentFixture(({ run, read }) => {
      run('unified');
      const rendered = parseConfigText(read('unified').application);
      expect(rendered.assets).toEqual({
        directory: '.svelte-kit/cloudflare',
        binding: 'ASSETS',
        run_worker_first: true,
        html_handling: 'none',
      });
      expect(rendered.triggers).toEqual({ crons: ['* * * * *'] });
      expect(rendered.vars?.DASHBOARD_ORIGIN).toBe('');
      expect(rendered.migrations).toBeUndefined();
      expect(rendered.containers).toBeUndefined();
      expect(rendered.durable_objects).toBeUndefined();
    });
  });
});

it('renders an Access-only custom domain, Gitea VPC service and bot secret', () => {
  withDeploymentFixture(({ outputs, read }) => {
    const root = resolve(outputs('pilot').application, '../../..');
    const config = {
      baseUrl: 'http://forge.internal/git',
      publicUrl: 'https://forge.test/git',
      repositoryIds: [7, 9],
      vpcServiceId: canonicalRunnerVpcServiceId,
      dashboardOrigin: 'https://reviews.test',
      teamDomain: 'team.cloudflareaccess.com',
      aud: 'app-id',
    };
    writeFileSync(join(root, 'gitea.json'), JSON.stringify(config));
    execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        cliPath,
        '--gitea',
        'pilot',
        d1DatabaseId,
        runnerVpcServiceId,
        'gitea.json',
      ],
      { cwd: root, stdio: 'pipe' },
    );
    const worker = parseConfigText(read('pilot').application);
    expect(worker).toMatchObject({
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: 'reviews.test', custom_domain: true }],
      vars: {
        SCM_PLATFORM: 'gitea',
        GITEA_BASE_URL: config.baseUrl,
        GITEA_PUBLIC_URL: config.publicUrl,
        GITEA_ALLOWED_REPOSITORY_IDS: '[7,9]',
        DASHBOARD_ORIGIN: config.dashboardOrigin,
        CLOUDFLARE_ACCESS_TEAM_DOMAIN: config.teamDomain,
        CLOUDFLARE_ACCESS_AUD: config.aud,
      },
      vpc_services: expect.arrayContaining([
        expect.objectContaining({ binding: 'GITEA', service_id: config.vpcServiceId }),
        expect.objectContaining({ binding: 'RUNNER', service_id: runnerVpcServiceId }),
      ]),
    });
    expect(worker.secrets?.required).toContain('GITEA_BOT_TOKEN');
    expect(read('pilot').application).not.toContain('GITHUB');
  });
});
