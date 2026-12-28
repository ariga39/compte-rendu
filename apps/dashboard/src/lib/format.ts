import { ARCHITECT_DISPOSITION_LABELS } from '@compte-rendu/contracts';
import type { TimelineStage, TaskState } from './types.ts';

export const STATUS_LABEL: Record<string, string> = {
  scheduled: 'Queued',
  completed: 'Published',
  failed: 'Failed',
  superseded: 'Superseded',
  cancelled: 'Cancelled',
};

export const DECISION_LABEL: Record<string, string> = {
  approve: 'Approve',
  request_changes: 'Request changes',
  comment: 'Comment',
};

export const DECISION_NOTE = 'The review’s original conclusion, not current merge eligibility.';

export const DECISION_UNKNOWN =
  'No decision was recorded; older reviews may predate review decisions.';

export function decisionLabel(decision: TaskState['decision']): string {
  return decision ? (DECISION_LABEL[decision] ?? '—') : '—';
}

export function architectDispositionLabel(
  disposition: TaskState['architectDisposition'],
): string | null {
  return disposition ? (ARCHITECT_DISPOSITION_LABELS[disposition] ?? null) : null;
}

export const STAGE_LABEL: Record<string, string> = {
  checkout: 'Fetching code',
  sandbox: 'Preparing environment',
  agent: 'Reviewing',
  architect: 'Architect reviewing',
  evidence: 'Saving run records',
  cleanup: 'Finishing up',
};

export const PROCESSING_STAGE_LABEL: Record<string, string> = {
  received: 'Result received',
  publishing: 'Publishing',
};

export const PROCESSING_LABEL: Record<string, string> = {
  received: 'Processing result',
  publishing: 'Publishing',
};

export type BadgeTone = 'info' | 'good' | 'bad' | 'warn' | 'muted';

export const STATUS_TONE: Record<string, BadgeTone> = {
  completed: 'good',
  failed: 'bad',
  superseded: 'muted',
  scheduled: 'info',
  cancelled: 'muted',
};

/**
 * A claimed cancellation is still stopping execution until teardown is
 * confirmed. An unrecorded cleanup is unresolved, not proof of destruction.
 * A queued cancellation has no Runner claim to stop, so it is already final.
 */
export function isCancelling(task: TaskState): boolean {
  return (
    task.status === 'cancelled' &&
    task.claimedAt !== null &&
    (task.cleanup === 'pending' || task.cleanup === 'unknown')
  );
}

export function cancellationRequestLabel(task: TaskState): string {
  return task.status === 'cancelled' && task.claimedAt !== null && task.cleanup !== 'destroyed'
    ? 'Cancellation requested'
    : 'Cancelled';
}

export function milestoneLabel(stage: TimelineStage, status: TaskState['status']): string {
  if (stage === 'cancelled') return 'Cancelled by operator';
  if (stage === 'cleanup-confirmed') return 'Sandbox cleanup confirmed';
  if (stage === 'cleanup-failed') return 'Sandbox cleanup failed';
  if (stage === 'received' && status === 'cancelled') return 'Runner callback received';
  return STAGE_LABEL[stage] ?? PROCESSING_STAGE_LABEL[stage] ?? 'Not recorded';
}

export function statusLabel(task: TaskState): string {
  if (isCancelling(task)) return 'Cancelling';
  if (task.dispatch === 'claimed') return 'In progress';
  if (task.dispatch === 'queued') return 'Queued';
  return STATUS_LABEL[task.status] ?? 'Not recorded';
}

export function statusTone(task: TaskState): BadgeTone {
  if (isCancelling(task)) return 'warn';
  if (task.dispatch) return 'info';
  return STATUS_TONE[task.status] ?? 'info';
}

export function cleanupLabel(task: TaskState): string {
  if (task.cleanup === 'destroyed') return 'Cleaned up';
  if (task.cleanup === 'failed') return 'Cleanup failed';
  if (task.cleanup === 'unknown') return 'Cleanup not recorded';
  if (task.status === 'scheduled') {
    return task.stage === 'cleanup' ? 'Cleaning up' : 'Cleanup after review';
  }
  return 'Cleanup pending';
}

export function cleanupTone(task: TaskState): BadgeTone {
  if (task.cleanup === 'destroyed') return 'good';
  if (task.cleanup === 'failed') return 'bad';
  if (task.cleanup === 'unknown') return 'muted';
  if (task.status === 'scheduled') return task.stage === 'cleanup' ? 'info' : 'muted';
  return 'warn';
}

