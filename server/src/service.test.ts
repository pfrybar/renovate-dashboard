import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DemoForge, createDemoForges } from './forge/demo.js';
import { ConflictError, type Forge } from './forge/types.js';
import { DashboardService, UserError, type ServiceConfig } from './service.js';

const CONFIG: ServiceConfig = {
  demo: true,
  dashboardTitle: 'Dependency Dashboard',
  branchPrefix: 'renovate/',
  cacheTtlMs: 60_000,
  include: [],
  exclude: [],
  runners: [{ id: '0', forge: 'gitea', repo: 'demo/renovate-runner', workflow: 'renovate.yml' }],
};

function setup(config: Partial<ServiceConfig> = {}) {
  const clock = { now: 1_800_000_000_000 };
  const forges = createDemoForges({ runMs: 5_000, now: () => clock.now });
  const service = new DashboardService({ ...CONFIG, ...config }, forges, () => clock.now);
  return { service, forges, clock };
}

const GRAFANA = 'gitea:demo/home-infra:renovate/grafana-13.x';
const NODE = 'github:demo/workbench:renovate/node-26.x';

test('snapshot lists pending updates, open PRs and repositories from both forges', async () => {
  const { service } = setup();
  const snapshot = await service.snapshot();

  assert.deepEqual(
    snapshot.forges.map((forge) => [forge.kind, forge.user, forge.reposSeen]),
    [
      ['gitea', 'demo', 4],
      ['github', 'demo', 4],
    ],
  );
  // Repositories without a Renovate config are left out.
  assert.deepEqual(
    snapshot.repos.map((repo) => repo.fullName),
    [
      'demo/dotfiles',
      'demo/home-infra',
      'demo/renovate-runner',
      'demo/snowpilot',
      'demo/unifi-as-code',
      'demo/workbench',
    ],
  );
  assert.match(snapshot.repos[0]!.note!, /Issues are disabled/);

  const grafana = snapshot.pending.find((update) => update.id === GRAFANA)!;
  assert.deepEqual(
    [grafana.name, grafana.from, grafana.to, grafana.updateType, grafana.section, grafana.queued, grafana.checkable],
    ['grafana', '12.3.1', '13.0.2', 'major', 'pending-approval', false, true],
  );
  assert.equal(snapshot.pending.length, 10);
  assert.equal(snapshot.pullRequests.length, 5);
  // An update with an open PR appears once, as a PR.
  assert.equal(
    snapshot.pending.some((update) => update.branch === 'renovate/traefik-4.x'),
    false,
  );
  const traefik = snapshot.pullRequests.find((pr) => pr.branch === 'renovate/traefik-4.x')!;
  assert.deepEqual([traefik.from, traefik.to, traefik.updateType, traefik.ci], ['3.6.4', '4.0.1', 'major', 'success']);
  assert.equal(traefik.url, 'https://gitea.example/demo/home-infra/pulls/10');
});

test('snapshot is cached until it is stale or a refresh is forced', async () => {
  const { service, forges, clock } = setup();
  let lists = 0;
  const original = forges[0]!.listRepos.bind(forges[0]);
  forges[0]!.listRepos = async () => (lists++, original());

  await service.snapshot();
  await service.snapshot();
  assert.equal(lists, 1);
  await service.snapshot(true);
  assert.equal(lists, 2);
  clock.now += 61_000;
  await service.snapshot();
  assert.equal(lists, 3);
});

test('include and exclude patterns narrow the repositories', async () => {
  const { service } = setup({ include: ['demo/*'], exclude: ['gitea:demo/home-*', 'demo/dotfiles'] });
  const snapshot = await service.snapshot();
  assert.deepEqual(
    snapshot.repos.map((repo) => `${repo.forge}:${repo.fullName}`),
    ['gitea:demo/renovate-runner', 'github:demo/snowpilot', 'gitea:demo/unifi-as-code', 'github:demo/workbench'],
  );
});

test('check ticks boxes on both forges and reports them as queued', async () => {
  const { service, forges } = setup();
  const { results, snapshot } = await service.check([GRAFANA, NODE], true);
  assert.deepEqual(
    results.sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: GRAFANA, ok: true },
      { id: NODE, ok: true },
    ],
  );
  assert.equal(snapshot.pending.find((update) => update.id === GRAFANA)!.queued, true);
  assert.equal(snapshot.pending.find((update) => update.id === NODE)!.queued, true);

  const body = (await forges[0]!.getIssue('demo/home-infra', 1)).body;
  assert.ok(body.includes(' - [x] <!-- approve-branch=renovate/grafana-13.x -->Update dependency grafana to v13'));
  assert.ok(body.includes(' - [ ] <!-- approve-branch=renovate/postgres-19.x -->'));

  const undone = await service.check([GRAFANA], false);
  assert.equal(undone.snapshot.pending.find((update) => update.id === GRAFANA)!.queued, false);
});

