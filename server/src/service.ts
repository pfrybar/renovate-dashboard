// The application core: builds the snapshot the UI shows, ticks dashboard
// checkboxes, and triggers the workflow that runs Renovate.

import type {
  CheckResult,
  ForgeKind,
  ForgeStatus,
  PendingSection,
  PendingUpdate,
  PullRequestItem,
  RepoSummary,
  RunnerInfo,
  RunnerStatusResponse,
  Snapshot,
  WorkflowRunInfo,
} from '../../shared/types.js';
import { matchesAny, type Config, type RunnerConfig } from './config.js';
import { ConflictError, type Forge, type ForgeIssue, type ForgeRepo, type RepoDetails } from './forge/types.js';
import { parseDashboard, setChecks, type DashboardItem } from './renovate/dashboard.js';
import { parseUpdatesTable } from './renovate/prbody.js';
import { summarizePending, summarizePullRequest } from './renovate/summary.js';

/** Sections where ticking the box only asks Renovate to go ahead with the update. */
const CHECKABLE: ReadonlySet<PendingSection> = new Set<PendingSection>([
  'pending-approval',
  'group-size-not-met',
  'awaiting-schedule',
  'rate-limited',
  'errored',
  'pr-creation-approval',
  'pending-status-checks',
]);

const MAX_WRITE_ATTEMPTS = 3;
/** How long after a dispatch an older run is still assumed to be the previous one. */
const DISPATCH_GRACE_MS = 90_000;

interface RepoState {
  repo: ForgeRepo;
  configFile: string;
  details: RepoDetails | Error;
}

interface ForgeState {
  status: ForgeStatus;
  repos: Map<string, RepoState>;
}

export type ServiceConfig = Pick<
  Config,
  'demo' | 'dashboardTitle' | 'branchPrefix' | 'cacheTtlMs' | 'include' | 'exclude' | 'runners'
>;

export class UserError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export class DashboardService {
  private readonly forges: Map<ForgeKind, Forge>;
  private state = new Map<ForgeKind, ForgeState>();
  private collectedAt = 0;
  private collecting: Promise<void> | undefined;
  private readonly writeLocks = new Map<string, Promise<unknown>>();
  private readonly dispatches = new Map<string, { at: number; runId?: number; url?: string }>();

  constructor(
    private readonly config: ServiceConfig,
    forges: Forge[],
    private readonly now: () => number = Date.now,
  ) {
    this.forges = new Map(forges.map((forge) => [forge.kind, forge]));
    for (const runner of config.runners) {
      if (!this.forges.has(runner.forge)) {
        throw new Error(`RENOVATE_RUNNERS names ${runner.forge}:${runner.repo}, but no ${runner.forge} token is set`);
      }
    }
  }

  async snapshot(force = false): Promise<Snapshot> {
    const stale = this.now() - this.collectedAt > this.config.cacheTtlMs;
    if (force || stale || this.collectedAt === 0) {
      this.collecting ??= this.collect().finally(() => (this.collecting = undefined));
      await this.collecting;
    }
    return this.build();
  }

  private async collect(): Promise<void> {
    const entries = await Promise.all(
      [...this.forges.values()].map(async (forge) => [forge.kind, await this.collectForge(forge)] as const),
    );
    this.state = new Map(entries);
    this.collectedAt = this.now();
  }

  private async collectForge(forge: Forge): Promise<ForgeState> {
    const status: ForgeStatus = { kind: forge.kind, label: forge.label, url: forge.webUrl, reposSeen: 0 };
    const repos = new Map<string, RepoState>();
    try {
      const [user, listed] = await Promise.all([forge.whoami(), forge.listRepos()]);
      status.user = user;
      const candidates = listed.filter(
        (repo) =>
          !repo.archived &&
          (this.config.include.length === 0 || matchesAny(this.config.include, forge.kind, repo.fullName)) &&
          !matchesAny(this.config.exclude, forge.kind, repo.fullName),
      );
      status.reposSeen = candidates.length;

      const configFiles = await forge.findConfigFiles(candidates);
      const configured = candidates.filter((repo) => configFiles.has(repo.fullName));
      const details = await forge.getRepoDetails(configured, this.detailOptions());
      for (const repo of configured) {
        repos.set(repo.fullName, {
          repo,
          configFile: configFiles.get(repo.fullName)!,
          details: details.get(repo.fullName) ?? new Error('no details returned'),
        });
      }
    } catch (error) {
      status.error = messageOf(error);
      console.error(`[${forge.kind}] collection failed: ${status.error}`);
    }
    return { status, repos };
  }

  private detailOptions() {
    return { dashboardTitle: this.config.dashboardTitle, branchPrefix: this.config.branchPrefix };
  }

