# Managed inference relay

The application Worker authorizes a Runner grant against the claimed job, attempt and frozen review selection. The inference Worker accepts that grant at the endpoint selected by the frozen route profile, forwards streaming requests to the configured Cloudflare AI Gateway BYOK provider, and records usage in the installation’s relay D1 database. Provision both Workers and the catalog using the [installation guide](installation.md#configure-the-managed-inference-relay).

### Remote relay transport

Set the following variables on an sbx or microsandbox Runner:

```dotenv
RUNNER_LLM_RELAY=1
RUNNER_CALLBACK_URL=https://<INGRESS_HOST>/runner-callback
RUNNER_CALLBACK_TOKEN=<static-runner-callback-token>
REVIEW_MODEL_CONFIG={"id":"opencode-go/deepseek-review","baseUrl":"https://<INFERENCE_FQDN>/v1","definition":{"name":"DeepSeek review"}}
```

Managed inference is the Runner's only model credential path. `RUNNER_LLM_RELAY=1`
and an unset value are equivalent; direct-provider configuration such as
`MODEL_SECRET_COMMAND` or a model config without this relay `baseUrl` is
rejected at startup. An existing `RUNNER_LLM_RELAY_GENERATION` setting is
ignored; no issuer generation is required.

Use the HTTPS callback origin and its Runner bearer for grant control. The inference hostname must be a separate HTTPS FQDN on port 443 with base path `/v1`. The Sandbox receives a job-scoped credential through the runtime’s secret injection mechanism. Supplier credentials and the Gateway Run token stay in Cloudflare.

The Runner calls `/runner-llm/issue-v2` with the run ID, job ID, attempt and routes. It returns only the grant token, expiry and one client descriptor per frozen route: `{ routeId, upstreamModel, profile, effort?, limit?, metadata?, omitStore? }` where `profile` is `chat` or `responses`. `metadata` carries only the OpenCode-supported model description, such as name, family, release date, capabilities and cost. The relay keeps the Gateway provider slug, credential alias and destination URL private. This is the sole grant path; `/runner-llm/issue` is removed. Grants expire after four review budgets (currently six hours); Sandbox resource lifetime stays pinned separately at two hours. The Runner revokes by job ID on completion or cancellation with a bounded retry. An unconfirmed revocation fails only that review and never blocks later admissions; the fixed expiry bounds a lost response or crash. See [maintenance drain](operations.md#drain-before-maintenance).

### Change a review model without restarting

Read the authenticated catalog after a successful refresh, then update the [review configuration](review-configuration.md) using its current revision. Each queued job keeps its admission snapshot. The relay freezes route mappings when issuing the job’s grant.

## Per-job model and token usage

Runner retrieves usage from `/runner-llm/usage` after revocation and includes it in the callback. Core persists the summary for dashboard reads. Relay D1 groups requests by route and observed model, including incomplete requests. The summary includes up to 32 groups and indicates truncation.

Reported counters include input, uncached input, cache reads and writes, output and reasoning. Reasoning is included in output. Each counter records how many requests reported it. Missing usage is displayed as unknown and does not invalidate the review.

## OpenCode recovery and terminal state

OpenCode 2 can recover a `provider.invalid-output` stream error while its CLI
still exits with code 1. Runner accepts that observed case only when the exact
session export proves successful completion and its final assistant submission
passes the shared decision/Markdown contract. Each recoverable error must have
the observed HTTP 200 shape and belong to the same session. If the final
submission needs a correction, recovery eligibility is checked for each
invocation: an earlier
known error cannot excuse a generic failure in the correction round. Unknown
errors, other nonzero exits, timeout, truncation, identity mismatch and incomplete
required evidence fail without publication. See [final output](review-decisions-design.md#final-output-and-publication).

Other structured OpenCode provider errors are recorded as model-request
failures (`upstream`, phase `agent`), with an HTTP status when the event reports
400–599. Core persists that status and the dashboard displays it separately from
invalid review output (`invalid_output`, phase `output_validation`). Raw provider
messages are not included in the public failure record. Existing historical
classifications are unchanged. The persisted status is optional on older
callbacks.

The original CLI exit code and error events remain in the evidence. A sanitized
`Runner accepted recovered OpenCode session` log records the job/session identity
when reconciliation succeeds. CLI exit or client disconnection alone never proves
that a server-managed session has stopped; the exported terminal state is required.
Grant revocation and confirmed Sandbox destruction still run before final success.

### Reasoning effort configuration and forwarding

Chat and Responses routes may declare a narrow, protocol-validated effort menu
in the relay catalog. Controls mirror the upstream wire shape and must match the
route's effective protocol. The menu is a sparse source-level `efforts` map keyed
by the actual route ID; it is orthogonal to the optional `models` allowlist.
Existing `models` profile/limit allowlists keep their current behavior. For the
initial Chat target models, on an otherwise unrestricted discovery source:

```json
{
  "discovery": "gateway",
  "prefix": "review-provider/",
  "providerSlug": "custom-review",
  "credentialAlias": "default",
  "efforts": {
    "review-provider/deepseek-v4.1-flash": [
      { "name": "high", "controls": { "reasoning_effort": "high" } }
    ],
    "review-provider/mimo-v2.6-flash": [
      { "name": "off", "controls": { "thinking": { "type": "disabled" } } }
    ]
  }
}
```

A Responses route uses the protocol-native `reasoning.effort` control. When the
source has an explicit `models` allowlist, declare the route there as well as in
`efforts`:

```json
{
  "discovery": "gateway",
  "prefix": "openai-platform/",
  "providerSlug": "native:openai",
  "credentialAlias": "review",
  "models": {
    "openai-platform/gpt-6.1-terra": { "profile": "responses" }
  },
  "efforts": {
    "openai-platform/gpt-6.1-terra": [
      { "name": "low", "controls": { "reasoning": { "effort": "low" } } },
      { "name": "high", "controls": { "reasoning": { "effort": "high" } } }
    ]
  }
}
```

Routes without an entry (including newly discovered ones) keep an empty menu,
and an empty array declares no protocol. Chat controls (`reasoning_effort` or
`thinking`) are accepted only when the route resolves to Chat; Responses
controls (`reasoning.effort`) are accepted only when it resolves to Responses.
A mismatch, mixed protocols under one route, or extra control fields rejects
that source refresh. With an existing `models` allowlist, only allowlisted
routes remain visible; `efforts` never re-enables a filtered route.

The menu is mutable only through a successful source publication. Changing,
removing or adding a same-name effort updates new grants; a failed refresh
keeps the previous menu and model snapshot, and already-admitted jobs keep their
frozen controls. Effort changes never alter alias/discovery visibility.

Chat accepts `reasoning_effort` (`minimal`, `low`, `medium`, `high`, `max`) or
`thinking.type: "disabled"`. Responses accepts the API's `reasoning.effort`
values (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). That enum
describes wire-valid values, not a claim that every model supports every value;
the selectable menu remains the operator-declared per-route subset. Exactly one
protocol-native control is allowed per effort. The browser submits route IDs and
effort names only. Core resolves the trusted controls and freezes
`{routeId, name, controls}` at admission. The grant sends that frozen
list to the relay. The relay validates snapshot controls against the granted
route's protocol only, never against the mutable current menu, so a later
settings edit does not invalidate an admitted job.

The v2 grant descriptor carries `upstreamModel` and the frozen `effort`
controls. Runner points each model's `settings.baseURL` at
`${serviceBaseUrl}/routes/${routeId}`, sets `modelID` to `upstreamModel`, and
projects `store: false` plus the frozen controls into the model's sibling
`body`. Chat controls become top-level `reasoning_effort` or `thinking`.
Responses controls keep the full `reasoning` object, so fields other than
`effort` survive. OpenCode 2.5.1 applies `model.body` verbatim, including to
auxiliary title requests. When the descriptor specifies `omitStore: true`,
Runner omits `store` on Chat requests and keeps the effort controls.

The relay no longer parses or rewrites request JSON. With no selected effort,
client controls pass through unchanged for both protocols; with a selected
effort, Runner supplies the frozen controls before OpenCode sends the request.
The relay still records an effort control reported by the upstream SSE, but an
attempt's `sent` field is unobserved (`null`) for new requests; historical rows
are not rewritten.

There is no automatic effort fallback or shared fallback state. A DeepSeek Chat
or Responses rejection is an ordinary upstream failure: the relay does not
retry, does not rewrite the body and does not write route-level state. Historical
per-request fallback values and attempts remain readable.

`effortDetails({jobId, cursor, route?})` returns at most 20 authorized
per-request attempt observations with keyset pagination; `route` narrows the
page to one reviewer route. It also projects the grant's frozen route IDs, so
the operator route selector does not depend on usage publication, effort
selection or the first page's contents. Each request carries its ledger
`status`, and each attempt carries the upstream-reported control when it
supplied a recognised one; an unrecognised report is not retained. Responses
records one attempt with the same single finalization write that stores its
usage; the relay does not add a D1 round trip or retain the raw response.
Attempt controls decode both Chat and Responses shapes, while historical rows
without attempt detail remain readable and are never backfilled. The terminal
`ModelUsageSummary` carries a small per-route outcome summary aggregated across
the whole job; it never embeds per-request attempts.

For performance acceptance, compare the same streaming upstream, route count and
concurrency with and without a selected effort. Measure D1 round trips, rows
read and rows written per request, first byte p50/p95 and
upstream-terminator-to-client-terminator p95. Normal admission and completion
must not add D1 round trips; the client request body is streamed through, so
first-byte latency must not wait for the request tail.

### Reading AI Gateway analytics

For a catalog using Gateway discovery, the application’s minute cron sends a
`GET /models` through the Gateway. These requests can appear with an empty model
and zero tokens. Filter Analytics by the reviewer’s upstream model ID to see its
inference traffic. A streaming response that includes usage can populate the
input and output token counts. The review dashboard shows usage attributed to
the individual job.

The relay sends `cf-aig-skip-cache: true`, so a Gateway response-cache miss is
expected. Provider input-cache reads are accounted for separately in the
reported token usage. A zero Gateway cost can coexist with subscription
allowance consumption. Consult the provider’s billing data for that amount.

### Runner grant version

`RUNNER_LLM_GRANT_VERSION` must be unset or `2`; the Runner always requests
`/runner-llm/issue-v2` and configures each selected model from the returned
route descriptor. An explicit value of `1` or anything other than `2` fails
startup so a half-upgraded unit cannot issue legacy grants. The descriptor
selects a bundled adapter, carries the frozen `upstreamModel` and effort
controls, and can specify context and output limits plus the OpenCode-supported
model description. All models use the existing sandbox inference hostname and job
credential. The relay issues at most one grant per job. After a timeout or a
recognized transient transport failure, Runner may retry the request twice
with the same job ID, attempt and frozen routes. If the first request succeeded
but its response was lost, the relay rejects the duplicate with HTTP 409.
Runner then fails the job and revokes by job ID. An unavailable v2 endpoint or a
descriptor set that differs from the frozen selection fails the job and triggers
grant cleanup. A failed issuance records a fixed `grant` Runner diagnostic. An
invalid body on a successful response, including a descriptor-set mismatch, is
`invalid-response`; HTTP, timeout and transport failures keep their own reasons.
The diagnostic never includes the response body, descriptors or grant token.

### Inference protocols

Chat routes use `POST /v1/routes/<routeId>/chat/completions`. Responses routes
use `POST /v1/routes/<routeId>/responses`. The route ID is the exact granted
route (it may contain `/`), and its frozen profile must match the endpoint. The
old protocol-only paths return 404. A route ID with a standalone `.` or `..`
path segment is rejected when the grant is created, before URL normalisation can
rewrite it; ordinary IDs are otherwise unchanged.

After authentication, route selection and admission, the relay streams
`request.body` to the upstream without reading, parsing, validating or
rewriting it. Runner and OpenCode own the request shape; the upstream provider
owns body capability validation. The relay keeps its trusted Gateway and
session headers. This removes the former whole-body buffer, request-size and
content-shape checks. A client can therefore stream the request prefix while
the tail is still uploading.

Chat keeps its existing raw SSE frame bound: a single frame, including its
event/data lines and separators, is limited to 4 MiB before parsing; a larger
frame fails the turn. After the finish marker, at most 32 frames and 64 KiB of
terminal tail are held until `[DONE]`; either excess fails the turn. The complete
stream has no cumulative byte cap.

Responses keeps foreground streaming and records usage only from a durable
`response.completed` with a completed response. Incomplete or failed turns keep
partial usage. Responses terminal events are capped at 4 MiB; larger events fail
the turn. Both protocols keep their existing terminal observation and D1 token
accounting.

The former Messages (`POST /v1/messages`) and Gemini
(`POST /v1beta/models/<handle>:streamGenerateContent`) wire protocols are
retired. Those endpoints return 404, and the corresponding native
`messages`/`gemini` profiles and `native:anthropic`/`native:google-ai-studio`
destinations are removed. This is a deliberate breaking change. Models from
those providers remain usable through an OpenAI-compatible Chat or Responses
provider.

### Google AI Studio

Use Google's [OpenAI-compatible Chat endpoint](https://ai.google.dev/gemini-api/docs/openai)
with a [Cloudflare AI Gateway custom provider](https://developers.cloudflare.com/ai-gateway/configuration/custom-providers/).

1. Create a custom provider with slug `google-ai-studio` and base URL
   `https://generativelanguage.googleapis.com/v1beta/openai`. The gateway
   appends `/chat/completions` to this fixed prefix.
2. In the authenticated gateway, store the Google AI Studio API key as a
   [BYOK provider key](https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/)
   for that custom provider with alias `google-ai-studio`. Keep the key out
   of the catalog, Runner and sandbox.
3. Add this entry to `catalogSources` in the [relay configuration](installation.md#configure-the-managed-inference-relay).
   The relay reads the model list through Gateway using the same BYOK alias.

```json
{
  "providerSlug": "custom-google-ai-studio",
  "credentialAlias": "google-ai-studio",
  "profile": "chat",
  "discovery": "gateway",
  "stripModelPrefix": "models/",
  "prefix": "google-ai-studio/"
}
```

Google lists resource names such as `models/gemini-pro-latest`. The relay removes
the configured leading prefix before constructing the route and sending the
model ID to Chat. Refresh adds new IDs automatically. Google's list includes
specialized models and does not advertise tool support. Choose a tool-capable
Chat model in [review settings](review-configuration.md) after refresh.
Verify a review with a read-only tool call, a streamed decision and usage in the dashboard.

The gateway path `custom-google-ai-studio` selects this behavior for Chat,
including when the catalog uses the bare slug `google-ai-studio`. Google rejects
`store: false`, so the relay marks the grant descriptor with `omitStore: true`.
Other destinations keep their usual request bodies even for the same model ID.

### Managed relay model catalog

Set the inference Worker's `RELAY_CATALOG_SOURCES` variable to a JSON array.
Every source names a Gateway destination in `providerSlug` and its BYOK credential alias.
Use `native:openai` for Cloudflare’s built-in OpenAI provider. Bare names continue
to select custom providers, so `openai` and `custom-openai` both select
`/custom-openai`. Use a new route ID when changing an existing route’s destination.
For Gemini, follow the [Google AI Studio setup](#google-ai-studio). The native
Gemini and Anthropic Messages protocols remain retired.

Gateway discovery reads the generic catalog envelope and pagination used by the
destination. Declare verified routes in `models` when the list supplies IDs
without tool capability metadata, or use explicit aliases.

Choose discovery according to how that provider exposes its model list.

- For a public list, set `url` to its credential-free HTTPS endpoint and
  `prefix` to the prefix for discovered review routes. Public lists use the
  generic catalog envelope (`data` with model IDs or capability metadata), even
  when inference uses a native Gateway destination.
- For a protected list, set `"discovery": "gateway"` and `prefix`. The relay
  calls the provider's `/models` endpoint through Gateway using its BYOK alias.
  Optional `stripModelPrefix` removes one matching literal prefix from each
  upstream ID. Other IDs pass through unchanged.
  Confirm this endpoint lists the selected models before cutover.
- For fixed routes, provide a nonempty `aliases` map from review route ID to
  upstream model ID. A source with only aliases makes no discovery request.
  A discovery source can also declare aliases for the same upstream.

Profile resolution uses this order. An explicit `profile` under `models` wins
over source and advertised profiles for that entry or alias. Without an override, Chat is the legacy default
only for a source with no `profile`/`profiles`: reviewable entries and aliases
resolve to Chat, and advertised protocol metadata does not filter them. With
source profiles configured, a rich entry considers only advertised profiles
that are also configured: omit it when none match; otherwise prefer an eligible
`recommended_api`, then the source default when eligible, then the first
eligible configured profile. An ID-only entry uses Chat only when the source
default is Chat; otherwise omit it unless `models` supplies an override.
`models` is an explicit allowlist keyed by review route ID. Use it for ID-only
endpoints that list unrelated models: only named routes become visible, and each
entry declares its trusted profile and optional `limit`:

```json
{
  "discovery": "gateway",
  "prefix": "openai-platform/",
  "providerSlug": "native:openai",
  "credentialAlias": "review",
  "models": {
    "openai-platform/gpt-6.2-sol": {
      "profile": "responses"
    }
  }
}
```

#### Model visibility

The provider model listing (`GET /models`) and the selectable review catalog
serve different purposes. The upstream list alone does not prove tool-calling
support or Responses protocol compatibility. When a source configures an
explicit `models` map, only listed entries that are also discovered become
selectable; discovered IDs outside the map stay invisible. To add a model such
as Terra, add it to `models` with its profile (and, when wanted, its `efforts`
menu), redeploy the inference Worker, then wait for or trigger a catalog refresh.
Adding it to `efforts` alone does not make it visible.

An explicit `capabilities.tools.supported: false` always omits that model, even
for a legacy unqualified source. Malformed rich capability metadata fails the
source refresh and keeps the previous snapshot. A route that declares effort
controls must actually resolve to the matching protocol; for example,
`models: { "<ROUTE_ID>": { "profile": "chat" } }` forces Chat when the source
would otherwise choose Responses. For a negotiating source, rich entries that
advertise only retired Messages or Gemini operations are omitted instead of
defaulting to Chat; a legacy Chat source does not use advertised protocols to
filter.

The route mapping and profile are immutable once published. The rest of the
model description, including context and output limits, is ordinary refreshable
metadata whether it came from an operator override or the provider. A normal
refresh updates it, and the next grant uses the new value; an already-issued
grant keeps its frozen route mapping. Changing only a limit needs no new route
ID or manual override.

Runner treats a route ID in `provider/model` form as the OpenCode logical model
identity: the first path segment is the provider ID and the remainder is the
short model ID. That local identity keeps same-named models from different
prefixes separately selectable. Each model's `modelID` is the frozen
`upstreamModel`, its `settings.baseURL` is the per-route relay path, and requests
continue through the job relay. Provider configuration uses that same first
segment as `canonical`; it does not inherit a native provider endpoint or
credential. Unqualified route IDs keep the historical `compte-rendu/<route>`
identity.

Discovery retains each provider's complete model entry. The v2 grant maps only
the OpenCode-supported model information at the client boundary: display name,
family, release date, tool/media capabilities, reasoning variants and per-token
cost, including cache read and write pricing. Provider transport fields such as
`api.base_url`, its SDK package and credential routing are not copied; Runner
still uses the trusted profile adapter, relay endpoint and route ID.

For example, this configuration discovers models on one authenticated upstream
and preserves a historical route served by another upstream.

```json
[
  {
    "discovery": "gateway",
    "prefix": "opencode-go/",
    "providerSlug": "custom-opencode-go",
    "credentialAlias": "default"
  },
  {
    "aliases": { "deepseek-review": "deepseek-v4.1-flash" },
    "providerSlug": "custom-legacy",
    "credentialAlias": "default"
  }
]
```

The application Worker's minute cron refreshes the private relay catalog.
Read `GET /api/review-configuration/catalog` on the application origin with
the review configuration operator bearer to see route IDs and refresh status.
The catalog returns the latest complete list per discovery source. A valid
empty list withdraws that source's candidates; a failed refresh preserves its
last complete list. Existing reviews can still resolve their frozen route IDs.
Add `?models=1` to the same authorized request to include the complete retained
upstream record for each visible route. That detail is opt-in so the ordinary
settings list does not carry every provider object. Apply the relay D1 migrations
before deploying the inference Worker. Verify a successful scheduled refresh and
the expected model IDs on this endpoint before enabling model settings. See
[model selection](review-configuration.md#selectable-model-catalog).
