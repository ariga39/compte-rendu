import { canonicalDashboardOrigin } from '../packages/contracts/src/dashboard-origin.ts';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { Schema } from 'effect';
import { RelayCatalogSources, RouteId } from '../apps/inference-worker/src/catalog-config.ts';

const instanceNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-57][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxCloudflareNameLength = 63;
const longestDerivedSuffix = '-review-evidence';
const PositiveId = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));
const PositiveIds = Schema.Array(PositiveId).pipe(Schema.check(Schema.isMinLength(1)));
const replaceRequired = (template: string, marker: string | RegExp, value: string) => {
  if (typeof marker === 'string' ? !template.includes(marker) : !marker.test(template)) {
    throw new Error(`template marker not found: ${marker}`);
  }
  return template.replace(marker, () => value);
};

const github = (githubAppId: number, allowedInstallationIds: string, checkName = '') => {
  if (!Number.isSafeInteger(githubAppId) || githubAppId <= 0) {
    throw new Error('GitHub App ID must be a positive integer');
  }
  let parsedInstallationIds: readonly number[];
  try {
    parsedInstallationIds = Schema.decodeUnknownSync(Schema.fromJsonString(PositiveIds))(
      allowedInstallationIds,
    );
  } catch {
    throw new Error('GitHub installation IDs must be a non-empty JSON array of positive integers');
  }
  return (application: string) => {
    application = replaceRequired(
      application,
      '"GITHUB_APP_ID": "REPLACE_WITH_GITHUB_APP_ID"',
      `"GITHUB_APP_ID": "${githubAppId}"`,
    );
    application = replaceRequired(
      application,
      '"GITHUB_CHECK_NAME": ""',
      `"GITHUB_CHECK_NAME": ${JSON.stringify(checkName)}`,
    );

    application = replaceRequired(
      application,
      '"ALLOWED_INSTALLATION_IDS": "REPLACE_WITH_GITHUB_INSTALLATION_IDS"',
      `"ALLOWED_INSTALLATION_IDS": ${JSON.stringify(JSON.stringify(parsedInstallationIds))}`,
    );

    return application;
  };
};

const siteUrl = Schema.NonEmptyString.check(
  Schema.makeFilter((value) => {
    const site = URL.parse(value);
    return (
      !!site &&
      ['http:', 'https:'].includes(site.protocol) &&
      !site.username &&
      !site.password &&
      !site.search &&
      !site.hash
    );
  }),
);
const GiteaConfig = Schema.Struct({
  baseUrl: siteUrl,
  publicUrl: Schema.optionalKey(siteUrl),
  repositoryIds: PositiveIds,
  vpcServiceId: Schema.String.check(Schema.isPattern(uuidPattern)),
  dashboardOrigin: Schema.NonEmptyString,
  teamDomain: Schema.NonEmptyString,
  aud: Schema.NonEmptyString,
});

const gitea = (file: string) => {
  const config = Schema.decodeUnknownSync(Schema.fromJsonString(GiteaConfig), {
    onExcessProperty: 'error',
  })(readFileSync(file, 'utf8'));
  const origin = canonicalDashboardOrigin(config.dashboardOrigin);
  if (!origin) throw new Error('Expected an HTTPS dashboard origin');
  const vars = {
    SCM_PLATFORM: 'gitea',
    GITEA_BASE_URL: config.baseUrl,
    GITEA_PUBLIC_URL: config.publicUrl,
    GITEA_ALLOWED_REPOSITORY_IDS: JSON.stringify(config.repositoryIds),
    DASHBOARD_ORIGIN: origin,
    CLOUDFLARE_ACCESS_TEAM_DOMAIN: config.teamDomain,
    CLOUDFLARE_ACCESS_AUD: config.aud,
  };
  return (template: string) => {
    const application = replaceRequired(
      template,
      '"workers_dev": true',
      `"workers_dev": false,
      "preview_urls": false,
      "routes": ${JSON.stringify([{ pattern: new URL(origin).hostname, custom_domain: true }])}`,
    );
    const bindings = replaceRequired(
      replaceRequired(application, '"GITHUB_APP_PRIVATE_KEY"', '"GITEA_BOT_TOKEN"'),
      '"vpc_services": [',
      `"vpc_services": [
        {"binding":"GITEA","service_id":"${config.vpcServiceId}","remote":true},`,
    );
    return replaceRequired(bindings, /"vars": \{[^}]*\}/, `"vars": ${JSON.stringify(vars)}`);
  };
};