  private build(): Snapshot {
    const repos: RepoSummary[] = [];
    const pending: PendingUpdate[] = [];
    const pullRequests: PullRequestItem[] = [];

    for (const [kind, forgeState] of this.state) {
      for (const state of forgeState.repos.values()) {
        const built = buildRepo(kind, state, this.config.dashboardTitle);
        repos.push(built.summary);
        pending.push(...built.pending);
        pullRequests.push(...built.pullRequests);
      }
    }

    return {
      generatedAt: new Date(this.collectedAt).toISOString(),
      demo: this.config.demo,
      forges: [...this.state.values()].map((forgeState) => forgeState.status),
      repos: repos.sort((a, b) => a.fullName.localeCompare(b.fullName)),
      pending,
      pullRequests,
      runners: this.config.runners.map((runner) => this.runnerInfo(runner)),
    };
  }

  /** Ticks (or unticks) dashboard checkboxes. Each repository's issue is edited once. */
  async check(ids: string[], checked: boolean): Promise<{ results: CheckResult[]; snapshot: Snapshot }> {
    if (ids.length === 0) throw new UserError('No updates were selected');
    await this.snapshot();

    const byRepo = new Map<string, { kind: ForgeKind; repo: string; branches: Map<string, string> }>();
    const results: CheckResult[] = [];
    for (const id of new Set(ids)) {
      const parsed = parseId(id);
      if (!parsed || !this.state.get(parsed.kind)?.repos.has(parsed.repo)) {
        results.push({ id, ok: false, error: 'Unknown update' });
        continue;
      }
      const key = `${parsed.kind}:${parsed.repo}`;
      const group = byRepo.get(key) ?? { kind: parsed.kind, repo: parsed.repo, branches: new Map<string, string>() };
      group.branches.set(parsed.branch, id);
      byRepo.set(key, group);
    }

    await Promise.all(
      [...byRepo.entries()].map(async ([key, group]) => {
        try {
          results.push(
            ...(await this.locked(key, () => this.checkRepo(group.kind, group.repo, group.branches, checked))),
          );
        } catch (error) {
          for (const id of group.branches.values()) results.push({ id, ok: false, error: messageOf(error) });
        }
      }),
    );

    return { results, snapshot: this.build() };
  }

  private async checkRepo(
    kind: ForgeKind,
    repo: string,
    branches: Map<string, string>,
    checked: boolean,
  ): Promise<CheckResult[]> {
    const forge = this.forges.get(kind)!;
    const state = this.state.get(kind)!.repos.get(repo)!;
    const known = state.details instanceof Error ? null : state.details.dashboard;
    if (!known) throw new UserError('This repository has no dashboard issue');

    for (let attempt = 1; ; attempt++) {
      // Always work from the issue as it is now: Renovate rewrites the body on every run.
      const issue = await forge.getIssue(repo, known.number);
      const items = new Map(parseDashboard(issue.body).items.map((item) => [item.branch, item]));
      const results: CheckResult[] = [];
      const changes = [];
      for (const [branch, id] of branches) {
        const item = items.get(branch);
        if (!item || item.section === 'open' || !CHECKABLE.has(item.section)) {
          results.push({ id, ok: false, error: 'No longer waiting on the dashboard' });
          continue;
        }
        changes.push({ marker: item.marker, branch, checked });
        results.push({ id, ok: true });
      }

      const outcome = setChecks(issue.body, changes);
      let latest: ForgeIssue = issue;
      if (outcome.changed) {
        try {
          latest = await forge.updateIssueBody(repo, issue, outcome.body);
        } catch (error) {
          if (error instanceof ConflictError && attempt < MAX_WRITE_ATTEMPTS) continue;
          throw error;
        }
      }
      if (!(state.details instanceof Error)) {
        // Some forges omit the body from the write response; keep what was sent.
        state.details = { ...state.details, dashboard: { ...latest, body: latest.body || outcome.body } };
      }
      return results;
    }
  }

