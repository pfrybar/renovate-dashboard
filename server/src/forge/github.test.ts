import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StatusResponse, fakeFetch, type Handler } from '../testing/fetch.js';
import { GitHubForge } from './github.js';
import type { ForgeRepo } from './types.js';

const repo = (fullName: string): ForgeRepo => ({
  fullName,
  url: `https://github.com/${fullName}`,
  defaultBranch: 'main',
  archived: false,
  issuesEnabled: true,
});

function forge(handler: Handler, apiUrl?: string) {
  const fake = fakeFetch(handler);
  return { forge: new GitHubForge({ token: 'secret', apiUrl, fetch: fake.fetch }), ...fake };
}

test('lists repositories page by page with the configured affiliation', async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({
    full_name: `me/r${i}`,
    html_url: 'u',
    default_branch: 'main',
    archived: false,
    has_issues: true,
  }));
  const { forge: github, requests } = forge((request) =>
    request.url.searchParams.get('page') === '1' ? full : [{ ...full[0], full_name: 'me/last', has_issues: false }],
  );
  const repos = await github.listRepos();
  assert.equal(repos.length, 101);
  assert.equal(repos[100]!.issuesEnabled, false);
  assert.equal(requests[0]!.url.searchParams.get('affiliation'), 'owner,organization_member');
  assert.equal(requests[0]!.headers.Authorization, 'Bearer secret');
});

test('finds config files with one GraphQL query for many repositories', async () => {
  const { forge: github, requests } = forge((request) => {
    assert.equal(request.url.toString(), 'https://api.github.com/graphql');
    assert.match(request.body.query, /r0: repository\(owner: "me", name: "a"\)/);
    assert.match(request.body.query, /object\(expression: "HEAD:\.github\/renovate\.json5"\)/);
    return {
      data: {
        r0: { f0: null, f5: { __typename: 'Blob' }, f12: { __typename: 'Blob' } },
        r1: { f0: { __typename: 'Tree' } },
        r2: null,
      },
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
    };
  });
  const found = await github.findConfigFiles([repo('me/a'), repo('me/b'), repo('me/gone')]);
  assert.deepEqual([...found], [['me/a', '.github/renovate.json5']]);
  assert.equal(requests.length, 1);
});

test('reads dashboards and Renovate pull requests in two queries', async () => {
  let call = 0;
  const { forge: github } = forge((request) => {
    call++;
    if (call === 1) {
      return {
        data: {
          r0: {
            issues: {
              totalCount: 2,
              nodes: [
                { number: 4, title: 'Bug' },
                { number: 9, title: 'Dependency Dashboard' },
              ],
            },
            pullRequests: {
              nodes: [
                {
                  number: 12,
                  title: 'Update x to v2',
                  url: 'p12',
                  headRefName: 'renovate/x-2.x',
                  isDraft: false,
                  createdAt: '2026-12-01T00:00:00Z',
                  author: { login: 'renovate' },
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
                },
                {
                  number: 13,
                  title: 'Feature',
                  url: 'p13',
                  headRefName: 'feature',
                  isDraft: true,
                  createdAt: '',
                  author: null,
                  commits: { nodes: [] },
                },
              ],
            },
          },
          r1: { issues: { totalCount: 0, nodes: [] }, pullRequests: { nodes: [] } },
        },
      };
    }
    assert.match(request.body.query, /issue: issue\(number: 9\)/);
    assert.match(request.body.query, /p12: pullRequest\(number: 12\)/);
    assert.doesNotMatch(request.body.query, /number: 13/);
    assert.doesNotMatch(request.body.query, /r1:/);
    return {
      data: {
        r0: {
          issue: { number: 9, title: 'Dependency Dashboard', body: 'dash', url: 'i9' },
          p12: { number: 12, body: 'pr body' },
        },
      },
    };
  });
  const details = await github.getRepoDetails([repo('me/a'), repo('me/b')], {
    dashboardTitle: 'Dependency Dashboard',
    branchPrefix: 'renovate/',
  });
  assert.deepEqual(details.get('me/a'), {
    dashboard: { number: 9, title: 'Dependency Dashboard', body: 'dash', url: 'i9' },
    pullRequests: [
      {
        number: 12,
        title: 'Update x to v2',
        body: 'pr body',
        url: 'p12',
        branch: 'renovate/x-2.x',
        draft: false,
        ci: 'pending',
        createdAt: '2026-12-01T00:00:00Z',
        author: 'renovate',
      },
    ],
  });
  assert.deepEqual(details.get('me/b'), { dashboard: null, pullRequests: [] });
  assert.equal(call, 2);
});

test('a failed batch is reported per repository instead of failing everything', async () => {
  const { forge: github } = forge(() => ({ data: null, errors: [{ message: 'rate limited' }] }));
  const details = await github.getRepoDetails([repo('me/a')], {
    dashboardTitle: 'Dependency Dashboard',
    branchPrefix: 'renovate/',
  });
  assert.match((details.get('me/a') as Error).message, /rate limited/);
});

test('updates an issue body with PATCH', async () => {
  const { forge: github, requests } = forge((request) => ({
    number: 9,
    title: 'Dependency Dashboard',
    body: request.body.body,
    html_url: 'i9',
  }));
  const updated = await github.updateIssueBody('me/a', { number: 9, title: '', body: 'old', url: '' }, 'new');
  assert.deepEqual(
    [requests[0]!.method, requests[0]!.path, requests[0]!.body],
    ['PATCH', '/repos/me/a/issues/9', { body: 'new' }],
  );
  assert.equal(updated.body, 'new');
});

test('dispatch asks for run details and retries without them on 422', async () => {
  const { forge: github, requests } = forge((request) =>
    request.body.return_run_details ? { workflow_run_id: 5, html_url: 'run5' } : new StatusResponse(204),
  );
  assert.deepEqual(await github.dispatchWorkflow('me/runner', 'renovate.yml', 'main'), { runId: 5, url: 'run5' });
  assert.equal(requests[0]!.path, '/repos/me/runner/actions/workflows/renovate.yml/dispatches');

  const { forge: older, requests: olderRequests } = forge((request) =>
    request.body.return_run_details ? new StatusResponse(422, { message: 'Invalid request' }) : new StatusResponse(204),
  );
  assert.deepEqual(await older.dispatchWorkflow('me/runner', 'renovate.yml', 'main'), {
    runId: undefined,
    url: undefined,
  });
  assert.equal(olderRequests.length, 2);
});

test('derives web and GraphQL URLs for GitHub Enterprise Server', async () => {
  const { forge: ghes, requests } = forge(() => ({ data: {} }), 'https://ghe.example.com/api/v3/');
  assert.equal(ghes.webUrl, 'https://ghe.example.com');
  await ghes.findConfigFiles([repo('me/a')]);
  assert.equal(requests[0]!.url.toString(), 'https://ghe.example.com/api/graphql');
});
