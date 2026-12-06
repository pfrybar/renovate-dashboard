// Workflow run status. GitHub and Gitea share the field names and (mostly) the values.

import type { RunState, WorkflowRunInfo } from '../../../shared/types.js';

export interface RawWorkflowRun {
  id: number;
  status?: string | null;
  conclusion?: string | null;
  html_url?: string;
  event?: string;
  created_at?: string;
  run_started_at?: string;
  started_at?: string;
  updated_at?: string;
  completed_at?: string;
}

export function runInfo(raw: RawWorkflowRun): WorkflowRunInfo {
  const state = runState(raw.status, raw.conclusion);
  const finished = state === 'queued' || state === 'running' ? undefined : (raw.completed_at ?? raw.updated_at);
  return {
    id: raw.id,
    state,
    url: raw.html_url,
    event: raw.event,
    startedAt: validDate(raw.run_started_at) ?? validDate(raw.started_at) ?? validDate(raw.created_at),
    finishedAt: validDate(finished),
  };
}

export function runState(status: string | null | undefined, conclusion: string | null | undefined): RunState {
  switch (status) {
    case 'queued':
    case 'requested':
    case 'waiting':
    case 'pending':
      return 'queued';
    case 'in_progress':
    case 'running':
      return 'running';
    // Gitea reports a finished run's outcome in `status` on some versions.
    case 'success':
    case 'failure':
    case 'cancelled':
      return status;
  }
  switch (conclusion) {
    case 'success':
    case 'neutral':
    case 'skipped':
      return 'success';
    case 'failure':
    case 'timed_out':
    case 'startup_failure':
    case 'action_required':
      return 'failure';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'unknown';
  }
}

/** Gitea sends a zero time (0001-01-01) for timestamps that are not set yet. */
function validDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) || time <= 0 ? undefined : new Date(time).toISOString();
}
