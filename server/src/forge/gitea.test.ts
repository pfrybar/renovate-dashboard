import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StatusResponse, fakeFetch, type Handler } from '../testing/fetch.js';
import { GiteaForge, versionAtLeast } from './gitea.js';
import { ConflictError, type ForgeRepo } from './types.js';

const repo = (fullName: string, issuesEnabled = true): ForgeRepo => ({
  fullName,
  url: `https://git.example.com/${fullName}`,
  defaultBranch: 'main',
  archived: false,
  issuesEnabled,
});

function forge(handler: Handler) {
  const fake = fakeFetch(handler);
  return { forge: new GiteaForge({ url: 'https://git.example.com/', token: 'secret', fetch: fake.fetch }), ...fake };
}

const rawRepo = (name: string, extra: object = {}) => ({
  full_name: name,
  html_url: `https://git.example.com/${name}`,
  default_branch: 'main',
  archived: false,
  has_issues: true,
  ...extra,
});

test('sends the token and follows pages until the total is reached', async () => {
  const pages: Record<string, unknown[]> = {
    '1': [rawRepo('me/a'), rawRepo('me/b')],
    '2': [rawRepo('me/empty', { empty: true }), rawRepo('org/c', { external_tracker: {} })],
  };
  const { forge: gitea, requests } = forge((request) => {
    if (request.path !== '/api/v1/user/repos') return undefined;
    return new StatusResponse(200, pages[request.url.searchParams.get('page')!] ?? [], { 'x-total-count': '4' });
  });
  const repos = await gitea.listRepos();
  assert.deepEqual(
    repos.map((r) => [r.fullName, r.issuesEnabled]),
    [
      ['me/a', true],
      ['me/b', true],
      ['org/c', false],
    ],
  );
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.headers.Authorization, 'token secret');
  assert.equal(gitea.webUrl, 'https://git.example.com');
});

test('finds config files with one multi-file read per repository', async () => {
  const { forge: gitea, requests } = forge((request) => {
    if (request.path === '/api/v1/version') return { version: '28.4.0' };
    if (request.path === '/api/v1/repos/me/a/file-contents') {
      assert.equal(request.method, 'POST');
      assert.ok(request.body.files.includes('.github/renovate.json5'));
      return request.body.files.map((path: string) => (path === '.github/renovate.json5' ? { path } : null));
    }
    if (request.path === '/api/v1/repos/me/b/file-contents') return request.body.files.map(() => null);
    return undefined; // me/c: 404
  });
  const found = await gitea.findConfigFiles([repo('me/a'), repo('me/b'), repo('me/c')]);
  assert.deepEqual([...found], [['me/a', '.github/renovate.json5']]);
  assert.equal(requests.filter((r) => r.path === '/api/v1/version').length, 1);
});

test('lists directories instead on Gitea older than 1.24', async () => {
  const { forge: gitea } = forge((request) => {
    if (request.path === '/api/v1/version') return { version: '1.22.6' };
    if (request.path === '/api/v1/repos/me/a/contents') return [{ path: 'README.md' }, { path: '.gitea' }];
    if (request.path === '/api/v1/repos/me/a/contents/.gitea') return [{ path: '.gitea/renovate.json' }];
    return undefined;
  });
  assert.deepEqual([...(await gitea.findConfigFiles([repo('me/a')]))], [['me/a', '.gitea/renovate.json']]);
});

test('reads the dashboard issue and Renovate pull requests with their CI state', async () => {
  const { forge: gitea, requests } = forge((request) => {
    switch (request.path) {
      case '/api/v1/repos/me/a/issues':
        assert.equal(request.url.searchParams.get('type'), 'issues');
        return [
          { number: 3, title: 'About the Dependency Dashboard', body: 'chatter', html_url: 'u3' },
          { number: 5, title: 'Dependency Dashboard', body: 'the body', html_url: 'u5', content_version: 9 },
        ];
      case '/api/v1/repos/me/a/pulls':
        return [
          {
            number: 7,
            title: 'Update x to v2',
            body: 'pr body',
            html_url: 'u7',
            head: { ref: 'renovate/x-2.x', sha: 'abc' },
            user: { login: 'bot' },
          },
          { number: 8, title: 'Human work', body: '', html_url: 'u8', head: { ref: 'feature/y', sha: 'def' } },
        ];
      case '/api/v1/repos/me/a/commits/abc/status':
        return { state: 'failure', total_count: 2 };
      default:
        return undefined;
    }
  });
  const details = (
    await gitea.getRepoDetails([repo('me/a')], { dashboardTitle: 'Dependency Dashboard', branchPrefix: 'renovate/' })
  ).get('me/a');
  assert.ok(details && !(details instanceof Error));
  assert.deepEqual(details.dashboard, {
    number: 5,
    title: 'Dependency Dashboard',
    body: 'the body',
    url: 'u5',
    contentVersion: 9,
  });
  assert.equal(details.pullRequests.length, 1);
  assert.deepEqual(
    [
      details.pullRequests[0]!.number,
      details.pullRequests[0]!.branch,
      details.pullRequests[0]!.ci,
      details.pullRequests[0]!.author,
    ],
    [7, 'renovate/x-2.x', 'failure', 'bot'],
  );
  assert.equal(
    requests.some((r) => r.path.includes('/commits/def/')),
    false,
  );
});

