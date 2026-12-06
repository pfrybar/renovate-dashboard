import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDashboard, setChecks } from './dashboard.js';

// Written to match the layout produced by Renovate's dependency-dashboard.ts.
const BODY = `This issue lists Renovate updates and detected dependencies. Read the [Dependency Dashboard](https://docs.renovatebot.com/key-concepts/dashboard/) docs to learn more.

## Repository Problems

Renovate tried to run on this repository, but found these problems.

 - WARN: Package lookup failures

## Pending Approval

The following branches are pending approval. To create them, click on a checkbox below.

 - [ ] <!-- approve-branch=renovate/grafana-13.x -->Update dependency grafana to v13
 - [x] <!-- approve-branch=renovate/react-monorepo -->Update react monorepo to v19 (\`react\`, \`react-dom\`)
 - [ ] <!-- approve-all-pending-prs -->🔐 **Create all pending approval PRs at once** 🔐

## Awaiting Schedule

The following updates are awaiting their schedule. To get an update now, click on a checkbox below.

 - [ ] <!-- unschedule-branch=renovate/flux-2.x -->Update dependency fluxcd/flux2 to v2.11.0

## Rate-Limited

The following updates are currently rate-limited. To force their creation now, click on a checkbox below.

 - [ ] <!-- unlimit-branch=renovate/cert-manager-1.x -->Update Helm release cert-manager to v1.21.2

## PR Edited (Blocked)

The following updates have been manually edited so Renovate will no longer make changes. To discard all commits and start over, click on a checkbox below.

 - [ ] <!-- rebase-branch=renovate/edited -->[Update dependency edited to v2](../pull/7)

## Open

The following updates have all been created. To force a retry/rebase of any, click on a checkbox below.

 - [ ] <!-- rebase-branch=renovate/traefik-4.x -->[Update Helm release traefik to v4](../pull/12)
 - [ ] <!-- rebase-branch=renovate/gitea-link -->[Update dependency (odd) name to v3](pulls/13) (\`a\`, \`b\`)
 - [ ] <!-- rebase-all-open-prs -->**Click on this checkbox to rebase all open PRs at once**

## Detected Dependencies

<details><summary>helm-values (1)</summary>
<blockquote>

<details><summary>apps/values.yaml (4)</summary>

 - \`grafana 12.3.1\` → [Updates: \`12.4.0\`, \`13.0.2\`]
 - \`ubuntu 24.04@sha256:abcdef\`
 - \`left-pad unknown version\`
 - \`lodash lock file @ 4.17.21\` → [Updates: \`4.18.0\`]

</details>

</blockquote>
</details>
`;

test('reads every update line with its section, marker and state', () => {
  const { items } = parseDashboard(BODY);
  assert.deepEqual(
    items.map((item) => [item.section, item.marker, item.branch, item.checked]),
    [
      ['pending-approval', 'approve', 'renovate/grafana-13.x', false],
      ['pending-approval', 'approve', 'renovate/react-monorepo', true],
      ['awaiting-schedule', 'unschedule', 'renovate/flux-2.x', false],
      ['rate-limited', 'unlimit', 'renovate/cert-manager-1.x', false],
      ['pr-edited', 'rebase', 'renovate/edited', false],
      ['open', 'rebase', 'renovate/traefik-4.x', false],
      ['open', 'rebase', 'renovate/gitea-link', false],
    ],
  );
});

test('separates the title from the PR link and the dependency list', () => {
  const { items } = parseDashboard(BODY);
  const byBranch = new Map(items.map((item) => [item.branch, item]));
  assert.deepEqual(byBranch.get('renovate/react-monorepo')!.deps, ['react', 'react-dom']);
  assert.equal(byBranch.get('renovate/react-monorepo')!.title, 'Update react monorepo to v19');
  assert.equal(byBranch.get('renovate/traefik-4.x')!.prNumber, 12);
  assert.equal(byBranch.get('renovate/traefik-4.x')!.title, 'Update Helm release traefik to v4');
  // Gitea rewrites ../pull/N to pulls/N; titles may contain parentheses.
  const gitea = byBranch.get('renovate/gitea-link')!;
  assert.equal(gitea.prNumber, 13);
  assert.equal(gitea.title, 'Update dependency (odd) name to v3');
  assert.deepEqual(gitea.deps, ['a', 'b']);
});

test('reads detected dependencies and repository problems', () => {
  const { detected, problems } = parseDashboard(BODY);
  assert.deepEqual(detected.get('grafana'), [{ name: 'grafana', current: '12.3.1', updates: ['12.4.0', '13.0.2'] }]);
  assert.deepEqual(detected.get('ubuntu'), [{ name: 'ubuntu', current: '24.04@sha256:abcdef', updates: [] }]);
  assert.deepEqual(detected.get('left-pad'), [{ name: 'left-pad', updates: [] }]);
  assert.deepEqual(detected.get('lodash'), [{ name: 'lodash', current: '4.17.21', updates: ['4.18.0'] }]);
  assert.deepEqual(problems, ['WARN: Package lookup failures']);
});

test('falls back to the marker when the heading is unknown, and tolerates CRLF', () => {
  const body = '## Something New\r\n\r\n - [ ] <!-- unpend-branch=renovate/x -->Update x to v2\r\n';
  assert.deepEqual(parseDashboard(body).items, [
    {
      section: 'pending-status-checks',
      marker: 'unpend',
      branch: 'renovate/x',
      checked: false,
      title: 'Update x to v2',
      deps: [],
    },
  ]);
});

test('ticks a box with the exact text Renovate looks for and changes nothing else', () => {
  const outcome = setChecks(BODY, [{ marker: 'approve', branch: 'renovate/grafana-13.x', checked: true }]);
  assert.equal(outcome.changed, true);
  assert.ok(
    outcome.body.includes(' - [x] <!-- approve-branch=renovate/grafana-13.x -->Update dependency grafana to v13'),
  );
  assert.equal(outcome.body.length, BODY.length);
  let differing = 0;
  for (let i = 0; i < BODY.length; i++) if (BODY[i] !== outcome.body[i]) differing++;
  assert.equal(differing, 1);
});

test('unticks, reports missing lines, and is a no-op when already in the wanted state', () => {
  const untick = setChecks(BODY, [{ marker: 'approve', branch: 'renovate/react-monorepo', checked: false }]);
  assert.ok(untick.body.includes(' - [ ] <!-- approve-branch=renovate/react-monorepo -->'));

  const same = setChecks(BODY, [{ marker: 'approve', branch: 'renovate/react-monorepo', checked: true }]);
  assert.equal(same.changed, false);
  assert.equal(same.found.length, 1);

  const gone = setChecks(BODY, [{ marker: 'approve', branch: 'renovate/gone', checked: true }]);
  assert.equal(gone.changed, false);
  assert.deepEqual(gone.missing, [{ marker: 'approve', branch: 'renovate/gone', checked: true }]);
});

test('does not confuse a branch with one that shares its prefix', () => {
  const body = ' - [ ] <!-- approve-branch=renovate/a.x-extra -->one\n - [ ] <!-- approve-branch=renovate/a.x -->two\n';
  const outcome = setChecks(body, [{ marker: 'approve', branch: 'renovate/a.x', checked: true }]);
  assert.equal(
    outcome.body,
    ' - [ ] <!-- approve-branch=renovate/a.x-extra -->one\n - [x] <!-- approve-branch=renovate/a.x -->two\n',
  );
});
