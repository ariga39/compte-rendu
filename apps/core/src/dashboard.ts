import { DateTime, Option, Schema } from 'effect';
import {
  ModelUsageSummary,
  PublicTaskFailure,
  PublicMilestone,
  REVIEW_PROGRESS_STAGES,
  ReviewConfiguration,
  RunnerProgressMilestone,
  type PublicTaskState,
} from '@compte-rendu/contracts';
import type { CoreScmAdapter } from '@compte-rendu/scm';
import type {
  PublicRunCursor,
  PublicRunFilter,
  PublicRunRow,
  PublicRunView,
} from './dashboard-metadata-store';
import type { ReviewPublicationStateStore } from './review-state-store';

type PublicLink = CoreScmAdapter['publicPullRequestUrl'];

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

const nowIso = () => new Date().toISOString();
const isoFromMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));
export const IsoTimestamp = Schema.String.check(
  Schema.makeFilter((value) => Option.isSome(DateTime.make(value)), { expected: 'ISO timestamp' }),
);

const StoredMilestoneSchema = Schema.Struct({
  ...RunnerProgressMilestone.fields,
  startedAt: IsoTimestamp,
  architectStartedAt: Schema.optionalKey(IsoTimestamp),
});
const StoredMilestonesSchema = Schema.fromJsonString(Schema.Array(StoredMilestoneSchema));

const publicMilestones = (
  stored: readonly (typeof StoredMilestoneSchema.Type)[],
): readonly PublicMilestone[] =>
  stored.flatMap((milestone) => {
    const base: PublicMilestone =
      milestone.runtime === undefined
        ? { stage: milestone.stage, startedAt: milestone.startedAt }
        : { stage: milestone.stage, runtime: milestone.runtime, startedAt: milestone.startedAt };
    if (milestone.stage !== 'agent' || milestone.architectStartedAt === undefined) return [base];
    // The Architect start is recorded on the agent milestone; the timeline
    // presents it as its own entry without exposing the storage detail.
    return [base, { stage: 'architect', startedAt: milestone.architectStartedAt }];
  });

const durationMs = (from: string | null, to: string | null): number | null => {
  if (from === null || to === null) return null;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null;
  return end - start;
};

const publicObservationTime = (value: string | null): string | null => {
  const decoded = Schema.decodeUnknownOption(IsoTimestamp)(value);
  return Option.isSome(decoded) ? DateTime.formatIso(DateTime.makeUnsafe(decoded.value)) : null;
};

export const projectPublicTask = (
  row: PublicRunRow,
  now: string,
  link: PublicLink,
): PublicTaskState => {
  const eligible =
    row.repositoryVisibility === 'public' &&
    row.repositoryFullName !== null &&
    row.identityExpiresAt !== null &&
    row.identityExpiresAt > now &&
    (row.repositoryVisibilitySnapshot === 'public' ||
      (row.repositoryVisibilitySnapshot === null && row.legacyPublicVerifiedAt !== null));
  const identity: PublicTaskState['identity'] =
    eligible && link
      ? {
          kind: 'public',
          repositoryFullName: row.repositoryFullName as string,
          pullRequestNumber: row.pullRequestNumber,
          pullRequestUrl: link(row.repositoryFullName!, row.pullRequestNumber),
          expiresAt: row.identityExpiresAt as string,
          baseRef: row.baseRef,
          headRef: row.headRef,
          baseSha: row.baseSha,
          headSha: row.headSha,
        }
      : { kind: 'anonymous' };
  return {
    runId: row.runId,
    status: row.status,
    dispatch: row.status === 'scheduled' ? (row.runnerJobId !== null ? 'claimed' : 'queued') : null,
    stage: row.progressStage,
    processing:
      row.status !== 'scheduled'
        ? null
        : row.publicationStartedAt !== null
          ? 'publishing'
          : row.resultReceivedAt !== null
            ? 'received'
            : null,
    identity,
    decision: row.decision,
    architectDisposition: row.architectDisposition,
    receivedAt: row.createdAt,
    claimedAt: row.claimedAt,
    terminalAt: row.terminalAt,
    executionStartedAt: publicObservationTime(row.executionStartedAt),
    submissionCompletedAt: publicObservationTime(row.submissionCompletedAt),
    cleanupCompletedAt: publicObservationTime(row.cleanupCompletedAt),

    resultReceivedAt: row.resultReceivedAt,
    publicationStartedAt: row.publicationStartedAt,
    lastProgressAt: row.lastProgressAt,
    queueWaitMs: durationMs(row.createdAt, row.claimedAt),
    totalDurationMs: durationMs(row.createdAt, row.terminalAt),
    cleanup: row.runnerCleanupStatus ?? 'unknown',
    queueBlockReason: row.queueBlockReason,
    failure: Option.getOrNull(
      Schema.decodeUnknownOption(PublicTaskFailure)({
        phase: row.failurePhase,
        reason: row.failureReason,
        ...(row.failureHttpStatus === null ? {} : { httpStatus: row.failureHttpStatus }),
      }),
    ),
  };
};

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

