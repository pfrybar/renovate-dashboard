// An in-memory forge for DEMO=1 and for tests. It behaves like a forge with
// Renovate attached: dashboards are rendered in Renovate's own markdown format,
// and a dispatched workflow "runs Renovate", turning ticked updates into open PRs.

import type { CiState, ForgeKind, WorkflowRunInfo } from '../../../shared/types.js';
import {
  ConflictError,
  type DetailOptions,
  type DispatchResult,
  type Forge,
  type ForgeIssue,
  type ForgePullRequest,
  type ForgeRepo,
  type RepoDetails,
} from './types.js';

type Stage = 'needs-approval' | 'not-scheduled' | 'rate-limited' | 'error' | 'pending-checks' | 'open';

interface Change {
  dep: string;
  from: string;
  to: string;
}

export interface DemoUpdate {
  branch: string;
  title: string;
  stage: Stage;
  changes: Change[];
  ci?: CiState;
}

interface DemoRepo {
  name: string;
  manager: string;
  file: string;
  issues?: boolean;
  config?: string | null;
  updates: DemoUpdate[];
  /** Dependencies with nothing to update, to fill out "Detected Dependencies". */
  current?: [dep: string, version: string][];
}

interface LiveUpdate extends DemoUpdate {
  checked: boolean;
  prNumber?: number;
}

interface LiveRepo extends DemoRepo {
  repo: ForgeRepo;
  issueNumber: number;
  contentVersion: number;
  nextNumber: number;
  updates: LiveUpdate[];
  /** Ticks made through the API, kept so the body round-trips exactly. */
  body: string;
}

const SECTIONS: { stage: Stage; marker: string; heading: string; intro: string }[] = [
  {
    stage: 'needs-approval',
    marker: 'approve',
    heading: 'Pending Approval',
    intro: 'The following branches are pending approval. To create them, click on a checkbox below.',
  },
  {
    stage: 'not-scheduled',
    marker: 'unschedule',
    heading: 'Awaiting Schedule',
    intro: 'The following updates are awaiting their schedule. To get an update now, click on a checkbox below.',
  },
  {
    stage: 'rate-limited',
    marker: 'unlimit',
    heading: 'Rate-Limited',
    intro: 'The following updates are currently rate-limited. To force their creation now, click on a checkbox below.',
  },
  {
    stage: 'error',
    marker: 'retry',
    heading: 'Errored',
    intro:
      'The following updates encountered an error and will be retried. To force a retry now, click on a checkbox below.',
  },
  {
    stage: 'pending-checks',
    marker: 'unpend',
    heading: 'Pending Status Checks',
    intro: 'The following updates await pending status checks. To force their creation now, click on a checkbox below.',
  },
  {
    stage: 'open',
    marker: 'rebase',
    heading: 'Open',
    intro: 'The following updates have all been created. To force a retry/rebase of any, click on a checkbox below.',
  },
];

export class DemoForge implements Forge {
  readonly webUrl: string;
  private readonly repos = new Map<string, LiveRepo>();
  private run: { id: number; startedAt: number } | undefined;
  private runCount = 0;

