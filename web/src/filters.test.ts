import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PendingUpdate, PullRequestItem } from '../../shared/types';
import { NO_FILTERS, applyFilters, groupByRepo, relativeTime, sortPending, typeBucket } from './filters';

const update = (over: Partial<PendingUpdate>): PendingUpdate => ({
  id: 'x',
  forge: 'gitea',
  repo: 'demo/home-infra',
  branch: 'renovate/x',
  title: 'Update dependency x to v2',
  section: 'pending-approval',
  queued: false,
  checkable: true,
  dashboardUrl: '',
  name: 'x',
  deps: [],
  updateType: 'major',
  security: false,
  ...over,
});

const ITEMS = [
  update({ id: 'a', name: 'grafana', updateType: 'major' }),
  update({ id: 'b', name: 'go', forge: 'github', repo: 'demo/snowpilot', updateType: 'patch' }),
  update({ id: 'c', name: 'ubuntu', updateType: 'digest', deps: ['ubuntu', 'debian'] }),
];

test('filters by forge, type and search words', () => {
  assert.deepEqual(
    applyFilters(ITEMS, NO_FILTERS).map((i) => i.id),
    ['a', 'b', 'c'],
  );
  assert.deepEqual(
    applyFilters(ITEMS, { ...NO_FILTERS, forge: 'github' }).map((i) => i.id),
    ['b'],
  );
  assert.deepEqual(
    applyFilters(ITEMS, { ...NO_FILTERS, type: 'other' }).map((i) => i.id),
    ['c'],
  );
  assert.deepEqual(
    applyFilters(ITEMS, { ...NO_FILTERS, query: 'HOME grafana' }).map((i) => i.id),
    ['a'],
  );
  assert.deepEqual(
    applyFilters(ITEMS, { ...NO_FILTERS, query: 'debian' }).map((i) => i.id),
    ['c'],
  );
});

test('buckets the less common update types under "other"', () => {
  assert.equal(typeBucket('minor'), 'minor');
  assert.equal(typeBucket('lockfile'), 'other');
});

test('sorts by status, then by repository and name', () => {
  const sorted = sortPending([
    update({ id: '1', section: 'errored', name: 'a' }),
    update({ id: '2', section: 'pending-approval', repo: 'z/z', name: 'a' }),
    update({ id: '3', section: 'pending-approval', repo: 'a/a', name: 'b' }),
    update({ id: '4', section: 'pending-approval', repo: 'a/a', name: 'a' }),
    update({ id: '5', section: 'pending-status-checks' }),
    update({ id: '6', section: 'awaiting-schedule' }),
    update({ id: '7', section: 'rate-limited' }),
  ]);
  assert.deepEqual(
    sorted.map((i) => i.id),
    ['6', '7', '5', '4', '3', '2', '1'],
  );
});

test('within a status, sorts by update type from smallest to largest', () => {
  const sorted = sortPending([
    update({ id: 'major', updateType: 'major' }),
    update({ id: 'unknown', updateType: 'other' }),
    update({ id: 'minor', updateType: 'minor' }),
    update({ id: 'patch-b', updateType: 'patch', name: 'b' }),
    update({ id: 'digest', updateType: 'digest' }),
    update({ id: 'patch-a', updateType: 'patch', name: 'a' }),
    // Status still comes first.
    update({ id: 'scheduled-major', updateType: 'major', section: 'awaiting-schedule' }),
  ]);
  assert.deepEqual(
    sorted.map((i) => i.id),
    ['scheduled-major', 'digest', 'patch-a', 'patch-b', 'minor', 'major', 'unknown'],
  );
});

test('formats relative times', () => {
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(relativeTime('2026-12-05T11:59:40Z', now), 'just now');
  assert.equal(relativeTime('2026-12-05T11:55:00Z', now), '5 min ago');
  assert.equal(relativeTime('2026-12-05T09:00:00Z', now), '3 h ago');
  assert.equal(relativeTime('2026-12-02T12:00:00Z', now), '3 d ago');
  assert.equal(relativeTime(undefined, now), '');
});

test('groups pending updates and pull requests by repository', () => {
  const pr = (over: Partial<PullRequestItem>): PullRequestItem => ({
    id: 'pr',
    forge: 'gitea',
    repo: 'demo/home-infra',
    number: 1,
    title: 't',
    branch: 'renovate/t',
    url: 'u',
    draft: false,
    ci: 'success',
    name: 't',
    deps: [],
    updateType: 'minor',
    security: false,
    ...over,
  });
  const groups = groupByRepo(
    [
      update({ id: 'late', section: 'errored' }),
      update({ id: 'first', section: 'pending-approval' }),
      update({ id: 'gh', forge: 'github', repo: 'demo/alpha' }),
    ],
    [
      pr({ id: 'p-major', updateType: 'major', name: 'a' }),
      pr({ id: 'p1' }),
      pr({ id: 'p-digest', updateType: 'digest', name: 'z' }),
      pr({ id: 'p2', forge: 'github', repo: 'demo/only-prs' }),
    ],
    [
      {
        forge: 'gitea',
        fullName: 'demo/home-infra',
        url: 'repo',
        dashboardUrl: 'dash',
        configFile: 'r',
        pending: 2,
        openPrs: 1,
      },
      { forge: 'github', fullName: 'demo/alpha', url: 'alpha', configFile: 'r', pending: 1, openPrs: 0 },
      { forge: 'github', fullName: 'demo/quiet', url: 'quiet', configFile: 'r', pending: 0, openPrs: 0 },
    ],
  );
  assert.deepEqual(
    groups.map((g) => [g.key, g.url, g.pending.map((i) => i.id), g.pullRequests.map((i) => i.id)]),
    [
      ['github:demo/alpha', 'alpha', ['gh'], []],
      ['gitea:demo/home-infra', 'dash', ['first', 'late'], ['p-digest', 'p1', 'p-major']],
      ['github:demo/only-prs', undefined, [], ['p2']],
    ],
  );
});
