// GitHub (github.com or GitHub Enterprise Server).
//
// Reads go through GraphQL so that config detection and repo details cost a
// handful of requests however many repositories there are. Writes use REST.

import type { CiState, WorkflowRunInfo } from '../../../shared/types.js';
import { ApiClient, HttpError, chunk, encodePath, type FetchLike } from './http.js';
import { runInfo, type RawWorkflowRun } from './runs.js';
import {
  CONFIG_FILES,
  pickDashboard,
  type DetailOptions,
  type DispatchResult,
  type Forge,
  type ForgeIssue,
  type ForgePullRequest,
  type ForgeRepo,
  type RepoDetails,
} from './types.js';

export interface GitHubOptions {
  token: string;
  /** REST base URL. Defaults to https://api.github.com; GHES uses https://HOST/api/v3. */
  apiUrl?: string;
  /** Which repositories /user/repos returns. */
  affiliation?: string;
  fetch?: FetchLike;
}

interface RawRepo {
  full_name: string;
  html_url: string;
  default_branch: string;
  archived: boolean;
  has_issues: boolean;
}

interface RawIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
}

interface GraphQLResponse<T> {
  data?: T | null;
  errors?: { message: string; type?: string }[];
}

type RepoNode = Record<string, { __typename: string } | null> | null;

interface OverviewNode {
  issues: { totalCount: number; nodes: { number: number; title: string }[] };
  pullRequests: {
    nodes: {
      number: number;
      title: string;
      url: string;
      headRefName: string;
      isDraft: boolean;
      createdAt: string;
      author: { login: string } | null;
      commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
    }[];
  };
}

type BodyNode = Record<string, { number: number; title?: string; body: string; url?: string } | null> | null;

const CONFIG_BATCH = 25;
const DETAIL_BATCH = 10;

export class GitHubForge implements Forge {
  readonly kind = 'github' as const;
  readonly label = 'GitHub';
  readonly webUrl: string;
  private readonly api: ApiClient;
  private readonly graphqlUrl: string;
  private readonly affiliation: string;