test('check rejects unknown updates and ones that are no longer waiting', async () => {
  const { service } = setup();
  const { results } = await service.check(
    [
      'gitea:demo/home-infra:renovate/nope',
      'gitea:demo/missing:renovate/x',
      'gitea:demo/home-infra:renovate/traefik-4.x',
      'junk',
    ],
    true,
  );
  assert.deepEqual(results.map((result) => [result.id, result.ok, result.error]).sort(), [
    ['gitea:demo/home-infra:renovate/nope', false, 'No longer waiting on the dashboard'],
    ['gitea:demo/home-infra:renovate/traefik-4.x', false, 'No longer waiting on the dashboard'],
    ['gitea:demo/missing:renovate/x', false, 'Unknown update'],
    ['junk', false, 'Unknown update'],
  ]);
  await assert.rejects(service.check([], true), UserError);
});

test('check re-reads and retries when the issue changed underneath it', async () => {
  const { service, forges } = setup();
  const gitea = forges[0]!;
  await service.snapshot();
  const update = gitea.updateIssueBody.bind(gitea);
  let conflicts = 0;
  gitea.updateIssueBody = async (repo, issue, body) => {
    if (conflicts++ === 0) {
      // Renovate rewrites the issue between our read and our write.
      await update(repo, await gitea.getIssue(repo, issue.number), (await gitea.getIssue(repo, issue.number)).body);
    }
    return update(repo, issue, body);
  };
  const { results } = await service.check([GRAFANA], true);
  assert.deepEqual(results, [{ id: GRAFANA, ok: true }]);
  assert.equal(conflicts, 2);
});

test('check gives up after repeated conflicts and reports the error per update', async () => {
  const { service, forges } = setup();
  forges[0]!.updateIssueBody = async () => {
    throw new ConflictError('issue changed since it was read');
  };
  const { results } = await service.check([GRAFANA], true);
  assert.deepEqual(results, [{ id: GRAFANA, ok: false, error: 'issue changed since it was read' }]);
});

test('running Renovate turns queued updates into open PRs on both forges', async () => {
  const { service, clock } = setup();
  await service.check([GRAFANA, NODE], true);

  assert.equal((await service.runnerStatus('0')).run, null);
  const started = await service.runRunner('0');
  assert.equal(started.run?.state, 'queued');
  assert.equal(started.runner.url, 'https://gitea.example/demo/renovate-runner/actions?workflow=renovate.yml');

  clock.now += 1_000;
  assert.equal((await service.runnerStatus('0')).run?.state, 'running');
  // A second click while it runs does not start another run.
  assert.equal((await service.runRunner('0')).run?.id, started.run?.id);

  clock.now += 5_000;
  assert.equal((await service.runnerStatus('0')).run?.state, 'success');
  const snapshot = await service.snapshot(true);
  assert.equal(
    snapshot.pending.some((update) => update.id === GRAFANA || update.id === NODE),
    false,
  );
  assert.equal(snapshot.pullRequests.length, 7);
  const grafana = snapshot.pullRequests.find((pr) => pr.branch === 'renovate/grafana-13.x')!;
  assert.deepEqual([grafana.forge, grafana.from, grafana.to, grafana.ci], ['gitea', '12.3.1', '13.0.2', 'pending']);
});

test('a dispatch without a run id reports queued until the new run shows up', async () => {
  const clock = { now: 1_800_000_000_000 };
  const base = new DemoForge('gitea', 'Gitea', [], { now: () => clock.now });
  const previous = { id: 1, state: 'success' as const, startedAt: new Date(clock.now - 3_600_000).toISOString() };
  let latest = previous;
  const forge: Forge = Object.assign(base, {
    dispatchWorkflow: async () => ({}),
    latestWorkflowRun: async () => latest,
    getRepo: async () => ({
      fullName: 'demo/renovate-runner',
      url: '',
      defaultBranch: 'main',
      archived: false,
      issuesEnabled: true,
    }),
  });
  const service = new DashboardService(CONFIG, [forge], () => clock.now);

  assert.equal((await service.runRunner('0')).run?.state, 'queued');
  clock.now += 2_000;
  assert.equal((await service.runnerStatus('0')).run?.state, 'queued');
  latest = { id: 2, state: 'running' as never, startedAt: new Date(clock.now).toISOString() };
  assert.equal((await service.runnerStatus('0')).run?.id, 2);
});

test('a forge that fails is reported without hiding the other one', async () => {
  const { service, forges } = setup();
  forges[1]!.listRepos = async () => {
    throw new Error('401 from https://api.github.com/user/repos: Bad credentials');
  };
  const snapshot = await service.snapshot();
  assert.match(snapshot.forges[1]!.error!, /Bad credentials/);
  assert.equal(
    snapshot.repos.every((repo) => repo.forge === 'gitea'),
    true,
  );
  assert.equal(snapshot.pending.length, 6);
});

test('a runner for a forge without a token is a configuration error', () => {
  assert.throws(
    () =>
      new DashboardService({ ...CONFIG, runners: [{ id: '0', forge: 'github', repo: 'a/b', workflow: 'r.yml' }] }, [
        createDemoForges()[0]!,
      ]),
    /no github token/,
  );
});
