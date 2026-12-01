# Public review dashboard

Public task views are read-only: anyone can read review history and job details.
The application Worker serves these reads from Core's D1 projection. Signed-in,
allowlisted operators can change review models through the authenticated `/settings`
editor and can cancel eligible jobs. See
[dashboard sign-in and model settings](review-configuration.md#dashboard-sign-in-and-model-settings)
and the [Help Markdown](../apps/dashboard/src/lib/content/help.md).

## Pages and language

| Page             | Behavior                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| `/`              | Queued/in-progress counts, last-24-hour published, failed and cancelled counts and current work |
| `/history`       | Newest-admitted-first history, status/date filters and cursor pagination                        |
| `/jobs/<run-id>` | Shareable detail, recorded revision, decision and lifecycle                                     |
| `/settings`      | Model catalog and revision-checked selection for authorized operators                           |
| `/help`          | Markdown documentation, not a refreshable data page                                             |

A task is one admitted Core run, not a webhook or a PR. Retries have separate
runs/URLs; ignored events do not appear. One multi-model review still has one task.

UI labels are Queued, In progress, Published, Failed, Superseded and Cancelled. A claimed cancellation with pending or unknown cleanup shows Cancelling in history and detail. Cleanup failure is shown separately. Published
means Core recorded publication, not a successful model exit. Decision is separate:
Approve, Request changes or Comment; unknown historical decisions show an em dash.
The decision records the original review, not current GitHub merge eligibility.

A published review may also carry one Architect disposition (Continue iterating,
Merge and track follow-ups, Split the pull request or Rewrite or change approach).
The primary decision remains first and unchanged; the Architect only advises. Lists,
including the compact list, show the disposition without its prose. Detail shows the
disposition and the Architect's exact rationale/next step. A started, failed or
skipped Architect stage records no disposition. The disposition is a fixed label
and remains visible for an anonymous review; its prose is withheld whenever public
identity is not disclosed, including after client-side identity expiry.
Resource cleanup is in technical details, not a primary count or filter.

Counts come from an aggregate query. Published, failed and cancelled last-24-hour counts use the
admission timestamp, not a guessed terminal time. Current work lists claimed runs
first, then queued work oldest first. History lists newest first. A page has 25
items. Filters use receipt dates and the same status predicates as the table;
changing filters discards the scoped cursor. Older pages retain their cursor on
refresh. Cursors contain time/run identity and filter scope, not repository data.
The overview fetches `/api/dashboard` once for both counts and the first page of
current reviews. One SQL statement reads both from the same database snapshot;
SSR and browser refresh use that same response. History pagination continues
through `/api/jobs`, with its existing scoped cursor and privacy projection.

Public identity shows the repository/PR link, recorded source/target branches and
base/head commits. Missing historical branch names say Not recorded. Anonymous
rows expose none of those facts. Identity can be anonymous because it is private,
unverified or expired; the label does not assert which.

Detail distinguishes queue wait, total duration and recorded milestones. Stage
age is not a heartbeat or model execution duration. Missing/inconsistent timing
endpoints do not produce invented durations. A long-unchanged stage does not mark
a task failed. An uncertain publication may already have posted a review.

## Interface and navigation

The single SvelteKit Worker renders overview, history and detail HTML from the
same DB-backed public projection used by the JSON API. Known-private and unknown
repository identities remain anonymous in HTML as well as JSON. Responses use
`Cache-Control: no-store`. TanStack Query prefetch/dehydrate/hydrate transfers
the initial cache without a duplicate task fetch; browser navigation and refresh
continue through Query. Each server request creates its own QueryClient. Only successful public query data is dehydrated for the browser. Carbon Svelte supplies components and spacing;
IBM Plex Mono is served locally for all text. Tables have named columns, readable
cell spacing, text status labels, keyboard focus and horizontal overflow on narrow
screens. Loading, empty, stale, failure and missing-task states remain distinct.

The header contains navigation, last successful refresh and Refresh now; the
footer links the project and build commit. Branding comes from Core's Check name.
Help explains mechanics without adding implementation narration to data pages.

Selecting a row opens details beside the list on desktop. Narrow screens use a
modal full-screen drawer with previous/next controls. Shallow browser history
preserves filters and scroll; Back/Close/Escape closes the drawer, and modified
clicks/Open full page preserve the permanent job link. Header refresh targets the
open detail; mobile drawers provide their own refresh control.

Focus returns to the selected row when the drawer closes. If a refresh removes
that row, focus returns to the list heading instead. Close, Back and Escape share
this restoration path and retain the saved list scroll position.

## Database lifecycle and progress

Product status remains `scheduled | completed | failed | superseded | cancelled`. Separate
facts describe assignment, execution stage, Core processing, decision and cleanup.
Core owns product state; Runner observations do not overwrite it.

| Recorded data                                  | Meaning                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| `created_at`, `claimed_at`, `terminal_at`      | Admission, first assignment and first product terminal time              |
| Progress sequence/stage/receipt/milestones     | Latest accepted snapshot for the exact run/job/attempt                   |
| `result_received_at`, `publication_started_at` | Core processing transitions                                              |
| Failure phase/reason                           | Bounded categories, never raw exception text                             |
| Architect disposition/advice                   | Optional actual advice from a successful Architect stage; null otherwise |
| Cleanup                                        | Pending, destroyed or failed; historical null means unknown              |
| Branch and visibility snapshots                | Admission-time facts, not later inferred history                         |

Stage labels map `checkout` → Fetching code, `sandbox` → Preparing environment,
`agent` → Reviewing, `architect` → Architect reviewing, `evidence` → Saving run
records, `cleanup` → Finishing up. The `agent` milestone may carry the optional
Architect start; detail presents it as a separate timeline entry and retains it
after the run ends. Jobs without a recorded start have no Architect entry. Core
processing takes precedence over an older execution report. The historical
`submissionCompletedAt` field means **Result checks started**: Runner writes it
after archival, before determining a valid result. `cleanupCompletedAt` is also
written on cleanup failure; only `destroyed` proves successful cleanup.

Authenticated `/runner-progress` carries strict bounded identity, attempt,
sequence, stage and cumulative milestone data. Runner sends on stage transitions,
coalesces pending reports, allows one in flight and applies a two-second timeout.
A reporting failure does not block execution/cleanup or terminal callback.
Terminal callbacks include cumulative progress to recover missed reports.

Core conditionally accepts only advancing sequence/stage with matching ownership
and unchanged earlier milestones. Duplicate/stale snapshots are no-ops. Live
progress cannot revive terminal work, publish a result or confirm destruction.
Terminal callbacks may still fill missing lifecycle evidence and confirm cleanup.
Historical absent timestamps/stages are not backfilled from archives.

## Refresh mechanism

TanStack Svelte Query owns browser requests, cancellation and ephemeral caching:

| State                            | Automatic delay                                   |
| -------------------------------- | ------------------------------------------------- |
| Active work or pending cleanup   | 15 seconds                                        |
| Settled detail or no active work | 60 seconds                                        |
| Consecutive failures             | 30, 60, 120, up to 300 seconds                    |
| Hidden/offline                   | Pause, then refresh on focus/visibility/reconnect |

Requests use up to 10% positive jitter, a 15-second timeout and one in-flight
request per query. Success resets backoff; longer valid Retry-After is respected,
including manual/focus refresh. Settled pages still poll because cleanup and
identity can change. Navigation cancels obsolete work; stale responses cannot
replace the current task. Unobserved query cache is removed (`gcTime: 0`).

Failures preserve non-identifying operational data but clear repository identity.
Show freshness/error state, not fabricated zero counts. No response is persisted
in localStorage/IndexedDB or cached by a CDN; APIs use `Cache-Control: no-store`.
No websocket, SSE dashboard transport or generic refresh service is needed.

## Repository metadata and disclosure

Shared metadata is keyed by installation and repository ID. Admission records
source visibility and ensures a missing metadata row exists as unknown; it does
not wait for a dashboard-only GitHub request or overwrite existing fresh metadata.
Authoritative repository reads and the scheduled refresh update verified names.
Renames follow stable repository ID rather than a historical name reused elsewhere.

Disclosure requires both eligible run provenance (public source snapshot or
verified legacy-public eligibility) and unexpired verified-public metadata.
Known-private source snapshots never become public merely because visibility later
changes. Otherwise the server returns an opaque anonymous run without repository/
installation ID, PR number/link, branches, SHAs, title, actor or evidence identifiers.
No grouping pseudonym links anonymous runs to each other.

Core Cron runs once per minute. The current defaults are a global batch of eight,
three concurrent lookups and a two-second lookup timeout. Successful checks target
a two-minute interval; errors defer a row rather than leave it oldest forever.
Per-row revision/claim checks prevent older refreshes overwriting newer invalidation.
403/429 responses stop new dispatch and persist cooldown; 404/private observations
invalidate identity. A signed private/access-removal webhook also invalidates;
a public webhook can request refresh but cannot renew disclosure by itself.

Identity expires five minutes after verification start. Failed refreshes never
extend that limit. A visibility change can remain visible until observation or
expiry; already disclosed information cannot be retracted. Browser expiry uses
server-relative lifetime and elapsed time, including offline/hidden-tab resume,
so browser clock skew cannot extend it. Public job reads use D1. The header separately fetches `/api/session`; a signed-in session is verified with GitHub.

Each refresh reports `dueAtStart`, `oldestDueAgeMs`, `durationMs` and
`budgetExhausted` alongside dispatched/failed/skipped counts, without repository
identifiers. Backlog is measured before dispatch, including during cooldown;
unknown inventory is reported as null, not zero. Never-due rows use their creation
update timestamp as the start of waiting.

At most eight lookups run in batches of three. The two-second lookup timeout
includes installation-token acquisition and the metadata response. Three timeout
waves take six seconds; the controlled-clock regression adds 500 ms of database
work and observes 6,500 ms total. A ten-second dispatch budget includes database
and token time, and is checked before each batch and after each claim. Once
exhausted, no new GitHub lookup starts. Already-started work finishes under its
existing timeout; D1 calls are not forcibly cancelled, so this is a dispatch bound,
not a hard whole-invocation timeout. A claimed but undispatched row becomes
claimable again after its existing 30-second lease.

This does not make GitHub quota or repository inventory unlimited. Operators use
the backlog/age trend to detect a cadence deficit before five-minute identity
expiry. Keep private inventory and measurements outside public documentation.

## History and Check links

Legacy public-identity enrichment is a separate, verified operator migration,
not an on-read lookup. It must preserve known-private snapshots, record legacy
eligibility separately and leave unresolved repositories anonymous. It must not
invent historical stages, timestamps or outcomes. The original deployment
performed this one-time enrichment; the repository has no supported enrichment CLI.

When `DASHBOARD_ORIGIN` is configured, each product-created Check uses its own
`/jobs/<run-id>` in `details_url`, including recovered Checks and retry runs.
Other Apps' or Actions' status links are not changed. The Check name comes from
`GITHUB_CHECK_NAME`, defaulting to `Compte-rendu review`.

## Interfaces and verification

Public reads are `/api/dashboard-config`, `/api/dashboard`, `/api/jobs` and
`/api/jobs/:runId`. A scoped cursor mismatch is 400, a missing run is 404 and a
failed DB read is 503. They neither fetch external state nor expose raw evidence.
The browser editor at `/settings` uses the authenticated `/api/model-settings` endpoint. Command-line operators use the separate bearer-protected `/api/review-configuration` endpoint.

Tests exercise public Worker HTTP with fresh instances sharing D1, authenticated
progress/terminal callbacks, the store query seam and TypeScript Playwright
against the built frontend. They cover privacy/expiry, pagination, ownership,
terminal races, polling, drawers and failure presentation. See
[installation](installation.md#public-dashboard) for assets, Cron and deployment
requirements. Runtime sources are `apps/core/src/dashboard.ts`,
`dashboard-metadata-store.ts`, `apps/dashboard/src/lib/` and the shared contracts.

### Model usage

Detail pages and drawers show the persisted per-job model/token summary after
Timing. Model names omit the provider prefix for display only; persisted and API
identifiers remain unchanged. Token and request counts are collapsed by default
and expand on click or keyboard activation. Counts
come from the grant service through Runner's terminal callback, not from live
Runner/provider reads. Route and reported model are distinct. Missing fields say
Not reported; known subtotals identify how many requests reported them. Input/cache
and output/reasoning are overlapping totals, not additive costs. Cache read shows
its share of input total only when both counts cover all requests and input total
is positive and no smaller than cache reads. Anonymous reviews
retain these aggregate statistics without gaining repository/branch identity.
