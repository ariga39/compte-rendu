# Standalone Compose stack

This guide runs the Gitea-only Compte rendu stack as local Node 24 services in
Docker Compose. It is a separate deployment target from the hosted Cloudflare
Workers: no existing Worker manifests, D1/R2 bindings, or GitHub deployment are
changed. The Runner stays on its host and continues to use the existing
sandbox backends. Its mutual-TLS listener is used by the app only for job
cancellation (`RUNNER_ORIGIN`), while Runner callbacks/claims go to the app over
HTTPS with `RUNNER_CALLBACK_TOKEN` and local Runner maintenance stays on its
loopback port. Configure the cancellation listener with
[Runner mTLS](runner-mtls.md) and the backend with the
[Runner configuration](installation.md#runner-configuration) and
[microsandbox guide](microsandbox.md).

Use angle-bracket values in this guide as placeholders for deployment-specific
values. Do not commit secret files, private keys, tokens, or generated `.env`
files.

## What runs

`compose.yaml` starts two services from one multi-stage `Dockerfile`:

| Service | Container command                     | Listener                                                                             | Persistent state                                    |
| ------- | ------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `app`   | `node apps/standalone/dist/app.mjs`   | HTTPS `0.0.0.0:8443` for `DASHBOARD_ORIGIN`                                          | `app-data` at `/data` (`state.sqlite`, `evidence/`) |
| `relay` | `node apps/standalone/dist/relay.mjs` | HTTPS `0.0.0.0:8443` for `INFERENCE_ORIGIN`; HTTP control only on `172.29.51.3:8080` | `relay-data` at `/data` (`state.sqlite`)            |

The app handles authentication, `/api/*`, webhooks, and Runner machine routes
before delegating dashboard pages and assets to the adapter-node build at
`/srv/apps/dashboard/build/handler.js`. SSR reads use the app's in-process
reader, not a second HTTP proxy.

Bootstrapping and TLS are intentionally split:

- Both containers run as distinct non-root users (`10001:10001` for app,
  `10002:10002` for relay), with a read-only root filesystem, all Linux
  capabilities dropped, no-new-privileges, and only `/data` and `/tmp` writable.
- Compose secrets are mounted read-only under `/run/secrets/<UPPERCASE_NAME>`
  and are never placed in environment variables.
- The control HTTP listener is bound only to the relay's address on the
  internal `control` network (`172.29.51.0/24`): app `172.29.51.2`, relay
  `172.29.51.3`. It is not published to the host. App and relay do not share a
  general data network; each has its own outbound bridge network.
- The app trusts `lan-ca.crt` through `NODE_EXTRA_CA_CERTS`. The relay uses the
  public Node CA bundle for Cloudflare AI Gateway.
- Images are pinned by digest: Node 24 (`node:24-bookworm-slim`) and, for the
  optional overlay, Gitea 1.25.5 rootless.

Existing Gitea is the default: `compose.yaml` connects the app to the Gitea
given by `GITEA_BASE_URL`. `compose.gitea.yaml` is a small optional overlay that
adds a fresh rootless Gitea 1.25.5 service on the app network for evaluation.

## Prepare secrets

Create a private directory outside the checkout, owned by the deployment
operator with mode `0700`, and put these files in it. Compose file secrets are
bind-mounted read-only and preserve the host file's numeric UID/mode, while
containers run as UIDs `10001` (app), `10002` (relay), and `1000` (overlay
Gitea). Make each secret file readable by those users and not writable, with
the parent directory still private. For example, as the operator:

```sh
install -d -m 0700 /etc/compte-rendu/secrets
# Create or install each file, then make it read-only and readable by the
# distinct container UIDs. The 0700 directory limits host traversal.
chmod 0444 /etc/compte-rendu/secrets/*
```

If your host policy disallows mode `0444` files, instead assign ownership or a
shared group plus mode `0440`/`0400` only when every consuming container UID
matches that owner/group (for example root-owned `0444` or per-service files
with matching UIDs). Do not leave files as operator-only `0600`: the
non-root containers cannot read them and startup fails.

```text
AI_GATEWAY_RUN_TOKEN
GITEA_BOT_TOKEN
READERS
RELAY_CONTROL_TOKEN
RUNNER_AUTH_TOKEN
RUNNER_CALLBACK_TOKEN
WEBHOOK_SECRET
app-tls.crt
app-tls.key
relay-tls.crt
relay-tls.key
lan-ca.crt
runner-ca.crt
runner-client.crt
runner-client.key

# Optional fresh Gitea overlay:
gitea-tls.crt
gitea-tls.key
gitea-secret-key
```

The app and relay read secret files with `readFileSync('/run/secrets/' + NAME,
'utf8').trim()`. Do not export their contents as environment variables.

- `app-tls.crt` and `app-tls.key`: the app's HTTPS server certificate and key.
  The certificate SAN must cover `DASHBOARD_HOSTNAME` and it must be trusted
  by browsers, Gitea, and the Runner host. The app receives them read-only as
  `/run/secrets/tls.crt` and `/run/secrets/tls.key`.
- `relay-tls.crt` and `relay-tls.key`: the relay's own HTTPS certificate and key,
  covering the host name in `INFERENCE_ORIGIN` and trusted by Runner/model
  clients. The relay receives them read-only as `/run/secrets/tls.crt` and
  `/run/secrets/tls.key`. Do not share the app and relay TLS key material.
  Do not put a passphrase on either key.
- Optional fresh Gitea overlay: `gitea-tls.crt` and `gitea-tls.key` (a native
  HTTPS certificate whose SAN covers `GITEA_DOMAIN`, signed by a CA your clients
  trust, such as `lan-ca.crt`), plus `gitea-secret-key` (a high-entropy Gitea
  secret key file). The overlay reads the secret key from that file at startup;
  it is not stored in an environment file.
- `lan-ca.crt`: the private CA that signs Gitea, Runner, or other LAN endpoints
  the app calls. Node loads it through `NODE_EXTRA_CA_CERTS=/run/secrets/lan-ca.crt`.
  The optional fresh Gitea overlay also mounts it and sets `SSL_CERT_FILE` so
  Gitea trusts the dashboard webhook certificate.
- `runner-ca.crt`, `runner-client.crt`, `runner-client.key`: the app's client
  credentials for the host Runner's mutual-TLS **job-cancellation** service.
  This is not the callback/claim endpoint (the Runner calls the app at
  `DASHBOARD_ORIGIN` with `RUNNER_CALLBACK_TOKEN`) and not the local maintenance
  listener. Follow [Runner mTLS](runner-mtls.md) for the matching Runner server
  certificate and `RUNNER_ORIGIN`.
- `GITEA_BOT_TOKEN`: a Gitea bot account token with repository read/write
  access for reviews and commit statuses.
- `WEBHOOK_SECRET`: high-entropy hex secret shared with the Gitea pull-request
  webhook.
- `RUNNER_CALLBACK_TOKEN`: shared bearer token for Runner claim, callback,
  progress, evidence, and LLM control routes. Keep it identical to the Runner.
- `RUNNER_AUTH_TOKEN`: bearer token for the app's authenticated Runner
  job-cancellation client. Keep it identical to the Runner.
- `RELAY_CONTROL_TOKEN`: high-entropy token shared only by the app and relay
  internal control HTTP listener.
- `AI_GATEWAY_RUN_TOKEN`: Cloudflare AI Gateway Run token used by the relay.
- `READERS`: a JSON object mapping each dashboard login name to
  `saltHex:hashHex`, where `hashHex` is a 64-byte Node `crypto.scryptSync`
  hash using the default scrypt parameters:

  ```sh
  node --input-type=module -e '
    import { randomBytes, scryptSync } from "node:crypto";
    const login = process.argv[1];
    const password = process.argv[2];
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 64);
    console.log(JSON.stringify({ [login]: salt.toString("hex") + ":" + hash.toString("hex") }));
  ' '<LOGIN>' '<PASSWORD>'
  ```

  Use a disposable password or a secret prompt, not a shell history value.
  `examples/standalone/READERS.example` shows the schema; it contains no usable
  credential.

Generate random shared tokens with a cryptographically secure source, for
example `openssl rand -hex 32`. Create the Runner certificates and keys as
described in [Runner mTLS](runner-mtls.md). Never copy production credentials
into the checkout.

## Configure and start (existing Gitea)

Copy `examples/standalone/.env.example` to a private file outside the
checkout, replace every placeholder, and keep it unreadable by other users.
Required values include:

- `SECRETS_DIR`: absolute path to the secret directory above.
- `DASHBOARD_HOST_PORT`, `DASHBOARD_HOSTNAME`, and `DASHBOARD_ORIGIN`: the
  published dashboard HTTPS port, the bare hostname matching the app
  certificate SAN, and the canonical HTTPS origin (no path, query, or
  credentials). Include `:DASHBOARD_HOST_PORT` in `DASHBOARD_ORIGIN` when the
  port is not 443. Existing-Gitea deployments may choose another host port,
  but the fresh Gitea overlay requires `DASHBOARD_HOST_PORT=8443` and
  `DASHBOARD_ORIGIN=https://<DASHBOARD_HOSTNAME>:8443` because Gitea reaches
  the webhook through the Docker-internal alias on app port 8443. Compose
  gives the app this hostname as a network alias on `app-net`, so the fresh
  overlay avoids host or private DNS for the webhook. The app TLS certificate
  SAN must cover `DASHBOARD_HOSTNAME`; the origin must pass strict Host/SNI.
- `INFERENCE_HOST_PORT` and `INFERENCE_ORIGIN`: the inference listener must be
  reachable on host port `443` (`INFERENCE_HOST_PORT=443`) at
  `INFERENCE_ORIGIN=https://<INFERENCE_FQDN>`. The Runner only accepts the
  managed model base URL `https://<INFERENCE_FQDN>/v1` on port 443; do not
  publish the relay on an arbitrary host port. The relay TLS certificate SAN
  must cover `<INFERENCE_FQDN>`.
- `GITEA_BASE_URL`, `GITEA_PUBLIC_URL`, and `GITEA_ALLOWED_REPOSITORY_IDS`.
  `GITEA_ALLOWED_REPOSITORY_IDS` is a numeric JSON array; only those repository
  IDs are admitted. Both URLs are HTTPS for the app and Runner; for the fresh
  overlay use `https://<GITEA_DOMAIN>:3000` with `GITEA_HOST_PORT=3000` and
  keep `GITEA_DOMAIN` equal to the `gitea-tls.crt` SAN.
- `RUNNER_ORIGIN`: the HTTPS origin of the host Runner's mutually authenticated
  job-cancellation service, reachable from the app container. It is not used
  for Runner callbacks/claims or local maintenance. Subscribe the certificate
  and route as described in [Runner mTLS](runner-mtls.md).
- `RELAY_DEFAULT_MODEL_ROUTE`, `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_ID`, and
  `RELAY_CATALOG_SOURCES`. The catalog sources JSON follows the managed
  [model catalog](llm-service.md#managed-relay-model-catalog); keep its route
  IDs aligned with `RELAY_DEFAULT_MODEL_ROUTE`.
- `COMMIT_SHA`: the immutable commit being built. Docker builds intentionally
  exclude `.git`; the image build uses `COMMIT_SHA` and
  `COMPTE_RENDU_DASHBOARD_TARGET=node` instead of reading Git history.

Build and start:

```sh
COMMIT_SHA=<COMMIT_SHA> docker compose --env-file <PRIVATE_ENV_FILE> build
docker compose --env-file <PRIVATE_ENV_FILE> up -d
```

The compose build targets are `app` and `relay`. They run
`corepack pnpm --filter @compte-rendu/dashboard build:node` and
`node scripts/build-standalone.mjs`. The build script uses the existing Vite+
pack toolchain to emit exactly `apps/standalone/dist/app.mjs` and
`apps/standalone/dist/relay.mjs`, preserving `import.meta.url` so the two
entries resolve `apps/core/migrations/` and
`apps/inference-worker/migrations/`, and rejecting runtime imports of source or
package files. The build succeeds without a `.git` directory in the context
because `.dockerignore` excludes Git metadata, local outputs, secrets, and
hosted deployment files.

Bind mounts are avoided by default. Named volumes `app-data` and `relay-data`
persist SQLite databases and archived evidence, and the image creates `/data`
with mode `0700` for the container's own non-root UID. To use an operator-owned
host directory instead, replace the volume with a bind mount and ensure its
owner matches UID `10001` (app) or `10002` (relay) and its mode is `0700`.

The app and relay expose only published HTTPS listeners to the host; choose
`DASHBOARD_BIND_ADDRESS` and `INFERENCE_BIND_ADDRESS` for the network interface
you want to serve. `INFERENCE_HOST_PORT` must be `443` because the Runner only
accepts `https://<INFERENCE_FQDN>/v1` on port 443. For existing Gitea, the
dashboard may use another host port when `DASHBOARD_ORIGIN` matches; if the
dashboard and inference share a host IP and need port 443, use separate bind
IPs or a non-443 dashboard port for existing Gitea. The fresh overlay requires
`DASHBOARD_HOST_PORT=8443` and `:8443` in `DASHBOARD_ORIGIN`, as described
below. Make sure the Runner host can resolve and reach the dashboard and
inference hostnames, and that Gitea can reach the dashboard webhook URL.

Restrict host access with the host firewall: allow the dashboard origin only
from operator networks and Gitea, allow the inference origin only from Runner
hosts that issue model traffic, and never publish the control network or the
relay's control port. If a host has multiple interfaces, bind
`DASHBOARD_BIND_ADDRESS`, `INFERENCE_BIND_ADDRESS`, and (for the overlay)
`GITEA_BIND_ADDRESS` to the intended address rather than `0.0.0.0`. The internal
control network (`172.29.51.0/24`) has no host route or published ports.

## Optional fresh Gitea overlay

To evaluate a disposable Gitea without an existing instance, use the overlay
and uncomment/set the overlay variables in your private environment file:

```sh
docker compose --env-file <PRIVATE_ENV_FILE> \
  -f compose.yaml -f compose.gitea.yaml up -d
```

Supply the overlay secret files described above: `gitea-tls.crt/key` (SAN for
`GITEA_DOMAIN`, signed by a CA trusted by clients) and `gitea-secret-key`.
For the overlay, use these fixed internal URLs and ports:

- `DASHBOARD_HOST_PORT=8443`, `DASHBOARD_ORIGIN=https://<DASHBOARD_HOSTNAME>:8443`
  and the matching `DASHBOARD_HOSTNAME` (also in the app certificate SAN).
- `GITEA_DOMAIN=<GITEA_DOMAIN>` (matching the Gitea certificate SAN; defaults to
  `gitea.internal`), `GITEA_HOST_PORT=3000`,
  `GITEA_PUBLIC_URL=https://<GITEA_DOMAIN>:3000`, and
  `GITEA_BASE_URL=https://<GITEA_DOMAIN>:3000`.

The app joins `app-net` with a network alias equal to `DASHBOARD_HOSTNAME`, and
the Gitea overlay joins `app-net` with a network alias equal to `GITEA_DOMAIN`.
Therefore Gitea resolves the webhook host directly to the app container inside
Docker, and the webhook URL is
`https://<DASHBOARD_HOSTNAME>:8443/webhooks/gitea`. Do not use an
external/private DNS name for the dashboard alias that the Gitea container
cannot resolve, and keep `GITEA__webhook__ALLOWED_HOST_LIST` scoped to that
same `DASHBOARD_HOSTNAME`. The overlay enables Gitea's native HTTPS listener on
container port 3000 (never plain HTTP), disables registration, SSH, LFS,
packages, and Actions, mounts `lan-ca.crt` as Gitea's trusted CA
(`SSL_CERT_FILE`), and reads its secret key from the mounted file. It stores
data in `gitea-data`, configuration in `gitea-config`, and publishes HTTPS only
on the configured host bind address (default `127.0.0.1:3000`). Add the Gitea
hostname to your hosts/DNS and trust the certificate CA on browser/Runner
hosts; the app already trusts `lan-ca.crt`. On the host Runner, use the same
HTTPS `GITEA_BASE_URL=https://<GITEA_DOMAIN>:3000` (and `GITEA_HOST_PORT=3000`
on the host mapping) with `NODE_EXTRA_CA_CERTS` and `GIT_SSL_CAINFO` set to
`lan-ca.crt`.

Registration is disabled, so create the first administrator from the Gitea CLI
inside the running overlay container before signing in (use a placeholder
password or `--random-password`; avoid recording a real password in shell
history):

```sh
docker compose --env-file <PRIVATE_ENV_FILE> \
  -f compose.yaml -f compose.gitea.yaml exec -T gitea \
  /usr/local/bin/gitea admin user create --username <GITEA_ADMIN> \
  --password '<GITEA_ADMIN_PASSWORD>' --email <GITEA_ADMIN_EMAIL> \
  --admin --must-change-password=false
```

Then sign in to the Gitea HTTPS URL, create a bot account and token with
repository write access, and add a pull-request webhook to
`https://<DASHBOARD_HOSTNAME>:8443/webhooks/gitea` with `X-Gitea-Signature`
using `WEBHOOK_SECRET`. If you need a durable evaluation instance instead of a
disposable one, use an existing HTTPS Gitea and the default compose file.

## Configure the Runner host

Keep the Runner outside Compose on a host that can reach the dashboard and
inference hosts. Runner callbacks and claims use the app HTTPS endpoint below
with `RUNNER_CALLBACK_TOKEN`; configure the mutual-TLS job-cancellation listener
per [Runner mTLS](runner-mtls.md). The Runner's local maintenance endpoints
remain on its loopback port `8080` and are not exposed through `RUNNER_ORIGIN`
or mutual TLS. Set the managed inference environment:

```text
RUNNER_LLM_RELAY=1
RUNNER_CALLBACK_URL=https://<DASHBOARD_HOST>:<DASHBOARD_PORT>/runner-callback
RUNNER_CALLBACK_TOKEN=<same value as the app secret>
RUNNER_AUTH_TOKEN=<same value as the app secret>
REVIEW_MODEL_CONFIG={"baseUrl":"https://<INFERENCE_HOST>/v1"}
GITEA_BASE_URL=<https://GITEA_FQDN, or https://<GITEA_DOMAIN>:3000 for the fresh overlay>
GITEA_READ_USERNAME=<read-only Gitea account>
GITEA_READ_TOKEN=<read-only Gitea token>
NODE_EXTRA_CA_CERTS=<host path to lan-ca.crt>
GIT_SSL_CAINFO=<host path to lan-ca.crt>
```

For microsandbox, also set `RUNNER_SANDBOX_RUNTIME=microsandbox`,
`MICROSANDBOX_IMAGE`, `MICROSANDBOX_INFERENCE_CA_FILE=<host path to
lan-ca.crt>`, and the private inference IPv4 policy described in the
[microsandbox guide](microsandbox.md). Only configure the 0.8.7 pilot settings
for a pilot host; do not change existing production deployments for it. If
the Runner host must reach the app through a Docker bridge gateway, use a
reachable host address/hostname and include it in the TLS certificate SANs; do
not weaken certificate verification. `REVIEW_MODEL_CONFIG` must use the HTTPS
FQDN on port 443 with `/v1`; `INFERENCE_HOST_PORT` must therefore be 443.
`GITEA_BASE_URL` must be HTTPS outside loopback for the Runner and the app;
plain HTTP is not supported.

## Verify and operate

1. Inspect the resolved configuration without starting services:

   ```sh
   docker compose --env-file <PRIVATE_ENV_FILE> config --quiet
   docker compose --env-file <PRIVATE_ENV_FILE> \
     -f compose.yaml -f compose.gitea.yaml config --quiet
   ```

2. Confirm both containers are running as the intended users and that state is
   private:

   ```sh
   docker compose --env-file <PRIVATE_ENV_FILE> ps
   docker compose --env-file <PRIVATE_ENV_FILE> exec -T app id
   docker compose --env-file <PRIVATE_ENV_FILE> exec -T app stat -c '%a %U' /data
   docker compose --env-file <PRIVATE_ENV_FILE> exec -T relay id
   ```

3. Verify HTTPS with CA validation, strict SNI/Host checks, and the expected
   HTTP statuses from a host that trusts `lan-ca.crt`. Do not use `curl --fail`
   for these expected 401/404/421 responses because `--fail` exits 22:

   ```sh
   test "$(curl --silent --show-error --cacert <LAN_CA_PATH> --output /dev/null \
     --write-out '%{http_code}' https://<DASHBOARD_HOSTNAME>:<DASHBOARD_HOST_PORT>/api/session)" = "401"
   test "$(curl --silent --show-error --cacert <LAN_CA_PATH> --output /dev/null \
     --write-out '%{http_code}' https://<INFERENCE_FQDN>/v1/does-not-exist)" = "404"
   test "$(curl --silent --show-error --cacert <LAN_CA_PATH> --output /dev/null \
     --header 'Host: <WRONG_HOST>' --write-out '%{http_code}' \
     https://<DASHBOARD_HOSTNAME>:<DASHBOARD_HOST_PORT>/api/session)" = "421"
   ```

   Requests with another SNI name must also be rejected during TLS. Confirm
   `docker compose ... port relay 8080` returns nothing: control HTTP is
   reachable only from the internal `control` network. Check logs with
   `docker compose --env-file <PRIVATE_ENV_FILE> logs -f app relay`.

4. Configure the Gitea webhook at
   `<DASHBOARD_ORIGIN>/webhooks/gitea` with pull-request and synchronization
   events, then trigger a disposable non-draft same-repository PR. Follow the
   full acceptance sequence in the
   [private Gitea pilot guide](gitea-private-deployment.md#verification-and-rollback):
   verify the preview/review result, terminal commit status, archived private
   evidence, and confirmed Sandbox destruction. Do not publish repository
   contents, credentials, or session transcripts.

5. Back up `app-data` and `relay-data` together with `SECRETS_DIR` and the
   private environment file before upgrades. The containers apply pending
   SQLite migrations at startup; do not edit applied migration files. Upgrade
   app and relay together in a maintenance window, drain the Runner first per
   [operations](operations.md#drain-before-maintenance), rebuild with the new
   `COMMIT_SHA`, and start the matching Runner release. For rollback, restore
   the previous image/configuration and preserve the databases and evidence.

6. To remove the stack, stop the Runner and then run
   `docker compose --env-file <PRIVATE_ENV_FILE> down`. Add `--volumes` only
   when you intentionally discard `app-data` and `relay-data`; retire the
   credentials and secrets according to your normal private-data procedure.

## Automated checks

Run the local standalone gate script from the repository root:

```sh
scripts/check-standalone.sh
```

It runs the dashboard Node SSR check, the standalone bundle build, and
`scripts/standalone-smoke.mjs`. The smoke script validates both compose files,
builds the images from a git-free context with `COMMIT_SHA`, starts an isolated
internal stack with the fresh Gitea overlay, and checks non-root/read-only/
no-privilege container settings, read-only secret mounts and isolation, private
`/data` ownership, separate app/relay certificates, the first authenticated
dashboard `/` response, strict TLS Host/SNI handling, native Gitea HTTPS with a
file-based secret key and scoped webhook allowlist, the unpublished internal
control endpoint, and cleans up its disposable project. It creates temporary
test certificates and placeholder secrets outside the checkout, uses only
internal Docker networks with no published host ports, and does not contact
external services, AI Gateway, or the Runner. Use
`node scripts/standalone-smoke.mjs --config-only` to validate only the compose
configuration.
