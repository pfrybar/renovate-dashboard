// Types shared by the server and the web app. Keep this file free of runtime code
// that needs Node or the DOM: both sides import it.

export type ForgeKind = 'github' | 'gitea';

export type UpdateType = 'major' | 'minor' | 'patch' | 'digest' | 'pin' | 'lockfile' | 'other';

/** The dashboard sections that hold updates which have not become an open PR yet. */
export type PendingSection =
  | 'pending-approval'
  | 'group-size-not-met'
  | 'awaiting-schedule'
  | 'rate-limited'
  | 'errored'
  | 'pr-creation-approval'
  | 'pr-edited'
  | 'pending-status-checks'
  | 'pending-branch-automerge'
  | 'other-branches'
  | 'pr-closed';

export type CiState = 'success' | 'failure' | 'pending' | 'none';

/** What an update changes: the parts every row in the UI shows. */
export interface UpdateSummary {
  /** Display name: the dependency, or the group name for grouped updates. */
  name: string;
  /** Dependencies the update touches, when known. */
  deps: string[];
  from?: string;
  to?: string;
  updateType: UpdateType;
  security: boolean;
}

/** One checkbox line in a Dependency Dashboard issue. */
export interface PendingUpdate extends UpdateSummary {
  /** `forge:owner/repo:branch`: stable across refreshes, used to address the checkbox. */
  id: string;
  forge: ForgeKind;
  repo: string;
  branch: string;
  title: string;
  section: PendingSection;
  /** True when the box is already ticked and waiting for Renovate's next run. */
  queued: boolean;
  /** False for sections where ticking discards work or changes automerge behaviour. */
  checkable: boolean;
  prNumber?: number;
  prUrl?: string;
  dashboardUrl: string;
}

export interface PullRequestItem extends UpdateSummary {
  id: string;
  forge: ForgeKind;
  repo: string;
  number: number;
  title: string;
  branch: string;
  url: string;
  draft: boolean;
  ci: CiState;
  createdAt?: string;
  author?: string;
}

export interface RepoSummary {
  forge: ForgeKind;
  fullName: string;
  url: string;
  configFile: string;
  /** Why no dashboard could be read, when that is the case. */
  note?: string;
  dashboardUrl?: string;
  pending: number;
  openPrs: number;
}

export interface ForgeStatus {
  kind: ForgeKind;
  label: string;
  url: string;
  user?: string;
  error?: string;
  /** Repositories the token can see, before filtering for a Renovate config. */
  reposSeen: number;
}

export type RunState = 'queued' | 'running' | 'success' | 'failure' | 'cancelled' | 'unknown';

export interface WorkflowRunInfo {
  id?: number;
  state: RunState;
  url?: string;
  startedAt?: string;
  finishedAt?: string;
  event?: string;
}

export interface RunnerInfo {
  id: string;
  forge: ForgeKind;
  repo: string;
  workflow: string;
  ref?: string;
  /** Link to the workflow's page on the forge. */
  url: string;
}

export interface Snapshot {
  generatedAt: string;
  demo: boolean;
  forges: ForgeStatus[];
  repos: RepoSummary[];
  pending: PendingUpdate[];
  pullRequests: PullRequestItem[];
  runners: RunnerInfo[];
}

export interface CheckRequest {
  ids: string[];
  /** Defaults to true. False unticks a box that Renovate has not acted on yet. */
  checked?: boolean;
}

export interface CheckResult {
  id: string;
  ok: boolean;
  error?: string;
}

export interface CheckResponse {
  results: CheckResult[];
  snapshot: Snapshot;
}

export interface RunnerStatusResponse {
  runner: RunnerInfo;
  run: WorkflowRunInfo | null;
  error?: string;
}

export const SECTION_LABELS: Record<PendingSection, string> = {
  'pending-approval': 'Pending approval',
  'group-size-not-met': 'Group size not met',
  'awaiting-schedule': 'Awaiting schedule',
  'rate-limited': 'Rate-limited',
  errored: 'Errored',
  'pr-creation-approval': 'PR needs approval',
  'pr-edited': 'PR edited',
  'pending-status-checks': 'Pending status checks',
  'pending-branch-automerge': 'Pending automerge',
  'other-branches': 'Other branch',
  'pr-closed': 'PR closed',
};