const renderDeploymentConfigs = (
  instanceName: string,
  d1DatabaseId: string,
  runnerVpcServiceId: string,
  renderPlatform: (template: string) => string,
  relayConfigFile?: string,
) => {
  if (
    !instanceNamePattern.test(instanceName) ||
    instanceName.length + longestDerivedSuffix.length > maxCloudflareNameLength
  ) {
    throw new Error('instance name must be DNS-safe and fit the derived Cloudflare resource names');
  }
  if (!uuidPattern.test(d1DatabaseId)) {
    throw new Error('D1 database ID must be a UUID');
  }
  if (!uuidPattern.test(runnerVpcServiceId)) {
    throw new Error('Runner VPC Service ID must be a UUID');
  }
  const directory = join(process.cwd(), 'apps/dashboard');
  const output = join(directory, `wrangler.${instanceName}.jsonc`);
  if (existsSync(output)) throw new Error('generated Wrangler config already exists');
  let application = readFileSync(join(directory, 'wrangler.jsonc'), 'utf8');
  application = replaceRequired(
    application,
    '"name": "compte-rendu-ingress"',
    `"name": "${instanceName}-ingress"`,
  );
  application = replaceRequired(
    application,
    '"database_name": "compte-rendu-review-state"',
    `"database_name": "${instanceName}-review-state"`,
  );
  application = replaceRequired(
    application,
    '"bucket_name": "compte-rendu-review-evidence"',
    `"bucket_name": "${instanceName}${longestDerivedSuffix}"`,
  );
  application = replaceRequired(
    application,
    '"service_id": "REPLACE_WITH_RUNNER_VPC_SERVICE_ID"',
    `"service_id": "${runnerVpcServiceId}"`,
  );
  application = replaceRequired(
    application,
    '"database_id": "REPLACE_WITH_D1_DATABASE_ID"',
    `"database_id": "${d1DatabaseId}"`,
  );

  application = renderPlatform(application);
  if (relayConfigFile !== undefined) {
    const config = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          accountId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
          databaseId: Schema.String.check(Schema.isPattern(uuidPattern)),
          hostname: Schema.String.check(
            Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/),
          ),
          gatewayId: Schema.String.check(Schema.isPattern(instanceNamePattern)),
          defaultRoute: RouteId,
          catalogSources: RelayCatalogSources,
        }),
      ),
      { onExcessProperty: 'error' },
    )(readFileSync(relayConfigFile, 'utf8'));
    if (config.databaseId.toLowerCase() === d1DatabaseId.toLowerCase())
      throw new Error('relay requires a separate D1 database');
    for (const source of config.catalogSources) {
      if (!('url' in source)) continue;
      const url = new URL(source.url);
      if (url.username || url.password || url.search || url.hash)
        throw new Error('public catalog requires a credential-free URL');
    }
    const relayDirectory = join(process.cwd(), 'apps/inference-worker');
    const relayOutput = join(relayDirectory, `wrangler.${instanceName}.jsonc`);
    const service = `${instanceName}-inference`;
    application = replaceRequired(
      application,
      '"vars": {',
      `"account_id": ${JSON.stringify(config.accountId)},
      "services": ${JSON.stringify([{ binding: 'INFERENCE_RELAY', service, entrypoint: 'InferenceWorker' }])},
      "vars": { "RELAY_DEFAULT_MODEL_ROUTE": ${JSON.stringify(config.defaultRoute)},`,
    );
    let relay = readFileSync(join(relayDirectory, 'wrangler.jsonc'), 'utf8');
    relay = replaceRequired(relay, '"compte-rendu-inference-worker"', JSON.stringify(service));
    relay = replaceRequired(
      relay,
      '"compte-rendu-relay-grants"',
      JSON.stringify(`${instanceName}-relay-grants`),
    );
    relay = replaceRequired(
      relay,
      '"REPLACE_WITH_RELAY_D1_DATABASE_ID"',
      JSON.stringify(config.databaseId),
    );
    relay = replaceRequired(
      relay,
      '"workers_dev": false',
      `"workers_dev": false,
      "account_id": ${JSON.stringify(config.accountId)},
      "routes": ${JSON.stringify([{ pattern: config.hostname, custom_domain: true }])},
      "vars": ${JSON.stringify({ AI_GATEWAY_ACCOUNT_ID: config.accountId, AI_GATEWAY_ID: config.gatewayId, RELAY_CATALOG_SOURCES: JSON.stringify(config.catalogSources) })},
      "secrets": {"required":["AI_GATEWAY_RUN_TOKEN"]}`,
    );
    writeFileSync(relayOutput, relay, { encoding: 'utf8', flag: 'wx' });
    try {
      writeFileSync(output, application, { encoding: 'utf8', flag: 'wx' });
    } catch (cause) {
      unlinkSync(relayOutput);
      throw cause;
    }
    return { application: output, inference: relayOutput };
  }
  writeFileSync(output, application, { encoding: 'utf8', flag: 'wx' });
  return { application: output };
};

const main = (args: readonly string[]) => {
  if (args[0] === '--gitea') {
    if (args.length < 5 || args.length > 6)
      throw new Error(
        'usage: render-wrangler-config --gitea <instance-name> <d1-uuid> <runner-vpc-service-uuid> <gitea-config-file> [relay-config-file]',
      );
    return renderDeploymentConfigs(args[1], args[2], args[3], gitea(args[4]), args[5]);
  }
  const checkName = args[5]?.trim();
  if (
    checkName &&
    (/^\[[\d,\s]*\]$/.test(checkName) || (checkName.startsWith('{') && checkName.endsWith('}')))
  ) {
    throw new Error(
      'the sixth argument is the GitHub Check name. Remove retired Bot ID lists and PostHog settings and pass a plain name or an empty string.',
    );
  }
  if (args.length < 5 || args.length > 7) {
    throw new Error(
      'usage: render-wrangler-config <instance-name> <github-app-id> <d1-uuid> <runner-vpc-service-uuid> <github-installation-ids-json> [github-check-name] [relay-config-file]',
    );
  }
  renderDeploymentConfigs(
    args[0],
    args[2],
    args[3],
    github(Number(args[1]), args[4], args[5]),
    args[6],
  );
};

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
  main(process.argv.slice(2));
}
