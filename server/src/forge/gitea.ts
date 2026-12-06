// Gitea, through its REST API (/api/v1). There is no batching API, so repository
// work runs a few requests at a time.
//
// Endpoints used and the Gitea release that introduced them:
//   POST /repos/{o}/{r}/file-contents                       1.24
//   POST /repos/{o}/{r}/actions/workflows/{id}/dispatches   1.24 (?return_run_details: 1.26)
//   GET  /repos/{o}/{r}/actions/runs[/{run}]                1.25
//   GET  /repos/{o}/{r}/actions/workflows/{id}/runs         1.27
//   content_version on issues (optimistic locking)          1.26

import type { CiState, WorkflowRunInfo } from '../../../shared/types.js';
import { ApiClient, HttpError, encodePath, mapLimit, type FetchLike } from './http.js';
import { runInfo, type RawWorkflowRun } from './runs.js';
import {
  CONFIG_FILES,
  ConflictError,
  pickDashboard,
  type DetailOptions,
  type DispatchResult,
  type Forge,
  type ForgeIssue,
  type ForgePullRequest,
  type ForgeRepo,
  type RepoDetails,
} from './types.js';

export interface GiteaOptions {
  /** Base URL of the instance, e.g. https://git.example.com */
  url: string;
  token: string;
  fetch?: FetchLike;
}

interface RawRepo {
  full_name: string;
  html_url: string;
  default_branch: string;
  archived: boolean;
  empty?: boolean;
  has_issues: boolean;
  external_tracker?: unknown;
}

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  content_version?: number;
  pull_request?: unknown;
}

interface RawPullRequest {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  draft?: boolean;
  created_at?: string;
  user?: { login: string } | null;
  head: { ref: string; sha: string };
}

const PAGE_SIZE = 50;
const CONCURRENCY = 4;

export class GiteaForge implements Forge {
  readonly kind = 'gitea' as const;
  readonly label = 'Gitea';
  readonly webUrl: string;
  private readonly api: ApiClient;
  private multiFileRead: Promise<boolean> | undefined;

  constructor(options: GiteaOptions) {
    this.webUrl = options.url.replace(/\/+$/, '');
    this.api = new ApiClient(
      `${this.webUrl}/api/v1`,
      { Authorization: `token ${options.token}`, Accept: 'application/json', 'User-Agent': 'renovate-dashboard' },
      options.fetch,
    );
  }

  async whoami(): Promise<string> {
    return (await this.api.get<{ login: string }>('/user')).login;
  }

  async listRepos(): Promise<ForgeRepo[]> {
    // Returns owned repositories plus those reachable through organisations and teams.
    const raw = await this.paginate<RawRepo>('/user/repos');
    return raw.filter((repo) => !repo.empty).map(toRepo);
  }

  async getRepo(fullName: string): Promise<ForgeRepo> {
    return toRepo(await this.api.get<RawRepo>(`/repos/${encodePath(fullName)}`));
  }

