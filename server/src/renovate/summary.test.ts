import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DetectedDependency } from './dashboard.js';
import { parseUpdatesTable } from './prbody.js';
import { classifyChange, parseTitle, summarizePending, summarizePullRequest } from './summary.js';

const detected = (entries: DetectedDependency[]): Map<string, DetectedDependency[]> => {
  const map = new Map<string, DetectedDependency[]>();
  for (const entry of entries) map.set(entry.name, [...(map.get(entry.name) ?? []), entry]);
  return map;
};

test('parseTitle handles the default templates', () => {
  const cases: [string, Partial<ReturnType<typeof parseTitle>>][] = [
    ['Update dependency grafana to v13', { name: 'grafana', to: 'v13' }],
    ['Update postgres Docker tag to v19', { name: 'postgres', to: 'v19' }],
    [
      'Update module golang.org/x/crypto to v0.49.0 [SECURITY]',
      { name: 'golang.org/x/crypto', to: 'v0.49.0', security: true },
    ],
    ['Update Helm release cert-manager to v1.21.2', { name: 'cert-manager', to: 'v1.21.2' }],
    ['Update Terraform unifi to v0.52.0', { name: 'unifi', to: 'v0.52.0' }],
    ['Update actions/checkout action to v7.0.1', { name: 'actions/checkout', to: 'v7.0.1' }],
    ['Update ubuntu:24.04 Docker digest to 168a88c', { name: 'ubuntu', to: '168a88c', typeHint: 'digest' }],
    ['Update actions/cache digest to 0c45773', { name: 'actions/cache', to: '0c45773', typeHint: 'digest' }],
    ['Pin dependency left-pad to 1.3.0', { name: 'left-pad', to: '1.3.0', typeHint: 'pin' }],
    ['Lock file maintenance', { name: 'Lock file maintenance', typeHint: 'lockfile' }],
    ['Update all non-major dependencies', { name: 'all non-major dependencies', to: undefined }],
    ['Update all dependencies (major)', { name: 'all dependencies', typeHint: 'major' }],
  ];
  for (const [title, expected] of cases) {
    const parsed = parseTitle(title);
    for (const [key, value] of Object.entries(expected)) {
      assert.deepEqual(parsed[key as keyof typeof parsed], value, `${title}: ${key}`);
    }
  }
});

test('parseTitle handles titles seen on real dashboards', () => {
  assert.deepEqual(parseTitle('chore(deps): update dependency nock to v15 (main)'), {
    name: 'nock',
    from: undefined,
    to: 'v15',
    typeHint: undefined,
    security: false,
  });
  assert.equal(parseTitle('build(deps): update dependency tar to v8 [security] (next)').security, true);
  assert.equal(parseTitle('build(deps): update dependency rolldown to v1.4.0 (maint/14.x)').name, 'rolldown');
  assert.equal(
    parseTitle('fix(deps): update ghcr.io/containerbase/ubuntu docker digests to 168a88c (maint/14.x)').typeHint,
    'digest',
  );

  // A custom template that spells out both versions.
  const custom = parseTitle('fix(helm): update chart ghcr.io/org/charts/kopiur (0.11.3 ➔ 0.11.4)');
  assert.deepEqual([custom.name, custom.from, custom.to], ['ghcr.io/org/charts/kopiur', '0.11.3', '0.11.4']);
});

test('classifyChange compares versions and ignores non-versions', () => {
  assert.equal(classifyChange('12.3.1', '13.0.2'), 'major');
  assert.equal(classifyChange('2.10.3', '2.11.0'), 'minor');
  assert.equal(classifyChange('v1.27.1', '1.27.2'), 'patch');
  assert.equal(classifyChange('^4.17.1', '^4.18.0'), 'minor');
  assert.equal(classifyChange('18', '19'), 'major');
  assert.equal(classifyChange('24.04', '26.04'), 'major');
  assert.equal(classifyChange('1.2.3-alpine', '1.2.4-alpine'), 'patch');
  assert.equal(classifyChange('562111b', '168a88c'), undefined);
  assert.equal(classifyChange('1.2.3', '1.2.3'), undefined);
  assert.equal(classifyChange(undefined, '1.2.3'), undefined);
});

test('summarizePending fills in the full target version for major updates', () => {
  const summary = summarizePending(
    'Update dependency grafana to v13',
    [],
    detected([{ name: 'grafana', current: '12.3.1', updates: ['12.4.0', '13.0.2'] }]),
  );
  assert.deepEqual(summary, {
    name: 'grafana',
    deps: ['grafana'],
    from: '12.3.1',
    to: '13.0.2',
    updateType: 'major',
    security: false,
  });
});