  constructor(options: GitHubOptions) {
    const apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    const enterprise = /\/api\/v3$/.test(apiUrl);
    this.webUrl = enterprise ? apiUrl.replace(/\/api\/v3$/, '') : 'https://github.com';
    this.graphqlUrl = enterprise ? apiUrl.replace(/\/v3$/, '/graphql') : `${apiUrl}/graphql`;
    this.affiliation = options.affiliation ?? 'owner,organization_member';
    this.api = new ApiClient(
      apiUrl,
      {
        Authorization: `Bearer ${options.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'renovate-dashboard',
      },
      options.fetch,
    );
  }

  async whoami(): Promise<string> {
    return (await this.api.get<{ login: string }>('/user')).login;
  }

  async listRepos(): Promise<ForgeRepo[]> {
    const repos: ForgeRepo[] = [];
    for (let page = 1; ; page++) {
      const batch = await this.api.get<RawRepo[]>('/user/repos', {
        per_page: 100,
        page,
        affiliation: this.affiliation,
        sort: 'full_name',
      });
      repos.push(...batch.map(toRepo));
      if (batch.length < 100) return repos;
    }
  }

  async getRepo(fullName: string): Promise<ForgeRepo> {
    return toRepo(await this.api.get<RawRepo>(`/repos/${encodePath(fullName)}`));
  }

  async findConfigFiles(repos: ForgeRepo[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const files = CONFIG_FILES.map(
      (path, i) => `f${i}: object(expression: ${JSON.stringify(`HEAD:${path}`)}) { __typename }`,
    );
    for (const batch of chunk(repos, CONFIG_BATCH)) {
      const data = await this.graphql<Record<string, RepoNode>>(
        `query { ${batch.map((repo, i) => `r${i}: ${repositoryField(repo.fullName)} { ${files.join(' ')} }`).join('\n')} }`,
      );
      batch.forEach((repo, i) => {
        const node = data[`r${i}`];
        const index = CONFIG_FILES.findIndex((_path, f) => node?.[`f${f}`]?.__typename === 'Blob');
        if (index >= 0) found.set(repo.fullName, CONFIG_FILES[index]!);
      });
    }
    return found;
  }

  async getRepoDetails(repos: ForgeRepo[], options: DetailOptions): Promise<Map<string, RepoDetails | Error>> {
    const details = new Map<string, RepoDetails | Error>();
    for (const batch of chunk(repos, DETAIL_BATCH)) {
      try {
        for (const [name, value] of await this.detailBatch(batch, options)) details.set(name, value);
      } catch (error) {
        for (const repo of batch) details.set(repo.fullName, asError(error));
      }
    }
    return details;
  }

  /**
   * Two queries per batch: a light one to find the dashboard issue and the
   * Renovate PRs, then one for the bodies of just those.
   */
  private async detailBatch(repos: ForgeRepo[], options: DetailOptions): Promise<Map<string, RepoDetails | Error>> {
    const overview = await this.graphql<Record<string, OverviewNode | null>>(
      `query { ${repos
        .map(
          (repo, i) => `r${i}: ${repositoryField(repo.fullName)} {
            issues(first: 100, states: OPEN, orderBy: { field: UPDATED_AT, direction: DESC }) {
              totalCount nodes { number title }
            }
            pullRequests(first: 100, states: OPEN, orderBy: { field: CREATED_AT, direction: DESC }) {
              nodes {
                number title url headRefName isDraft createdAt author { login }
                commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
              }
            }
          }`,
        )
        .join('\n')} }`,
    );

    const picks = await Promise.all(
      repos.map(async (repo, i) => {
        const node = overview[`r${i}`];
        if (!node) return { repo, error: new Error('repository not readable with this token') };
        let issueNumber = pickDashboard(node.issues.nodes, options.dashboardTitle)?.number;
        if (issueNumber === undefined && node.issues.totalCount > node.issues.nodes.length) {
          issueNumber = await this.searchDashboard(repo.fullName, options.dashboardTitle);
        }
        const prs = node.pullRequests.nodes.filter((pr) => pr.headRefName.startsWith(options.branchPrefix));
        return { repo, issueNumber, prs };
      }),
    );

    const wanted = picks.filter((pick) => !pick.error && (pick.issueNumber !== undefined || pick.prs!.length > 0));
    const bodies =
      wanted.length === 0
        ? {}
        : await this.graphql<Record<string, BodyNode>>(
            `query { ${wanted
              .map((pick) => {
                const fields = [
                  ...(pick.issueNumber !== undefined
                    ? [`issue: issue(number: ${pick.issueNumber}) { number title body url }`]
                    : []),
                  ...pick.prs!.map((pr) => `p${pr.number}: pullRequest(number: ${pr.number}) { number body }`),
                ];
                return `r${repos.indexOf(pick.repo)}: ${repositoryField(pick.repo.fullName)} { ${fields.join(' ')} }`;
              })
              .join('\n')} }`,
          );

    const result = new Map<string, RepoDetails | Error>();
    for (const pick of picks) {
      if (pick.error) {
        result.set(pick.repo.fullName, pick.error);
        continue;
      }
      const node = bodies[`r${repos.indexOf(pick.repo)}`];
      const issue = node?.issue;
      const pullRequests: ForgePullRequest[] = pick.prs!.map((pr) => ({
        number: pr.number,
        title: pr.title,
        body: node?.[`p${pr.number}`]?.body ?? '',
        url: pr.url,
        branch: pr.headRefName,
        draft: pr.isDraft,
        ci: rollupState(pr.commits.nodes[0]?.commit.statusCheckRollup?.state),
        createdAt: pr.createdAt,
        author: pr.author?.login,
      }));
      result.set(pick.repo.fullName, {
        dashboard: issue
          ? { number: issue.number, title: issue.title ?? '', body: issue.body, url: issue.url ?? '' }
          : null,
        pullRequests,
      });
    }
    return result;
  }

  /** For repositories with more open issues than one page: ask the search index instead. */
  private async searchDashboard(repo: string, title: string): Promise<number | undefined> {
    const result = await this.api.get<{ items: { number: number; title: string }[] }>('/search/issues', {
      q: `repo:${repo} is:issue is:open in:title "${title.replace(/"/g, '')}"`,
      per_page: 20,
    });
    return result.items.find((issue) => issue.title === title)?.number;
  }

  async getIssue(repo: string, number: number): Promise<ForgeIssue> {
    return toIssue(await this.api.get<RawIssue>(`/repos/${encodePath(repo)}/issues/${number}`));
  }

  async updateIssueBody(repo: string, issue: ForgeIssue, body: string): Promise<ForgeIssue> {
    // GitHub has no optimistic locking for issue bodies; the caller re-reads right before this.
    const response = await this.api.request<RawIssue>(`/repos/${encodePath(repo)}/issues/${issue.number}`, {
      method: 'PATCH',
      body: { body },
    });
    return toIssue(response.data);
  }

  async dispatchWorkflow(repo: string, workflow: string, ref: string): Promise<DispatchResult> {
    const path = `/repos/${encodePath(repo)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
    type Details = { workflow_run_id?: number; html_url?: string } | undefined;
    let data: Details;
    try {
      data = (await this.api.request<Details>(path, { method: 'POST', body: { ref, return_run_details: true } })).data;
    } catch (error) {
      // Older GitHub Enterprise Server releases reject the unknown field.
      if (!(error instanceof HttpError) || error.status !== 422) throw error;
      data = (await this.api.request<Details>(path, { method: 'POST', body: { ref } })).data;
    }
    return { runId: data?.workflow_run_id, url: data?.html_url };
  }

  async latestWorkflowRun(repo: string, workflow: string): Promise<WorkflowRunInfo | null> {
    const data = await this.api.get<{ workflow_runs: RawWorkflowRun[] }>(
      `/repos/${encodePath(repo)}/actions/workflows/${encodeURIComponent(workflow)}/runs`,
      { per_page: 1 },
    );
    return data.workflow_runs[0] ? runInfo(data.workflow_runs[0]) : null;
  }

  async getWorkflowRun(repo: string, runId: number): Promise<WorkflowRunInfo | null> {
    return runInfo(await this.api.get<RawWorkflowRun>(`/repos/${encodePath(repo)}/actions/runs/${runId}`));
  }

  private async graphql<T>(query: string): Promise<T> {
    const response = await this.api.request<GraphQLResponse<T>>(this.graphqlUrl, { method: 'POST', body: { query } });
    const { data, errors } = response.data;
    // Partial failures are expected: a repository the token cannot read (not found,
    // or behind an organisation's SSO) comes back as null next to an error entry,
    // and callers handle null per repository. No data at all is a real failure.
    if (!data) throw new Error(`GitHub GraphQL: ${errors?.map((e) => e.message).join('; ') || 'no data'}`);
    return data;
  }
}

function repositoryField(fullName: string): string {
  const [owner, ...rest] = fullName.split('/');
  return `repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(rest.join('/'))})`;
}

function toRepo(raw: RawRepo): ForgeRepo {
  return {
    fullName: raw.full_name,
    url: raw.html_url,
    defaultBranch: raw.default_branch,
    archived: raw.archived,
    issuesEnabled: raw.has_issues,
  };
}

function toIssue(raw: RawIssue): ForgeIssue {
  return { number: raw.number, title: raw.title, body: raw.body ?? '', url: raw.html_url };
}

function rollupState(state: string | undefined): CiState {
  switch (state) {
    case 'SUCCESS':
      return 'success';
    case 'FAILURE':
    case 'ERROR':
      return 'failure';
    case 'PENDING':
    case 'EXPECTED':
      return 'pending';
    default:
      return 'none';
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