const effortSelection = (raw: string | null | undefined) => {
  if (raw == null) return [];
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewConfiguration), {
    onExcessProperty: 'error',
  })(raw);
  if (Option.isNone(decoded)) return [];
  return (decoded.value.efforts ?? []).map((effort) => ({
    route: effort.routeId,
    name: effort.name ?? null,
    ...(effort.generation === undefined ? {} : { generation: effort.generation }),
  }));
};

const notFound = () =>
  new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
const badRequest = () =>
  new Response(null, { status: 400, headers: { 'cache-control': 'no-store' } });

const StatusValue = Schema.Literals([
  'all',
  'active',
  'queued',
  'in_progress',
  'published',
  'failed',
  'superseded',
  'cancelled',
]);
const CleanupValue = Schema.Literals(['all', 'pending', 'destroyed', 'failed', 'unknown']);
const ViewValue = Schema.Literals(['history', 'current', 'cleanup']);

const CursorSchema = Schema.Struct({
  p: Schema.Int,
  c: Schema.NonEmptyString,
  r: Schema.NonEmptyString,
  v: ViewValue,
  s: StatusValue,
  f: CleanupValue,
  from: Schema.optional(IsoTimestamp),
  to: Schema.optional(IsoTimestamp),
});
type Cursor = typeof CursorSchema.Type;