test('summarizePending works from the title alone when nothing was detected', () => {
  const major = summarizePending('Update dependency node to v26', [], new Map());
  assert.deepEqual([major.name, major.from, major.to, major.updateType], ['node', undefined, '26', 'major']);
  const patch = summarizePending('Update dependency go to v1.27.2', [], new Map());
  assert.deepEqual([patch.to, patch.updateType], ['1.27.2', 'other']);
});

test('summarizePending does not show a from version that equals the target', () => {
  // Another base branch is already on the target, so its entry says nothing about this update.
  const summary = summarizePending(
    'build(deps): update dependency ignore to v7.0.17 (next)',
    [],
    detected([{ name: 'ignore', current: '7.0.17', updates: [] }]),
  );
  assert.deepEqual([summary.from, summary.to], [undefined, '7.0.17']);
});

test('summarizePending treats two or more dependencies as a group', () => {
  const summary = summarizePending(
    'Update aws-sdk-go-v2 monorepo',
    ['sdk', 'sdk/config'],
    detected([
      { name: 'sdk', current: 'v1.41.0', updates: ['v1.43.1'] },
      { name: 'sdk/config', current: 'v1.32.2', updates: ['v1.32.9'] },
    ]),
  );
  assert.deepEqual(summary, {
    name: 'aws-sdk-go-v2 monorepo',
    deps: ['sdk', 'sdk/config'],
    to: undefined,
    updateType: 'minor',
    security: false,
  });
  assert.equal(summarizePending('Update react monorepo to v19', ['react', 'react-dom'], new Map()).updateType, 'major');
});

const TABLE = `This PR contains the following updates:

| Package | Change | Age | Confidence |
|---|---|---|---|
| [grafana](https://grafana.com) ([source](https://github.com/grafana/grafana)) | \`12.3.1\` → \`13.0.2\` | ![age](https://x/age) | ![confidence](https://x/c) |

---
`;

test('parseUpdatesTable reads the package and both versions', () => {
  assert.deepEqual(parseUpdatesTable(TABLE), [
    { name: 'grafana', from: '12.3.1', to: '13.0.2', updateType: undefined },
  ]);
  assert.deepEqual(parseUpdatesTable('no table here'), []);
  assert.deepEqual(parseUpdatesTable(null), []);
});

test('parseUpdatesTable reads the Update column, older arrows and scoped names', () => {
  const body = `| Package | Type | Update | Change |
|---|---|---|---|
| [@&#8203;types/node](https://x) | devDependencies | minor | [\`26.1.0\` -> \`26.2.0\`](https://diff) |
| ubuntu | final | digest | \`562111b\` → \`168a88c\` |
|  | | lockFileMaintenance | All locks refreshed |
`;
  assert.deepEqual(parseUpdatesTable(body), [
    { name: '@types/node', from: '26.1.0', to: '26.2.0', updateType: 'minor' },
    { name: 'ubuntu', from: '562111b', to: '168a88c', updateType: 'digest' },
  ]);
});

test('summarizePullRequest prefers the table over the title', () => {
  const summary = summarizePullRequest('Update dependency grafana to v13', parseUpdatesTable(TABLE));
  assert.deepEqual(summary, {
    name: 'grafana',
    deps: ['grafana'],
    from: '12.3.1',
    to: '13.0.2',
    updateType: 'major',
    security: false,
  });
});

test('summarizePullRequest reports a group by its title and its highest update type', () => {
  const summary = summarizePullRequest('Update all non-major dependencies', [
    { name: 'a', from: '1.0.0', to: '1.0.1' },
    { name: 'b', from: '2.1.0', to: '2.2.0' },
  ]);
  assert.deepEqual(
    [summary.name, summary.deps, summary.from, summary.updateType],
    ['all non-major dependencies', ['a', 'b'], undefined, 'minor'],
  );
});

test('summarizePullRequest falls back to the title when the body has no table', () => {
  const summary = summarizePullRequest('fix(helm): update chart kopiur (0.11.3 ➔ 0.11.4)', []);
  assert.deepEqual(
    [summary.name, summary.from, summary.to, summary.updateType],
    ['kopiur', '0.11.3', '0.11.4', 'patch'],
  );
});