test('skips the issue lookup when issues are disabled and reports per-repository failures', async () => {
  const { forge: gitea, requests } = forge((request) => {
    if (request.path === '/api/v1/repos/me/a/pulls') return [];
    if (request.path === '/api/v1/repos/me/b/pulls') return new StatusResponse(500, { message: 'boom' });
    return [];
  });
  const details = await gitea.getRepoDetails([repo('me/a', false), repo('me/b')], {
    dashboardTitle: 'Dependency Dashboard',
    branchPrefix: 'renovate/',
  });
  assert.deepEqual(details.get('me/a'), { dashboard: null, pullRequests: [] });
  assert.match((details.get('me/b') as Error).message, /500.*boom/);
  assert.equal(
    requests.some((r) => r.path === '/api/v1/repos/me/a/issues'),
    false,
  );
});

test('writes the body with content_version and turns 409 into ConflictError', async () => {
  let conflict = false;
  const { forge: gitea, requests } = forge((request) => {
    if (request.method !== 'PATCH') return undefined;
    if (conflict) return new StatusResponse(409, { message: 'content version mismatch' });
    return { number: 5, title: 'Dependency Dashboard', body: request.body.body, html_url: 'u5', content_version: 10 };
  });
  const issue = { number: 5, title: 'Dependency Dashboard', body: 'old', url: 'u5', contentVersion: 9 };
  const updated = await gitea.updateIssueBody('me/a', issue, 'new');
  assert.deepEqual(requests[0]!.body, { body: 'new', content_version: 9 });
  assert.equal(requests[0]!.path, '/api/v1/repos/me/a/issues/5');
  assert.equal(updated.contentVersion, 10);

  conflict = true;
  await assert.rejects(gitea.updateIssueBody('me/a', issue, 'new'), ConflictError);
});

test('dispatches a workflow and returns the run details when Gitea provides them', async () => {
  const { forge: gitea, requests } = forge((request) => {
    if (request.url.searchParams.get('return_run_details') === 'true') {
      return { workflow_run_id: 42, html_url: 'https://git.example.com/infra/renovate/actions/runs/42' };
    }
    return undefined;
  });
  const result = await gitea.dispatchWorkflow('infra/renovate', 'renovate.yml', 'main');
  assert.deepEqual(result, { runId: 42, url: 'https://git.example.com/infra/renovate/actions/runs/42' });
  assert.equal(requests[0]!.path, '/api/v1/repos/infra/renovate/actions/workflows/renovate.yml/dispatches');
  assert.deepEqual(requests[0]!.body, { ref: 'main' });
});

test('dispatch without run details (204) still succeeds', async () => {
  const { forge: gitea } = forge(() => new StatusResponse(204));
  assert.deepEqual(await gitea.dispatchWorkflow('infra/renovate', 'renovate.yml', 'main'), {
    runId: undefined,
    url: undefined,
  });
});

test('reads the latest run, falling back to the repository list before 1.27', async () => {
  const run = {
    id: 9,
    status: 'completed',
    conclusion: 'failure',
    html_url: 'r9',
    path: 'renovate.yml@refs/heads/main',
    started_at: '2026-12-01T10:00:00+01:00',
    completed_at: '2026-12-01T10:04:00+01:00',
  };
  const { forge: modern } = forge((request) =>
    request.path.endsWith('/workflows/renovate.yml/runs') ? { workflow_runs: [run] } : undefined,
  );
  assert.deepEqual(await modern.latestWorkflowRun('infra/renovate', 'renovate.yml'), {
    id: 9,
    state: 'failure',
    url: 'r9',
    event: undefined,
    startedAt: '2026-12-01T09:00:00.000Z',
    finishedAt: '2026-12-01T09:04:00.000Z',
  });

  const { forge: older } = forge((request) =>
    request.path.endsWith('/actions/runs')
      ? {
          workflow_runs: [
            { id: 11, status: 'in_progress', path: 'ci.yml@refs/heads/main' },
            { ...run, status: 'in_progress', conclusion: null },
          ],
        }
      : undefined,
  );
  const latest = await older.latestWorkflowRun('infra/renovate', 'renovate.yml');
  assert.deepEqual([latest?.id, latest?.state, latest?.finishedAt], [9, 'running', undefined]);
});

test('versionAtLeast understands the 1.x to 28.x jump and Forgejo suffixes', () => {
  assert.equal(versionAtLeast('1.24.0', 1, 24), true);
  assert.equal(versionAtLeast('1.23.8', 1, 24), false);
  assert.equal(versionAtLeast('28.4.0', 1, 24), true);
  assert.equal(versionAtLeast('1.27.0+dev-12-gabc', 1, 26), true);
  assert.equal(versionAtLeast('12.0.0+gitea-1.22.0', 1, 24), false);
  assert.equal(versionAtLeast('nonsense', 1, 24), false);
});
