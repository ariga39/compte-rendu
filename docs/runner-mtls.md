# Runner LAN mTLS listener

The native Runner keeps its existing plaintext loopback listener at
`127.0.0.1:${PORT:-8080}` for hosted Cloudflare VPC control and for maintenance.
That listener, its defaults, its shutdown behavior and its routes are unchanged.

For a standalone Gitea deployment whose Compose application calls the Runner
directly on a private LAN, an operator can opt in to a second, mutually
authenticated TLS listener. It exists only to send the targeted
`DELETE /jobs/{jobId}` request. It is not a replacement for the loopback
listener and does not change the hosted Worker or Runner protocol.

## Security boundary

The LAN listener fails closed:

- Every configured field is required together. Setting only part of the
  configuration stops Runner startup instead of falling back to an insecure
  default. With none of the `RUNNER_MTLS_*` variables set, the listener is
  disabled and the existing loopback-only behavior is unchanged.
- It binds only the explicit, non-wildcard IP address and fixed port in the
  settings. Wildcard addresses such as `0.0.0.0`, `::` and their expanded or
  mapped equivalents, and port `0`, are rejected. There is no default bind
  address or port.
- The TLS server presents the configured server certificate and requires a
  client certificate signed by the dedicated client CA. Missing client
  certificates and certificates from another CA fail during the TLS handshake.
- TLS SNI and the HTTP `Host` authority must match `RUNNER_MTLS_SERVER_NAME`
  (with the configured listener port, or without a port). Other names fail
  before routing.
- Only exact `DELETE /jobs/<jobId>` requests reach the Runner. Queries, trailing
  or duplicate slashes, encoded paths, alternate methods, maintenance routes,
  callback routes and all other paths return `404`. In particular,
  `/maintenance` is never exposed by this listener.
- The existing `RUNNER_AUTH_TOKEN` bearer is still required and is checked
  before dispatch.

Use this listener only on a private LAN interface or container network. Do not
publish its port through a public tunnel, ingress, reverse proxy or firewall
rule. The loopback listener remains the only maintenance control path.

Keep the server private key and client private keys outside repository
checkouts and mounts visible to Sandboxes. The Runner needs the server
certificate, server private key and the client CA certificate. The Compose
application needs its client certificate, client private key and the server CA
certificate. Keep the client CA private key off the Runner host.

## Settings

Set all of these variables in the Runner environment file or service
environment. Paths should be absolute and readable by the Runner service
account.

| Variable                       | Meaning                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| `RUNNER_AUTH_TOKEN`            | Existing Runner bearer token; required when the LAN listener is enabled                       |
| `RUNNER_MTLS_BIND_ADDRESS`     | Explicit non-wildcard literal IPv4 or IPv6 address to bind                                    |
| `RUNNER_MTLS_PORT`             | Explicit fixed TCP port (`1`-`65535`, for example `8443`)                                     |
| `RUNNER_MTLS_SERVER_NAME`      | DNS name that must match the certificate SAN, TLS SNI and HTTP `Host`                         |
| `RUNNER_MTLS_SERVER_CERT_FILE` | PEM server certificate chain                                                                  |
| `RUNNER_MTLS_SERVER_KEY_FILE`  | PEM server private key                                                                        |
| `RUNNER_MTLS_CLIENT_CA_FILE`   | PEM dedicated client CA certificate (a bundle of old and new CAs is accepted during rotation) |

Example Runner environment additions:

```dotenv
RUNNER_AUTH_TOKEN=<existing-runner-bearer-token>
RUNNER_MTLS_BIND_ADDRESS=10.20.0.10
RUNNER_MTLS_PORT=8443
RUNNER_MTLS_SERVER_NAME=runner.internal
RUNNER_MTLS_SERVER_CERT_FILE=/etc/compte-rendu/runner-mtls/server.crt
RUNNER_MTLS_SERVER_KEY_FILE=/etc/compte-rendu/runner-mtls/server.key
RUNNER_MTLS_CLIENT_CA_FILE=/etc/compte-rendu/runner-mtls/client-ca.crt
```

The server certificate must contain a subject alternative name for
`RUNNER_MTLS_SERVER_NAME`. The client certificate must be issued by the
dedicated client CA, not by the server CA. Restrict the server private key to
the Runner account, for example mode `0600`; the certificate and CA files can
be read-only to that account. Prefer a TLS 1.2 or newer client.

### Example certificate layout

Generate the server CA/key and the dedicated client CA/key separately. Only
the server certificate/key and the client CA certificate belong on the Runner.

