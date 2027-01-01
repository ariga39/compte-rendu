# Standalone Compose examples

These files are placeholder templates, not deployment credentials. Follow the
[standalone Compose runbook](../../docs/standalone-compose.md) to create the
secret files in `SECRETS_DIR` and fill in the environment values.

- `.env.example` — Compose environment template for the existing-Gitea stack.
  The optional fresh Gitea overlay variables are commented out at the bottom.
- `READERS.example` — the JSON object schema for the `READERS` secret. Generate
  real values with Node's default `crypto.scryptSync(password, salt, 64)`;
  never reuse an example hash.

Required files in `SECRETS_DIR`:

| File                              | Used by                                                 |
| --------------------------------- | ------------------------------------------------------- |
| `AI_GATEWAY_RUN_TOKEN`            | relay                                                   |
| `GITEA_BOT_TOKEN`                 | app                                                     |
| `READERS`                         | app                                                     |
| `RELAY_CONTROL_TOKEN`             | app, relay                                              |
| `RUNNER_AUTH_TOKEN`               | app                                                     |
| `RUNNER_CALLBACK_TOKEN`           | app                                                     |
| `WEBHOOK_SECRET`                  | app                                                     |
| `app-tls.crt` / `app-tls.key`     | app (mounted as `/run/secrets/tls.crt` and `tls.key`)   |
| `relay-tls.crt` / `relay-tls.key` | relay (mounted as `/run/secrets/tls.crt` and `tls.key`) |
| `lan-ca.crt`                      | app, optional fresh Gitea                               |
| `runner-ca.crt`                   | app                                                     |
| `runner-client.crt`               | app                                                     |
| `runner-client.key`               | app                                                     |
| `gitea-tls.crt` / `gitea-tls.key` | optional fresh Gitea                                    |
| `gitea-secret-key`                | optional fresh Gitea                                    |
