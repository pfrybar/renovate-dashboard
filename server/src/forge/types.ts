// The forge abstraction: everything the app needs from GitHub or Gitea.
// Each implementation hides its own pagination, status enums and URL shapes.

import type { CiState, ForgeKind, WorkflowRunInfo } from '../../../shared/types.js';

export interface ForgeRepo {
  /** owner/name */
  fullName: string;
  url: string;
  defaultBranch: string;
  archived: boolean;
  issuesEnabled: boolean;
}

export interface ForgeIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  /** Gitea's optimistic-locking counter (1.26+). Undefined on GitHub. */
  contentVersion?: number;
}

export interface ForgePullRequest {
  number: number;
  title: string;
  body: string;
  url: string;
  branch: string;
  draft: boolean;
  ci: CiState;
  createdAt?: string;
  author?: string;
}

export interface RepoDetails {
  dashboard: ForgeIssue | null;
  pullRequests: ForgePullRequest[];
}

export interface DetailOptions {
  dashboardTitle: string;
  branchPrefix: string;
}

export interface DispatchResult {
  runId?: number;
  url?: string;
}

export interface Forge {
  readonly kind: ForgeKind;
  readonly label: string;
  /** Base URL of the web UI, without a trailing slash. */
  readonly webUrl: string;

  whoami(): Promise<string>;
  listRepos(): Promise<ForgeRepo[]>;
  getRepo(fullName: string): Promise<ForgeRepo>;
  /** Maps owner/name to the path of the first Renovate config file found. Repos without one are absent. */
  findConfigFiles(repos: ForgeRepo[]): Promise<Map<string, string>>;
  /** Dashboard issue and open Renovate PRs per repo. A repo that fails maps to its Error. */
  getRepoDetails(repos: ForgeRepo[], options: DetailOptions): Promise<Map<string, RepoDetails | Error>>;
  getIssue(repo: string, number: number): Promise<ForgeIssue>;
  /** Throws ConflictError when the issue changed since `issue` was read (where the forge can tell). */
  updateIssueBody(repo: string, issue: ForgeIssue, body: string): Promise<ForgeIssue>;
  dispatchWorkflow(repo: string, workflow: string, ref: string): Promise<DispatchResult>;
  latestWorkflowRun(repo: string, workflow: string): Promise<WorkflowRunInfo | null>;
  getWorkflowRun(repo: string, runId: number): Promise<WorkflowRunInfo | null>;
}

export class ConflictError extends Error {}

/** File names Renovate accepts as repository config, in the order Renovate checks them. */
export const CONFIG_FILES = [
  'renovate.json',
  'renovate.jsonc',
  'renovate.json5',
  '.github/renovate.json',
  '.github/renovate.jsonc',
  '.github/renovate.json5',
  '.gitlab/renovate.json',
  '.gitlab/renovate.jsonc',
  '.gitlab/renovate.json5',
  '.gitea/renovate.json',
  '.gitea/renovate.jsonc',
  '.gitea/renovate.json5',
  '.renovaterc',
  '.renovaterc.json',
  '.renovaterc.jsonc',
  '.renovaterc.json5',
];

/**
 * Picks the dashboard among open issues: the configured title if present, otherwise
 * a title that reads like a renamed dashboard ("Renovate Dashboard").
 */
export function pickDashboard<T extends { title: string }>(issues: T[], title: string): T | undefined {
  return (
    issues.find((issue) => issue.title === title) ??
    issues.find((issue) => /\b(renovate|dependency|dependencies)\b.*\bdashboard\b/i.test(issue.title))
  );
}