```sh
# Server identity (server CA key stays offline)
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout server-ca.key -out server-ca.crt -days 3650 \
  -subj '/CN=Compte rendu Runner server CA'
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr \
  -subj '/CN=runner.internal' \
  -addext 'subjectAltName=DNS:runner.internal' \
  -addext 'extendedKeyUsage=serverAuth'
openssl x509 -req -in server.csr -CA server-ca.crt -CAkey server-ca.key \
  -CAcreateserial -out server.crt -days 90 -copy_extensions copy

# Dedicated client CA (private key stays off the Runner)
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout client-ca.key -out client-ca.crt -days 3650 \
  -subj '/CN=Compte rendu standalone client CA'
openssl req -newkey rsa:2048 -nodes -keyout client.key -out client.csr \
  -subj '/CN=standalone-compose' -addext 'extendedKeyUsage=clientAuth'
openssl x509 -req -in client.csr -CA client-ca.crt -CAkey client-ca.key \
  -CAcreateserial -out client.crt -days 90 -copy_extensions copy
```

Set the certificate files and keys to the ownership and modes appropriate for
the Runner and application service accounts. Replace the names and validity
periods with the deployment's own values.

## Native Runner operation

Build the Runner and install the complete `apps/runner/dist/` directory in an
immutable release directory as described in [Installation](installation.md).
Add the `RUNNER_MTLS_*` settings to the existing mission-critical Runner
`EnvironmentFile`. The loopback listener remains on `127.0.0.1:${PORT:-8080}`;
the LAN listener starts only after Runner initialization succeeds.

Restart the Runner listener with the existing systemd unit. A compatible
listener replacement keeps admitted jobs running through `KillMode=process`;
use [drain before maintenance](operations.md#drain-before-maintenance) when you
need to stop jobs or the Sandbox backend. Maintenance remains available only
through the loopback listener:

```sh
curl --fail --silent --show-error --config "$RUNNER_CURL_CONFIG" \
  "$RUNNER_ORIGIN/maintenance"
```

For the LAN listener, keep the bearer token in a mode-`0600` curl
configuration file on the caller host and pass the client certificate, key and
server CA there:

```ini
header = "Authorization: Bearer <existing-runner-bearer-token>"
cert = "/etc/compte-rendu/runner-mtls/client.crt"
key = "/etc/compte-rendu/runner-mtls/client.key"
cacert = "/etc/compte-rendu/runner-mtls/server-ca.crt"
```

Resolve `runner.internal` to the Runner's LAN address (or use the deployment's
DNS) and send the targeted stop request:

```sh
curl --fail --silent --show-error --config /etc/compte-rendu/runner-mtls/client.curl \
  --request DELETE \
  --header 'x-compte-rendu-claim-deadline: <claim-deadline-ephemeral-ms>' \
  'https://runner.internal:8443/jobs/<job-id>'
```

`200` reports terminal cleanup confirmation and `202` reports a pending stop;
the existing Runner job semantics are unchanged. Verify the fail-closed paths
from the caller host:

- Removing the client certificate/key or using a certificate from another CA
  fails the TLS handshake.
- Connecting with the wrong SNI server name fails the TLS handshake. A request
  with another `Host` authority returns `421`.
- Omitting or changing the bearer returns `401`.
- `GET /maintenance` or any other route on the LAN listener returns `404`;
  maintenance must still be called on `http://127.0.0.1:8080`.
- Partial `RUNNER_MTLS_*` settings prevent Runner startup rather than opening
  an unprotected listener.

## Trust renewal

Certificate and CA files are read when the Runner listener starts, so trust
changes require a listener restart. Use overlapping validity so a renewal
never has a gap.

1. **Server certificate renewal.** Issue a new server certificate/key for
   `RUNNER_MTLS_SERVER_NAME` from the server CA (or a new server CA). Install
   the server file atomically, update the application's trusted server CA
   bundle during a CA change, restart the Runner listener, verify a real
   authenticated request, then remove the old server trust/certificate.
2. **Client CA renewal.** Append the new client CA certificate to the existing
   client CA PEM file alongside the old CA, install it and restart Runner.
   Issue new client certificates, roll the Compose application while the old
   CA still validates existing clients, verify the new client, then remove the
   old CA from `RUNNER_MTLS_CLIENT_CA_FILE` and restart Runner.
3. **Client certificate renewal.** Issue a new client certificate from the
   current client CA, deploy it to the Compose application with its key, verify
   a targeted stop request, then revoke/remove the old leaf certificate by
   rotating its CA if needed.

Do not leave retired CA certificates or private keys in active configuration.
If a private key is exposed, rotate the corresponding server or client
certificate immediately and remove the exposed trust material.