  constructor(
    readonly kind: ForgeKind,
    readonly label: string,
    repos: DemoRepo[],
    private readonly options: { runMs?: number; now?: () => number } = {},
  ) {
    this.webUrl = kind === 'github' ? 'https://github.example' : 'https://gitea.example';
    for (const [index, seed] of repos.entries()) {
      let nextNumber = 10 + index * 7;
      const live: LiveRepo = {
        ...seed,
        repo: {
          fullName: seed.name,
          url: `${this.webUrl}/${seed.name}`,
          defaultBranch: 'main',
          archived: false,
          issuesEnabled: seed.issues ?? true,
        },
        issueNumber: 1,
        contentVersion: 1,
        nextNumber: 0,
        updates: seed.updates.map((update) => ({
          ...update,
          checked: false,
          prNumber: update.stage === 'open' ? nextNumber++ : undefined,
        })),
        body: '',
      };
      live.nextNumber = nextNumber;
      live.body = this.render(live);
      this.repos.set(seed.name, live);
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  async whoami(): Promise<string> {
    return 'demo';
  }

  async listRepos(): Promise<ForgeRepo[]> {
    return [...this.repos.values()].map((live) => live.repo);
  }

  async getRepo(fullName: string): Promise<ForgeRepo> {
    return this.live(fullName).repo;
  }

  async findConfigFiles(repos: ForgeRepo[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const repo of repos) {
      const config = this.live(repo.fullName).config;
      if (config !== null) found.set(repo.fullName, config ?? 'renovate.json');
    }
    return found;
  }

  async getRepoDetails(repos: ForgeRepo[], options: DetailOptions): Promise<Map<string, RepoDetails | Error>> {
    this.settle();
    const details = new Map<string, RepoDetails | Error>();
    for (const repo of repos) {
      const live = this.live(repo.fullName);
      details.set(repo.fullName, {
        dashboard: live.repo.issuesEnabled ? this.issue(live, options.dashboardTitle) : null,
        pullRequests: live.updates
          .filter((update) => update.prNumber !== undefined && update.branch.startsWith(options.branchPrefix))
          .map((update) => this.pullRequest(live, update)),
      });
    }
    return details;
  }

  async getIssue(repo: string, number: number): Promise<ForgeIssue> {
    this.settle();
    const live = this.live(repo);
    if (number !== live.issueNumber) throw new Error(`issue #${number} not found`);
    return this.issue(live);
  }

  async updateIssueBody(repo: string, issue: ForgeIssue, body: string): Promise<ForgeIssue> {
    const live = this.live(repo);
    if (issue.contentVersion !== undefined && issue.contentVersion !== live.contentVersion) {
      throw new ConflictError('issue changed since it was read');
    }
    live.body = body;
    live.contentVersion++;
    // Mirror what Renovate reads back: a lowercase x directly before the marker.
    for (const update of live.updates) {
      const section = SECTIONS.find((candidate) => candidate.stage === update.stage)!;
      update.checked = body.includes(` - [x] <!-- ${section.marker}-branch=${update.branch} -->`);
    }
    return this.issue(live);
  }

  async dispatchWorkflow(_repo: string, _workflow: string, _ref: string): Promise<DispatchResult> {
    this.settle();
    this.run = { id: ++this.runCount, startedAt: this.now() };
    return { runId: this.run.id, url: `${this.webUrl}/demo/renovate-runner/actions/runs/${this.run.id}` };
  }

  async latestWorkflowRun(): Promise<WorkflowRunInfo | null> {
    return this.run ? this.runInfo(this.run) : null;
  }

  async getWorkflowRun(_repo: string, runId: number): Promise<WorkflowRunInfo | null> {
    return this.run?.id === runId ? this.runInfo(this.run) : null;
  }

  /** Lets the other demo forge share one "Renovate run", as a single runner covers both forges. */
  completeRun(): void {
    for (const live of this.repos.values()) {
      for (const update of live.updates) {
        if (update.checked && update.stage !== 'open') {
          update.stage = 'open';
          update.prNumber = live.nextNumber++;
          update.ci = 'pending';
        }
        update.checked = false;
      }
      live.body = this.render(live);
      live.contentVersion++;
    }
  }

  /** Other demo forges whose updates this forge's runner also processes. */
  readonly alsoRuns: DemoForge[] = [];
  private applied = 0;

  private settle(): void {
    if (!this.run || this.applied === this.run.id) return;
    if (this.now() - this.run.startedAt < (this.options.runMs ?? 8_000)) return;
    this.applied = this.run.id;
    for (const forge of [this, ...this.alsoRuns]) forge.completeRun();
  }

  private runInfo(run: { id: number; startedAt: number }): WorkflowRunInfo {
    const runMs = this.options.runMs ?? 8_000;
    const done = this.now() - run.startedAt >= runMs;
    this.settle();
    return {
      id: run.id,
      state: done ? 'success' : 'running',
      url: `${this.webUrl}/demo/renovate-runner/actions/runs/${run.id}`,
      event: 'workflow_dispatch',
      startedAt: new Date(run.startedAt).toISOString(),
      finishedAt: done ? new Date(run.startedAt + runMs).toISOString() : undefined,
    };
  }

  private live(fullName: string): LiveRepo {
    const live = this.repos.get(fullName);
    if (!live) throw new Error(`repository ${fullName} not found`);
    return live;
  }

  private issue(live: LiveRepo, title = 'Dependency Dashboard'): ForgeIssue {
    return {
      number: live.issueNumber,
      title,
      body: live.body,
      url: `${live.repo.url}/issues/${live.issueNumber}`,
      contentVersion: this.kind === 'gitea' ? live.contentVersion : undefined,
    };
  }

  private pullRequest(live: LiveRepo, update: LiveUpdate): ForgePullRequest {
    const rows = update.changes.map(
      (change) =>
        `| [${change.dep}](https://example.com/${change.dep}) | \`${change.from}\` → \`${change.to}\` | ![age](https://example.com/age.svg) | ![confidence](https://example.com/confidence.svg) |`,
    );
    return {
      number: update.prNumber!,
      title: update.title,
      body: [
        'This PR contains the following updates:',
        '',
        '| Package | Change | Age | Confidence |',
        '|---|---|---|---|',
        ...rows,
        '',
        '---',
        '',
        ' - [ ] <!-- rebase-check -->If you want to rebase/retry this PR, check this box',
      ].join('\n'),
      url: `${live.repo.url}/${this.kind === 'github' ? 'pull' : 'pulls'}/${update.prNumber}`,
      branch: update.branch,
      draft: false,
      ci: update.ci ?? 'success',
      createdAt: new Date(this.now() - (update.prNumber! % 9) * 86_400_000 - 3_600_000).toISOString(),
      author: 'renovate-bot',
    };
  }

  /** Renders the dashboard the way Renovate's dependency-dashboard.ts does. */
  private render(live: LiveRepo): string {
    const prLink = this.kind === 'github' ? '../pull/' : 'pulls/';
    let body =
      'This issue lists Renovate updates and detected dependencies. Read the [Dependency Dashboard](https://docs.renovatebot.com/key-concepts/dashboard/) docs to learn more.\n\n';

    for (const section of SECTIONS) {
      const updates = live.updates.filter((update) => update.stage === section.stage);
      if (updates.length === 0) continue;
      body += `## ${section.heading}\n\n${section.intro}\n\n`;
      for (const update of updates) {
        const deps = [...new Set(update.changes.map((change) => `\`${change.dep}\``))];
        const title = update.prNumber !== undefined ? `[${update.title}](${prLink}${update.prNumber})` : update.title;
        body += ` - [${update.checked ? 'x' : ' '}] <!-- ${section.marker}-branch=${update.branch} -->${title}`;
        body += deps.length > 1 ? ` (${deps.join(', ')})\n` : '\n';
      }
      if (updates.length > 1 && section.stage === 'needs-approval') {
        body += ' - [ ] <!-- approve-all-pending-prs -->🔐 **Create all pending approval PRs at once** 🔐\n';
      }
      body += '\n';
    }

    const changes = live.updates.flatMap((update) => update.changes);
    const lines = [
      ...changes.map((change) => ` - \`${change.dep} ${change.from}\` → [Updates: \`${change.to}\`]`),
      ...(live.current ?? []).map(([dep, version]) => ` - \`${dep} ${version}\``),
    ];
    body += '## Detected Dependencies\n\n';
    body += `<details><summary>${live.manager} (1)</summary>\n<blockquote>\n\n`;
    body += `<details><summary>${live.file} (${lines.length})</summary>\n\n${lines.join('\n')}\n\n</details>\n\n`;
    body += '</blockquote>\n</details>\n';
    return body;
  }
}

const single = (dep: string, from: string, to: string): Change[] => [{ dep, from, to }];

/** Two forges with a plausible mix of repositories, sharing one Renovate runner on Gitea. */
export function createDemoForges(options: { runMs?: number; now?: () => number } = {}): DemoForge[] {
  const gitea = new DemoForge(
    'gitea',
    'Gitea',
    [
      {
        name: 'demo/home-infra',
        manager: 'flux',
        file: 'clusters/home/apps.yaml',
        updates: [
          {
            branch: 'renovate/grafana-13.x',
            title: 'Update dependency grafana to v13',
            stage: 'needs-approval',
            changes: single('grafana', '12.3.1', '13.0.2'),
          },
          {
            branch: 'renovate/postgres-19.x',
            title: 'Update postgres Docker tag to v19',
            stage: 'needs-approval',
            changes: single('postgres', '18.1', '19.0'),
          },
          {
            branch: 'renovate/fluxcd-flux2-2.x',
            title: 'Update dependency fluxcd/flux2 to v2.11.0',
            stage: 'not-scheduled',
            changes: single('fluxcd/flux2', '2.10.3', '2.11.0'),
          },
          {
            branch: 'renovate/cert-manager-1.x',
            title: 'Update Helm release cert-manager to v1.21.2',
            stage: 'rate-limited',
            changes: single('cert-manager', '1.21.0', '1.21.2'),
          },
          {
            branch: 'renovate/traefik-4.x',
            title: 'Update Helm release traefik to v4',
            stage: 'open',
            ci: 'success',
            changes: single('traefik', '3.6.4', '4.0.1'),
          },
          {
            branch: 'renovate/kube-prometheus-stack-82.x',
            title: 'Update Helm release kube-prometheus-stack to v82.4.0',
            stage: 'open',
            ci: 'failure',
            changes: single('kube-prometheus-stack', '82.1.1', '82.4.0'),
          },
        ],
        current: [
          ['external-dns', '1.19.0'],
          ['longhorn', '1.11.2'],
        ],
      },
      {
        name: 'demo/unifi-as-code',
        manager: 'terraform',
        file: 'versions.tf',
        updates: [
          {
            branch: 'renovate/unifi-0.x',
            title: 'Update Terraform unifi to v0.52.0',
            stage: 'needs-approval',
            changes: single('unifi', '0.48.1', '0.52.0'),
          },
          {
            branch: 'renovate/terraform-1.x',
            title: 'Update dependency hashicorp/terraform to v1.15.3',
            stage: 'error',
            changes: single('hashicorp/terraform', '1.15.1', '1.15.3'),
          },
        ],
      },
      {
        name: 'demo/renovate-runner',
        manager: 'github-actions',
        file: '.gitea/workflows/renovate.yml',
        updates: [
          {
            branch: 'renovate/renovate-43.x',
            title: 'Update ghcr.io/renovatebot/renovate Docker tag to v43.12.0',
            stage: 'open',
            ci: 'pending',
            changes: single('ghcr.io/renovatebot/renovate', '43.9.2', '43.12.0'),
          },
        ],
      },
      { name: 'demo/notes', manager: 'npm', file: 'package.json', config: null, updates: [] },
    ],
    options,
  );

  const github = new DemoForge(
    'github',
    'GitHub',
    [
      {
        name: 'demo/snowpilot',
        manager: 'gomod',
        file: 'go.mod',
        updates: [
          {
            branch: 'renovate/go-1.x',
            title: 'Update dependency go to v1.27.2',
            stage: 'needs-approval',
            changes: single('go', '1.27.1', '1.27.2'),
          },
          {
            branch: 'renovate/aws-sdk-go-v2-monorepo',
            title: 'Update aws-sdk-go-v2 monorepo',
            stage: 'needs-approval',
            changes: [
              { dep: 'github.com/aws/aws-sdk-go-v2', from: 'v1.41.0', to: 'v1.43.1' },
              { dep: 'github.com/aws/aws-sdk-go-v2/config', from: 'v1.32.2', to: 'v1.33.0' },
              { dep: 'github.com/aws/aws-sdk-go-v2/service/s3', from: 'v1.93.0', to: 'v1.95.2' },
            ],
          },
          {
            branch: 'renovate/golang.org-x-crypto-0.x',
            title: 'Update module golang.org/x/crypto to v0.49.0 [SECURITY]',
            stage: 'open',
            ci: 'success',
            changes: single('golang.org/x/crypto', 'v0.47.0', 'v0.49.0'),
          },
        ],
        current: [['github.com/spf13/cobra', 'v1.10.2']],
      },
      {
        name: 'demo/workbench',
        manager: 'dockerfile',
        file: 'Dockerfile',
        updates: [
          {
            branch: 'renovate/node-26.x',
            title: 'Update dependency node to v26',
            stage: 'needs-approval',
            changes: single('node', '24.11.0', '26.1.0'),
          },
          {
            branch: 'renovate/ubuntu-26.x',
            title: 'Update ubuntu Docker tag to v26',
            stage: 'pending-checks',
            changes: single('ubuntu', '24.04', '26.04'),
          },
          {
            branch: 'renovate/actions-checkout-7.x',
            title: 'Update actions/checkout action to v7.0.1',
            stage: 'open',
            ci: 'success',
            changes: single('actions/checkout', 'v7.0.0', 'v7.0.1'),
          },
        ],
      },
      { name: 'demo/dotfiles', manager: 'mise', file: 'config.toml', issues: false, updates: [] },
      { name: 'demo/scratch', manager: 'npm', file: 'package.json', config: null, updates: [] },
    ],
    options,
  );

  gitea.alsoRuns.push(github);
  return [gitea, github];
}
