# Private Gitea pilot

Use a dedicated Worker, Runner, fresh review D1 database and private evidence
bucket for one Gitea 1.25.5 instance. Keep them separate from GitHub. All
authorized readers can see every admitted repository, branch, SHA, job, usage
summary and Architect recommendation. Choose the Access group accordingly.

## P0 — validate on the target network

Use a disposable private repository and record the observed results before
enabling production repositories. Local tests simulate these 1.25.5 behaviors.

- Run an outbound `cloudflared` tunnel on a host that resolves and reaches
  Gitea. Create a Workers VPC Service for its private host and port and save
  the service UUID for `GITEA`. Keep the separate [Runner VPC
  service](installation.md). Neither service needs a public tunnel hostname.
  Check DNS, port, TLS trust and any installation path prefix from both networks.
- Through `GITEA`, verify the Worker bot can read `/api/v1/user`,
  `/api/v1/repositories/{id}` and `/api/v1/repos/{owner}/{repo}/pulls/{n}`.
  Check `full_name`, draft state, base/head repository IDs, refs and SHAs.
  Grant the bot repository write access for native PR reviews and commit
  statuses. Verify review creation against a specific `commit_id`, listing
  (including pagination and nullable bodies or users), and status target URLs.
- On the Runner host use a separate read-only account. Verify Git fetch of
  both revisions and API reads of PRs, commits, issue comments, reviews and
  review comments. Confirm this account cannot publish. Keep its
  `GITEA_BASE_URL`, `GITEA_READ_USERNAME` and `GITEA_READ_TOKEN` in the
  protected Runner environment. Use HTTPS outside loopback. Keep the bot
  token only in Worker secrets.
- Confirm outbound HTTPS from Gitea and Runner to the dashboard domain.
  Verify the Gitea webhook destination allowlist permits that hostname.

## Access and machine paths

Create a Cloudflare Access self-hosted application for the entire dashboard
hostname. Allow only the pilot group. Copy its AUD tag and team domain.
Use more specific Access bypass applications for **only** the paths below.
The Worker authenticates these requests independently.

| Paths                                                             | Method     | Authentication                             |
| ----------------------------------------------------------------- | ---------- | ------------------------------------------ |
| `/webhooks/gitea`                                                 | POST       | Raw-body HMAC-SHA256 with `WEBHOOK_SECRET` |
| `/runner-claim`                                                   | POST, HEAD | Bearer `RUNNER_CALLBACK_TOKEN`             |
| `/runner-callback`, `/runner-progress`, `/runner-evidence`        | POST       | Same bearer                                |
| `/runner-llm/issue-v2`, `/runner-llm/usage`, `/runner-llm/revoke` | POST       | Same bearer                                |

Keep every page and all of `/api/*` behind Access. Remove alternate routes,
disable workers.dev and preview URLs, and bypass any cache rules on this
host. The Worker checks the canonical origin and verifies the Access assertion
or cookie against the team's signing keys, issuer, audience and validity window.

## Deploy

Follow [installation](installation.md) for build, storage, Runner and
[relay](llm-service.md) provisioning. Replace the GitHub setup and rendering
steps with a local, credential-free `gitea.json` like this one.

```json
{
  "baseUrl": "https://forge.internal",
  "publicUrl": "https://git.corp.example",
  "repositoryIds": [7],
  "vpcServiceId": "01234567-89ab-4cde-8123-456789abcdef",
  "dashboardOrigin": "https://reviews.example.com",
  "teamDomain": "team.cloudflareaccess.com",
  "aud": "<Access application AUD>"
}
```

Use site roots including any subpath. Omit `publicUrl` if browsers can use
`baseUrl`. Supply numeric repository IDs. The renderer binds the custom domain
and both VPC services. It sets `SCM_PLATFORM=gitea`, `DASHBOARD_ORIGIN`,
`CLOUDFLARE_ACCESS_TEAM_DOMAIN` and `CLOUDFLARE_ACCESS_AUD` from this file.
Pass the relay file for managed inference.

```sh
corepack pnpm render:wrangler --gitea pilot "$D1_UUID" "$RUNNER_VPC_UUID" gitea.json relay.json
config=apps/dashboard/wrangler.pilot.jsonc
corepack pnpm dlx wrangler@4.124.0 d1 migrations apply REVIEW_DB --remote --config "$config"
for key in GITEA_BOT_TOKEN WEBHOOK_SECRET RUNNER_CALLBACK_TOKEN RUNNER_AUTH_TOKEN; do
  corepack pnpm dlx wrangler@4.124.0 secret put "$key" --config "$config"
done
corepack pnpm dlx wrangler@4.124.0 deploy --config "$config"
```

Deploy the relay first. Its `defaultRoute` supplies the deployment default
model at admission. Settings are read-only. Match both Runner secrets and set
`RUNNER_CALLBACK_URL` to the dashboard origin plus `/runner-callback`.
Start the matching Runner build.

## Verification and rollback

1. Add a Gitea JSON webhook to `https://reviews.example.com/webhooks/gitea`
   with the same secret. Enable pull requests and pull request synchronization.
   Check deliveries for `X-Gitea-Event: pull_request`, a delivery ID and a hex
   signature. Expect `opened` and `synchronized` actions and HTTP 202.
2. Open a non-draft same-repository PR and push another commit. Confirm the
   latest SHA is claimed and gets one native review and a terminal commit
   status after pending. Check the verdict and Sandbox destruction.
3. Follow the status link through Access to `/jobs/{runId}`. Verify the PR
   link, branches, SHAs and usage. Confirm signed-out and unauthorized readers
   cannot read the page or its JSON, alternate hosts fail, and unsigned
   machine requests are rejected without a login redirect.
4. Disable the webhook, drain jobs and verify cleanup before stopping
   the Runner. For rollback, restore the previous matching Worker and Runner
   builds with their configuration, keep Access enabled and repeat the checks
   with the disposable repository before resuming traffic.
5. For removal, remove the webhook, Worker routes and deployments, then the
   Access apps and bypasses. Revoke pilot credentials, remove dedicated VPC
   services and tunnel, and retire pilot D1, R2, relay and host data per
   [retention and removal procedures](operations.md).
