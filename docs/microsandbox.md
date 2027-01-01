# Running reviews with microsandbox

This optional Runner backend runs a local KVM microVM for each job. It requires
Linux with accessible KVM, the managed HTTPS inference relay, and a locally
loaded review image. The tested CLI is microsandbox 0.7.16 on x86-64; the
private inference LAN policy below was also verified with 0.8.7. Download
the release for the Runner architecture, verify its published checksum and
install its bundled runtime libraries. [Upstream release](https://github.com/superradcompany/microsandbox/releases/tag/v0.7.16)

## Prepare the Runner account

Set a persistent absolute `MSB_HOME` for each instance. Run these commands as
the service account, with the same environment and access to `/dev/kvm` as
the systemd unit. Make the bundled library available to the dynamic loader
(or set `LD_LIBRARY_PATH` in the service environment).

Build the review image on a Docker build host and transfer the saved archive
to the Runner. Use a versioned tag for the image you intend to deploy.

```sh
docker build -f apps/runner/microsandbox-template/Dockerfile -t compte-rendu-review:local .
docker save -o review.tar compte-rendu-review:local
```

```sh
export MSB_BACKEND=local
export MSB_HOME=/absolute/path/to/instance/microsandbox
msb doctor
msb load -i review.tar
msb image inspect compte-rendu-review:local
```

Set `MSB_HOME`, `RUNNER_SANDBOX_RUNTIME=microsandbox` and
`MICROSANDBOX_IMAGE=compte-rendu-review:local` in the Runner environment.
Set `RUNNER_SANDBOX_CLI` if `msb` is outside the service's PATH.
Keep the instance's existing HTTPS relay and callback settings. Runner checks
host readiness and local image availability before taking work. VM creation
uses the cached image and requires no Docker registry account.

If a trusted transparent proxy returns Fake IP addresses, set
`MICROSANDBOX_ALLOW_FAKE_IP=1` to use the single-tenant deployment profile
and disable DNS rebinding protection. Use this only with trusted DNS and
operator-controlled GitHub and relay destinations. The guest still uses
restricted security, deny-by-default egress and the two host/443 rules. With
the option unset, Runner uses multi-tenant and keeps rebinding protection.
Both profiles cap each VM at 1,024 TCP connections and 1,024 UDP relay sessions.

## Private inference CA

When the inference relay certificate chains to a private CA, set
`MICROSANDBOX_INFERENCE_CA_FILE` to the absolute path of a readable CA
certificate file on the Runner host. Runner validates that path before claiming
work and passes it to `msb create` as
`--tls-upstream-ca-cert-for <inference-hostname>=<path>` alongside
`--tls-intercept`. Only the validated inference hostname receives this trust.
The file is not mounted into the guest or added to global guest trust, and DNS
and network policy are unchanged. Leave the variable unset to keep the previous
behavior.

Trusting the CA changes certificate verification only. It does not allow
connections to private addresses, add hosts or ports, disable TLS hostname
verification, or relax DNS rebinding protection. Under the default
multi-tenant profile, a hostname that resolves to a private or rebinding
address stays blocked even when its CA is trusted. Do not set
`MICROSANDBOX_ALLOW_FAKE_IP=1` to bypass that block unless the deployment meets
the trusted transparent-proxy conditions above.

## Private inference LAN

For a standalone Gitea pilot whose inference relay resolves to a dedicated
RFC1918 address, set `MICROSANDBOX_INFERENCE_PRIVATE_IPV4` to that explicit
canonical IPv4 address. Runner accepts only canonical dotted-quad addresses in
`10.0.0.0/8`, `172.16.0.0/12` or `192.168.0.0/16`; other values fail
configuration before claiming work. This opt-in policy uses the
`single-tenant` deployment profile with `restricted` security, retains the
connection limits, `--tls-intercept` and the scoped
`--tls-upstream-ca-cert-for` CA setting, and keeps DNS rebinding protection
enabled. No broad `allow@dns` rule is added. VM creation uses these ordered
network arguments:

```sh
--net-default deny
--net-rule allow@inference.example:tcp:443
--net-rule deny@10.20.30.40:tcp:1-65535
--net-rule allow@10.20.30.40:tcp
```

The last portless allow exists only for DNS response filtering, not general
egress. The option conflicts with `MICROSANDBOX_ALLOW_FAKE_IP=1` and is
rejected for GitHub jobs that carry a proxied SCM secret; only the Gitea job
path uses it. Gitea read credentials stay in the Runner process and are not
passed to the `msb` create environment. With the variable unset, existing
multi-tenant and Fake IP create arguments are unchanged.

The hostname rule authorizes a name and does not pin public DNS: the answer can
change, and a guest rule does not reserve the address or control host routing.
Destination pinning for sandbox-originated inference traffic requires trusted
operator-controlled DNS that resolves the inference hostname to the selected
address and a host firewall that restricts that inference traffic to the same
destination. Do not apply that narrow rule to all Runner host egress: the host
Runner still needs separate outbound paths for Gitea Git and API access, the
application callback, and DNS.

## Isolation and operation

Runner requests 4 CPUs, 8 GiB memory and a two-hour VM lifetime per review.
Size aggregate concurrency across instances for the host's physical memory.
Runner presents the read-only checkout and private configuration mounts to guest UID/GID 1000 and executes as UID 1000. This preserves the host service account’s ownership and directory permissions.
The host injects the job grant and GitHub read token into authorization headers
for their respective destinations. The host CLI receives the values in its process environment, so its OS account must be trusted. The VM receives placeholders. Its DNS and TCP 443 allow rules are scoped to the relay and api.github.com. GitHub token rotation updates the live
VM through the local CLI. Runner copies evidence out before teardown.

Drain the instance and wait for confirmed cleanup before switching its backend.
Start with one review and confirm its verdict, archived evidence and destroyed
cleanup. To roll back, drain microsandbox work first, then restore the previous
Runner runtime settings and restart the unit.

Runner names each VM `compte-rendu-<epoch>-<jobId>` and sweeps exact names older
than the attempt budget plus a finalization margin. It decodes `msb ls --format
json` as an array of records, corroborates age with `created_at`, and re-checks
absence in the same catalog. For manual inspection, use the same account, local
backend and original `MSB_HOME`. Check the exact manifest name with `msb inspect
--format json <sandboxName>`. If an operator has confirmed the job is stopped,
`msb rm -f <sandboxName>` removes that VM. The authenticated
[cleanup recovery operation](operations.md) requires an explicit absence result
from the original catalog. A same-name lookup in another catalog returning "not
found" is not absence proof, even if the replacement catalog is empty. A native
`--max-duration` expiry stops the VM but may leave it listed; the age sweep or an
explicit `msb rm` still removes it.

To run the native adapter test on a prepared KVM host, set
`CR_MICROSANDBOX_NATIVE_IMAGE` to the locally loaded tag and run
`corepack pnpm exec vp test tests/microsandbox-runtime.test.ts` under the
same Runner account and environment.