  /** Runs tasks for the same repository one after another, so two requests cannot interleave edits. */
  private locked<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.writeLocks.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.writeLocks.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }

  private runnerInfo(runner: RunnerConfig): RunnerInfo {
    const forge = this.forges.get(runner.forge)!;
    const url =
      runner.forge === 'github'
        ? `${forge.webUrl}/${runner.repo}/actions/workflows/${runner.workflow}`
        : `${forge.webUrl}/${runner.repo}/actions?workflow=${encodeURIComponent(runner.workflow)}`;
    return { id: runner.id, forge: runner.forge, repo: runner.repo, workflow: runner.workflow, ref: runner.ref, url };
  }

  private runner(id: string): RunnerConfig {
    const runner = this.config.runners.find((candidate) => candidate.id === id);
    if (!runner) throw new UserError('Unknown runner', 404);
    return runner;
  }

  async runnerStatus(id: string): Promise<RunnerStatusResponse> {
    const runner = this.runner(id);
    const info = this.runnerInfo(runner);
    try {
      return { runner: info, run: await this.currentRun(runner) };
    } catch (error) {
      return { runner: info, run: null, error: messageOf(error) };
    }
  }

  private async currentRun(runner: RunnerConfig): Promise<WorkflowRunInfo | null> {
    const forge = this.forges.get(runner.forge)!;
    const dispatch = this.dispatches.get(runner.id);
    if (dispatch?.runId !== undefined) {
      const run = await forge.getWorkflowRun(runner.repo, dispatch.runId);
      if (run) {
        // Once our run is over, later calls report whatever ran most recently (a scheduled run, say).
        if (run.state !== 'queued' && run.state !== 'running') this.dispatches.delete(runner.id);
        return run;
      }
    }
    const latest = await forge.latestWorkflowRun(runner.repo, runner.workflow);
    if (dispatch && dispatch.runId === undefined) {
      // The forge gave no run id, and the run it just created may not be listed yet.
      const started = latest?.startedAt ? Date.parse(latest.startedAt) : 0;
      const listed = started >= dispatch.at - 5_000;
      if (listed || this.now() - dispatch.at >= DISPATCH_GRACE_MS) this.dispatches.delete(runner.id);
      else return { state: 'queued', url: dispatch.url };
    }
    return latest;
  }

  /** Starts the Renovate workflow, unless a run is already queued or in progress. */
  async runRunner(id: string): Promise<RunnerStatusResponse> {
    const runner = this.runner(id);
    const forge = this.forges.get(runner.forge)!;
    const current = await this.currentRun(runner).catch(() => null);
    if (current && (current.state === 'queued' || current.state === 'running')) {
      return { runner: this.runnerInfo(runner), run: current };
    }
    const ref = runner.ref ?? (await forge.getRepo(runner.repo)).defaultBranch;
    const at = this.now();
    const result = await forge.dispatchWorkflow(runner.repo, runner.workflow, ref);
    this.dispatches.set(runner.id, { at, runId: result.runId, url: result.url });
    return {
      runner: this.runnerInfo(runner),
      run: { id: result.runId, state: 'queued', url: result.url, startedAt: new Date(at).toISOString() },
    };
  }
}

function buildRepo(
  kind: ForgeKind,
  state: RepoState,
  dashboardTitle: string,
): { summary: RepoSummary; pending: PendingUpdate[]; pullRequests: PullRequestItem[] } {
  const { repo, configFile, details } = state;
  const summary: RepoSummary = {
    forge: kind,
    fullName: repo.fullName,
    url: repo.url,
    configFile,
    pending: 0,
    openPrs: 0,
  };
  if (details instanceof Error) {
    return { summary: { ...summary, note: `Could not be read: ${details.message}` }, pending: [], pullRequests: [] };
  }

  const pullRequests: PullRequestItem[] = details.pullRequests.map((pr) => ({
    id: `${kind}:${repo.fullName}#${pr.number}`,
    forge: kind,
    repo: repo.fullName,
    number: pr.number,
    title: pr.title,
    branch: pr.branch,
    url: pr.url,
    draft: pr.draft,
    ci: pr.ci,
    createdAt: pr.createdAt,
    author: pr.author,
    ...summarizePullRequest(pr.title, parseUpdatesTable(pr.body)),
  }));
  summary.openPrs = pullRequests.length;

  const pending: PendingUpdate[] = [];
  if (!repo.issuesEnabled) {
    summary.note = 'Issues are disabled, so Renovate cannot keep a dashboard here';
  } else if (!details.dashboard) {
    summary.note = `No open "${dashboardTitle}" issue`;
  } else {
    const dashboard = details.dashboard;
    const parsed = parseDashboard(dashboard.body);
    const openBranches = new Set(details.pullRequests.map((pr) => pr.branch));
    summary.dashboardUrl = dashboard.url;
    if (parsed.problems.length > 0) {
      const more = parsed.problems.length - 1;
      summary.note = `Renovate reported: ${parsed.problems[0]}${more > 0 ? ` (and ${more} more)` : ''}`;
    }
    for (const item of parsed.items) {
      // Anything with an open PR is listed there instead.
      if (item.section === 'open' || openBranches.has(item.branch)) continue;
      pending.push(toPending(kind, repo, dashboard, item, summarizePending(item.title, item.deps, parsed.detected)));
    }
    summary.pending = pending.length;
  }
  return { summary, pending, pullRequests };
}

function toPending(
  kind: ForgeKind,
  repo: ForgeRepo,
  dashboard: ForgeIssue,
  item: DashboardItem,
  summary: ReturnType<typeof summarizePending>,
): PendingUpdate {
  const section = item.section as PendingSection;
  return {
    id: `${kind}:${repo.fullName}:${item.branch}`,
    forge: kind,
    repo: repo.fullName,
    branch: item.branch,
    title: item.title,
    section,
    queued: item.checked,
    checkable: CHECKABLE.has(section),
    prNumber: item.prNumber,
    prUrl:
      item.prNumber !== undefined ? `${repo.url}/${kind === 'github' ? 'pull' : 'pulls'}/${item.prNumber}` : undefined,
    dashboardUrl: dashboard.url,
    ...summary,
  };
}

/** `forge:owner/repo:branch`. Branch names may contain colons; repository names may not. */
function parseId(id: string): { kind: ForgeKind; repo: string; branch: string } | undefined {
  const match = /^(github|gitea):([^:]+):(.+)$/.exec(id);
  return match ? { kind: match[1] as ForgeKind, repo: match[2]!, branch: match[3]! } : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