const JobsQuerySchema = Schema.Struct({
  status: Schema.optional(StatusValue),
  cleanup: Schema.optional(CleanupValue),
  view: Schema.optional(ViewValue),
  from: Schema.optional(IsoTimestamp),
  to: Schema.optional(IsoTimestamp),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

const base64UrlEncode = (value: string) =>
  globalThis.btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const base64UrlDecode = (value: string) => {
  try {
    return globalThis.atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  } catch {
    return undefined;
  }
};

const encodeCursor = (view: PublicRunView, filter: PublicRunFilter, row: PublicRunRow): string => {
  const priority = view === 'current' ? (row.runnerJobId !== null ? 0 : 1) : 0;
  return base64UrlEncode(
    JSON.stringify({
      p: priority,
      c: row.createdAt,
      r: row.runId,
      v: view,
      s: filter.status,
      f: filter.cleanup,
      ...(filter.from === undefined ? {} : { from: filter.from }),
      ...(filter.to === undefined ? {} : { to: filter.to }),
    }),
  );
};

const decodeCursor = (value: string): Cursor | undefined => {
  const decoded = base64UrlDecode(value);
  if (decoded === undefined) return undefined;
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(CursorSchema))(decoded);
  return Option.isSome(parsed) ? parsed.value : undefined;
};

const cursorMatchesScope = (cursor: Cursor, view: PublicRunView, filter: PublicRunFilter) =>
  cursor.v === view &&
  cursor.s === filter.status &&
  cursor.f === filter.cleanup &&
  (cursor.from ?? undefined) === filter.from &&
  (cursor.to ?? undefined) === filter.to;

const cursorToRunCursor = (cursor: Cursor): PublicRunCursor => ({
  priority: cursor.p,
  createdAt: cursor.c,
  runId: cursor.r,
});

export const getDashboardOverview = async (
  store: ReviewPublicationStateStore,
  link: PublicLink,
  now = nowIso(),
): Promise<Response> => {
  const since = isoFromMs(Date.parse(now) - DAY_MS);
  const { counts, rows } = await store.getPublicOverview({ since, limit: DEFAULT_LIMIT });
  const last = rows.at(-1);
  return json({
    generatedAt: now,
    counts: {
      queued: counts.queued,
      claimed: counts.claimed,
      publishedLast24h: counts.publishedLast24h,
      failedLast24h: counts.failedLast24h,
      cancelledLast24h: counts.cancelledLast24h,
    },
    cleanupAttention: counts.cleanupAttention,
    tasks: rows.map((row) => projectPublicTask(row, now, link)),
    nextCursor:
      rows.length === DEFAULT_LIMIT && last !== undefined
        ? encodeCursor('current', { status: 'all', cleanup: 'all' }, last)
        : null,
  });
};

export const listPublicJobs = async (
  store: ReviewPublicationStateStore,
  searchParams: URLSearchParams,
  link: PublicLink,
  now = nowIso(),
): Promise<Response> => {
  const raw = {
    ...(searchParams.has('status') ? { status: searchParams.get('status') } : {}),
    ...(searchParams.has('cleanup') ? { cleanup: searchParams.get('cleanup') } : {}),
    ...(searchParams.has('view') ? { view: searchParams.get('view') } : {}),
    ...(searchParams.has('from') ? { from: searchParams.get('from') } : {}),
    ...(searchParams.has('to') ? { to: searchParams.get('to') } : {}),
    ...(searchParams.has('limit') ? { limit: Number(searchParams.get('limit')) } : {}),
  };
  const decoded = Schema.decodeUnknownOption(JobsQuerySchema)(raw);
  if (Option.isNone(decoded)) return badRequest();
  const query = decoded.value;
  const filter: PublicRunFilter = {
    status: query.status ?? 'all',
    cleanup: query.cleanup ?? 'all',
    ...(query.from === undefined ? {} : { from: new Date(query.from).toISOString() }),
    ...(query.to === undefined ? {} : { to: new Date(query.to).toISOString() }),
  };
  const view = query.view ?? 'history';
  const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const rawCursor = searchParams.get('cursor');
  let cursor: PublicRunCursor | undefined;
  if (rawCursor !== null) {
    const parsed = decodeCursor(rawCursor);
    if (parsed === undefined || !cursorMatchesScope(parsed, view, filter)) return badRequest();
    cursor = cursorToRunCursor(parsed);
  }
  const rows = await store.listPublicRuns({
    limit,
    filter,
    view,
    ...(cursor === undefined ? {} : { cursor }),
  });
  const tasks = rows.map((row) => projectPublicTask(row, now, link));
  const last = rows.at(-1);
  return json({
    generatedAt: now,
    tasks,
    nextCursor:
      rows.length === limit && last !== undefined ? encodeCursor(view, filter, last) : null,
  });
};

export const getPublicJobDetail = async (
  store: ReviewPublicationStateStore,
  rawRunId: string,
  link: PublicLink,
  now = nowIso(),
): Promise<Response> => {
  let runId: string;
  try {
    runId = decodeURIComponent(rawRunId);
  } catch {
    return notFound();
  }
  if (runId.length === 0 || runId.includes('/')) return notFound();
  const row = await store.getPublicRun(runId);
  if (row === undefined) return notFound();
  const parsedMilestones =
    row.progressMilestones === null
      ? Option.none()
      : Schema.decodeUnknownOption(StoredMilestonesSchema)(row.progressMilestones);
  const milestones = Option.isSome(parsedMilestones)
    ? publicMilestones(parsedMilestones.value)
    : [];
  const usage =
    row.modelUsage == null
      ? null
      : Option.getOrNull(
          Schema.decodeUnknownOption(Schema.fromJsonString(ModelUsageSummary))(row.modelUsage),
        );
  const task = projectPublicTask(row, now, link);
  // The fixed disposition is safe without identity; its prose can name or
  // describe a private repository, so only a currently public identity gets it.
  const architectAdvice =
    task.identity.kind === 'public' &&
    row.architectDisposition !== null &&
    row.architectAdvice != null
      ? { disposition: row.architectDisposition, advice: row.architectAdvice }
      : null;
  return json({
    generatedAt: now,
    task,
    architectAdvice,
    usage,
    efforts: {
      selection: effortSelection(row.reviewConfiguration),
      summary: usage?.efforts ?? null,
    },
    milestones,
    processingMilestones: [
      ...(row.resultReceivedAt === null
        ? []
        : [{ stage: 'received', startedAt: row.resultReceivedAt }]),
      ...(row.publicationStartedAt === null
        ? []
        : [{ stage: 'publishing', startedAt: row.publicationStartedAt }]),
    ],
  });
};

export const validateProgressSnapshot = (snapshot: {
  stage: string;
  milestones: readonly {
    stage: string;
    startedAt: string;
    architectStartedAt?: string;
  }[];
}): boolean => {
  const stages = REVIEW_PROGRESS_STAGES;
  if (snapshot.milestones.length === 0) return false;
  let lastIndex = -1;
  let previousStartedAt: string | undefined;
  for (const milestone of snapshot.milestones) {
    const index = stages.indexOf(milestone.stage as (typeof stages)[number]);
    if (index < 0 || index <= lastIndex) return false;
    const parsed = DateTime.make(milestone.startedAt);
    if (Option.isNone(parsed)) return false;
    if (DateTime.formatIso(parsed.value) !== milestone.startedAt) return false;
    if (milestone.architectStartedAt !== undefined) {
      if (milestone.stage !== 'agent') return false;
      const architectStarted = DateTime.make(milestone.architectStartedAt);
      if (Option.isNone(architectStarted)) return false;
      if (DateTime.formatIso(architectStarted.value) !== milestone.architectStartedAt) return false;
      if (milestone.architectStartedAt < milestone.startedAt) return false;
    }
    if (previousStartedAt !== undefined && milestone.startedAt < previousStartedAt) return false;
    previousStartedAt = milestone.startedAt;
    lastIndex = index;
  }
  const stageIndex = stages.indexOf(snapshot.stage as (typeof stages)[number]);
  if (stageIndex < 0) return false;
  return stageIndex === lastIndex;
};