  async findConfigFiles(repos: ForgeRepo[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const batched = await this.supportsMultiFileRead();
    await mapLimit(repos, CONCURRENCY, async (repo) => {
      const path = batched ? await this.configFileBatched(repo) : await this.configFileOneByOne(repo);
      if (path) found.set(repo.fullName, path);
    });
    return found;
  }

  private async configFileBatched(repo: ForgeRepo): Promise<string | undefined> {
    try {
      const response = await this.api.request<({ path: string } | null)[]>(
        `/repos/${encodePath(repo.fullName)}/file-contents`,
        { method: 'POST', body: { files: CONFIG_FILES } },
      );
      const present = new Set(response.data.filter((file) => file !== null).map((file) => file.path));
      return CONFIG_FILES.find((path) => present.has(path));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** Older Gitea: list the root and the forge folders, then match file names. */
  private async configFileOneByOne(repo: ForgeRepo): Promise<string | undefined> {
    const present = new Set<string>();
    for (const dir of ['', '.github', '.gitlab', '.gitea']) {
      if (dir && !present.has(dir)) continue;
      try {
        const entries = await this.api.get<{ path: string }[]>(
          `/repos/${encodePath(repo.fullName)}/contents${dir ? `/${encodePath(dir)}` : ''}`,
        );
        for (const entry of entries) present.add(entry.path);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) continue;
        throw error;
      }
    }
    return CONFIG_FILES.find((path) => present.has(path));
  }

  private supportsMultiFileRead(): Promise<boolean> {
    this.multiFileRead ??= this.api
      .get<{ version: string }>('/version')
      .then(({ version }) => versionAtLeast(version, 1, 24))
      .catch(() => false);
    return this.multiFileRead;
  }

  async getRepoDetails(repos: ForgeRepo[], options: DetailOptions): Promise<Map<string, RepoDetails | Error>> {
    const details = new Map<string, RepoDetails | Error>();
    await mapLimit(repos, CONCURRENCY, async (repo) => {
      try {
        const [dashboard, pullRequests] = await Promise.all([
          repo.issuesEnabled ? this.findDashboard(repo.fullName, options.dashboardTitle) : null,
          this.listRenovatePullRequests(repo.fullName, options.branchPrefix),
        ]);
        details.set(repo.fullName, { dashboard, pullRequests });
      } catch (error) {
        details.set(repo.fullName, error instanceof Error ? error : new Error(String(error)));
      }
    });
    return details;
  }

  private async findDashboard(repo: string, title: string): Promise<ForgeIssue | null> {
    const path = `/repos/${encodePath(repo)}/issues`;
    const base = { state: 'open', type: 'issues', limit: PAGE_SIZE };
    // `q` is a keyword search, so the title is checked again here. If the issue
    // indexer is behind, fall back to the most recently updated open issues.
    for (const query of [{ ...base, q: title }, base]) {
      const issues = await this.api.get<RawIssue[]>(path, query);
      const match = pickDashboard(
        issues.filter((issue) => !issue.pull_request),
        title,
      );
      if (match) return toIssue(match);
    }
    return null;
  }

  private async listRenovatePullRequests(repo: string, branchPrefix: string): Promise<ForgePullRequest[]> {
    const all = await this.paginate<RawPullRequest>(`/repos/${encodePath(repo)}/pulls`, { state: 'open' }, 4);
    const mine = all.filter((pr) => pr.head?.ref?.startsWith(branchPrefix));
    return Promise.all(
      mine.map(async (pr) => ({
        number: pr.number,
        title: pr.title,
        body: pr.body ?? '',
        url: pr.html_url,
        branch: pr.head.ref,
        draft: pr.draft ?? false,
        ci: await this.commitStatus(repo, pr.head.sha),
        createdAt: pr.created_at,
        author: pr.user?.login,
      })),
    );
  }

  private async commitStatus(repo: string, sha: string): Promise<CiState> {
    try {
      const status = await this.api.get<{ state?: string; total_count?: number }>(
        `/repos/${encodePath(repo)}/commits/${encodeURIComponent(sha)}/status`,
      );
      if (!status.total_count) return 'none';
      switch (status.state) {
        case 'success':
          return 'success';
        case 'failure':
        case 'error':
          return 'failure';
        case 'pending':
        case 'running':
          return 'pending';
        default:
          return 'none';
      }
    } catch {
      return 'none';
    }
  }

  async getIssue(repo: string, number: number): Promise<ForgeIssue> {
    return toIssue(await this.api.get<RawIssue>(`/repos/${encodePath(repo)}/issues/${number}`));
  }

  async updateIssueBody(repo: string, issue: ForgeIssue, body: string): Promise<ForgeIssue> {
    try {
      const response = await this.api.request<RawIssue>(`/repos/${encodePath(repo)}/issues/${issue.number}`, {
        method: 'PATCH',
        // With content_version, Gitea answers 409 if the issue changed since it was read.
        body: { body, ...(issue.contentVersion !== undefined ? { content_version: issue.contentVersion } : {}) },
      });
      return toIssue(response.data);
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) throw new ConflictError(error.message);
      throw error;
    }
  }

  async dispatchWorkflow(repo: string, workflow: string, ref: string): Promise<DispatchResult> {
    const response = await this.api.request<{ workflow_run_id?: number; html_url?: string } | undefined>(
      `/repos/${encodePath(repo)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      { method: 'POST', query: { return_run_details: true }, body: { ref } },
    );
    return { runId: response.data?.workflow_run_id, url: response.data?.html_url };
  }

  async latestWorkflowRun(repo: string, workflow: string): Promise<WorkflowRunInfo | null> {
    type Runs = { workflow_runs: (RawWorkflowRun & { path?: string })[] | null };
    const base = `/repos/${encodePath(repo)}/actions`;
    try {
      const data = await this.api.get<Runs>(`${base}/workflows/${encodeURIComponent(workflow)}/runs`, { limit: 1 });
      return data.workflow_runs?.[0] ? runInfo(data.workflow_runs[0]) : null;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 404) throw error;
    }
    // Before 1.27 there is no per-workflow list: filter the repository's runs by file name.
    const data = await this.api.get<Runs>(`${base}/runs`, { limit: PAGE_SIZE });
    const run = data.workflow_runs?.find((candidate) => candidate.path?.split('@')[0] === workflow);
    return run ? runInfo(run) : null;
  }

  async getWorkflowRun(repo: string, runId: number): Promise<WorkflowRunInfo | null> {
    try {
      return runInfo(await this.api.get<RawWorkflowRun>(`/repos/${encodePath(repo)}/actions/runs/${runId}`));
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  /** Follows `page` until a short page. The server may cap `limit` below what was asked for. */
  private async paginate<T>(path: string, query: Record<string, string> = {}, maxPages = 100): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const response = await this.api.request<T[]>(path, { query: { ...query, limit: PAGE_SIZE, page } });
      items.push(...response.data);
      const total = Number(response.headers.get('x-total-count'));
      if (response.data.length === 0 || (total > 0 ? items.length >= total : response.data.length < PAGE_SIZE)) break;
    }
    return items;
  }
}

function toRepo(raw: RawRepo): ForgeRepo {
  return {
    fullName: raw.full_name,
    url: raw.html_url,
    defaultBranch: raw.default_branch,
    archived: raw.archived,
    // With an external tracker configured, Renovate cannot keep a dashboard issue here.
    issuesEnabled: raw.has_issues && !raw.external_tracker,
  };
}

function toIssue(raw: RawIssue): ForgeIssue {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? '',
    url: raw.html_url,
    contentVersion: raw.content_version,
  };
}

/**
 * Compares a /version string against a Gitea release. Gitea went from 1.27 to 28.0,
 * and Forgejo reports its own number with the Gitea one it tracks as a suffix
 * ("12.0.0+gitea-1.22.0"), which is the one that describes the API.
 */
export function versionAtLeast(version: string, major: number, minor: number): boolean {
  const compat = /gitea-(\d+)\.(\d+)/.exec(version) ?? /^v?(\d+)\.(\d+)/.exec(version);
  if (!compat) return false;
  const [gotMajor, gotMinor] = [Number(compat[1]), Number(compat[2])];
  return gotMajor > major || (gotMajor === major && gotMinor >= minor);
}