export function cleanupNote(task: TaskState): string {
  if (task.cleanup === 'destroyed') return 'Cleanup was confirmed.';
  if (task.cleanup === 'failed') return 'Cleanup failed and needs an operator.';
  if (task.cleanup === 'unknown') {
    return task.status === 'cancelled'
      ? 'Cleanup was not recorded for this cancelled review.'
      : 'Cleanup was not recorded for this review.';
  }
  if (task.status === 'cancelled') {
    return task.claimedAt !== null
      ? 'Cancellation was accepted; resource cleanup has not been confirmed.'
      : 'Cancellation was accepted; no review environment needs cleanup.';
  }
  if (task.status === 'scheduled') {
    return task.stage === 'cleanup'
      ? 'Resource cleanup has started; confirmation is pending.'
      : 'Cleanup is confirmed after the review ends. This is expected while a review is queued or in progress.';
  }
  return 'This review has ended, but resource cleanup has not been confirmed.';
}

export function progressText(task: TaskState): string {
  return task.lastProgressAt
    ? `Last progress update ${relativeTime(task.lastProgressAt)}`
    : `Awaiting first update · assigned ${relativeTime(task.claimedAt)}`;
}

export function statusDetail(task: TaskState): string | null {
  if (isCancelling(task)) return 'Waiting for cleanup confirmation';
  if (task.processing === 'publishing') return 'Publishing';
  if (task.processing === 'received') return 'Processing result';
  if (task.dispatch === 'queued') {
    return task.queueBlockReason === 'cleanup'
      ? 'Waiting for previous review cleanup'
      : 'Waiting to start';
  }
  if (task.dispatch === 'claimed') {
    const stage = task.stage ? `${STAGE_LABEL[task.stage] ?? task.stage} · ` : '';
    return `${stage}${progressText(task)}`;
  }
  return null;
}

export function outcomeSummary(task: TaskState): string {
  if (task.processing) return PROCESSING_LABEL[task.processing] ?? 'Processing result';
  if (task.dispatch === 'claimed') {
    return task.stage
      ? `In progress: ${STAGE_LABEL[task.stage] ?? 'Not recorded'}.`
      : 'In progress; awaiting first progress update.';
  }
  if (task.dispatch === 'queued') {
    return task.queueBlockReason === 'cleanup'
      ? 'Waiting for previous review cleanup.'
      : 'Waiting to start.';
  }
  if (task.status === 'cancelled') {
    if (isCancelling(task)) {
      return 'Cancellation accepted. Execution is stopping and cleanup is not yet confirmed.';
    }
    if (task.cleanup === 'failed') return 'Review cancelled. Cleanup failed and needs an operator.';
    if (task.cleanup === 'pending') {
      return 'Review cancelled. Cleanup has not been confirmed.';
    }
    return 'Review cancelled; no review was published.';
  }
  if (task.status === 'completed')
    return task.identity.kind === 'private' ? 'Review published.' : 'Review published to GitHub.';
  if (task.status === 'failed') return 'Did not finish successfully.';
  if (task.status === 'superseded') return 'This review run is no longer current.';
  return STATUS_LABEL[task.status] ?? 'Not recorded';
}

export const FAILURE_PHASE_LABEL: Record<string, string> = {
  admission: 'Checking admission',
  scheduling: 'Scheduling review',
  checkout: 'Fetching code',
  sandbox: 'Preparing environment',
  agent: 'Reviewing',
  output_validation: 'Checking result',
  evidence: 'Saving run records',
  callback: 'Delivering result',
  publication: 'Publishing',
  cleanup: 'Finishing up',
  unknown: 'Not recorded',
};

export const FAILURE_REASON_LABEL: Record<string, string> = {
  checkout: 'Could not fetch the code',
  sandbox: 'Could not prepare the review environment',
  agent: 'The review agent did not complete',
  upstream: 'The model request failed',
  timeout: 'The review timed out',
  invalid_output: 'The submitted output was not valid',
  evidence: 'Could not save the run records',
  cleanup: 'Could not remove the review environment',
  callback: 'The result could not be delivered',
  marker_lookup_failed: 'Could not verify an earlier publication',
  publication_uncertain:
    'Publication could not be confirmed; the review may still have been posted.',
  completion_failed: 'Completion could not be confirmed',
  review_reset_failed: 'Could not dismiss the previous GitHub review',
  configuration: 'The review configuration was unavailable',
  unknown: 'Reason not recorded',
};

export function failurePhaseLabel(phase: string): string {
  return FAILURE_PHASE_LABEL[phase] ?? 'Not recorded';
}

export function failureReasonLabel(reason: string): string {
  return FAILURE_REASON_LABEL[reason] ?? 'Reason not recorded';
}

export function absoluteTime(value: string | null | undefined): string {
  if (!value) return 'Not recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Not recorded';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

export function relativeTime(value: string | null | undefined): string {
  if (!value) return 'Not recorded';
  const elapsed = Date.now() - new Date(value).getTime();
  if (Number.isNaN(elapsed)) return 'Not recorded';
  const seconds = Math.max(0, Math.floor(elapsed / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || Number.isNaN(ms)) return 'Not recorded';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
