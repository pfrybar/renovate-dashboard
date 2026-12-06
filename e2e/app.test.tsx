// Drives the real React app in jsdom against the real service and the demo forges.
// Only fetch is replaced: it calls the service the way the HTTP routes do.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createDemoForges } from '../server/src/forge/demo.js';
import { DashboardService } from '../server/src/service.js';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
const globals = globalThis as Record<string, unknown>;
for (const key of ['window', 'document', 'HTMLElement', 'Node', 'Event', 'MouseEvent'])
  globals[key] = dom.window[key as never];
globals.IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: App } = await import('../web/src/App');

const clock = { now: Date.now() };
const service = new DashboardService(
  {
    demo: true,
    dashboardTitle: 'Dependency Dashboard',
    branchPrefix: 'renovate/',
    cacheTtlMs: 300_000,
    include: [],
    exclude: [],
    runners: [{ id: '0', forge: 'gitea', repo: 'demo/renovate-runner', workflow: 'renovate.yml' }],
  },
  createDemoForges({ runMs: 5_000, now: () => clock.now }),
  () => clock.now,
);

const requests: string[] = [];
globals.fetch = async (input: string, init?: RequestInit) => {
  const url = new URL(input, 'http://localhost/');
  const method = init?.method ?? 'GET';
  requests.push(`${method} ${url.pathname}${url.search}`);
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  let data: unknown;
  if (url.pathname === '/api/snapshot') data = await service.snapshot(url.searchParams.get('refresh') === '1');
  else if (url.pathname === '/api/check') data = await service.check(body.ids, body.checked !== false);
  else if (url.pathname === '/api/runners/0' && method === 'GET') data = await service.runnerStatus('0');
  else if (url.pathname === '/api/runners/0/run') data = await service.runRunner('0');
  else return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
  return new Response(JSON.stringify(data), { status: 200 });
};

const document = dom.window.document;
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise<void>((resolve) => setImmediate(resolve)));
};
const click = async (element: Element | null | undefined) => {
  assert.ok(element, 'element to click was not found');
  await act(async () => (element as HTMLElement).click());
  await settle();
};
const text = (selector: string) =>
  [...document.querySelectorAll(selector)].map((el) => el.textContent?.replace(/\s+/g, ' ').trim());
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === label);
const filter = (group: 'Forge' | 'Update type', label: string) =>
  [...document.querySelectorAll(`[aria-label="${group}"] button`)].find((el) => el.textContent?.trim() === label);
const tiles = () => text('.tile-value').map(Number);
const UPDATES = 'section[aria-labelledby="updates-heading"]';
const select = (name: string) => document.querySelector(`input[aria-label="Request a pull request for ${name}"]`);
const group = (repo: string) => document.querySelector(`${UPDATES} section[aria-label="${repo}"]`)!;

test('select, request, run Renovate, and see the pull requests appear', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  await act(async () => createRoot(document.getElementById('root')!).render(<App />));
  await settle();

  assert.deepEqual(tiles(), [10, 5, 6]);
  assert.match(text('.runner-status')[0]!, /No runs yet/);
  assert.equal(document.querySelector('.dock'), null);

  // One list, grouped by repository, pending updates and pull requests together.
  assert.match(text('#updates-heading')[0]!, /Available updates 15/);
  assert.deepEqual(text(`${UPDATES} .group-name`), [
    'demo/home-infra',
    'demo/renovate-runner',
    'demo/snowpilot',
    'demo/unifi-as-code',
    'demo/workbench',
  ]);
  const infra = group('demo/home-infra');
  assert.match(infra.querySelector('.group-toggle')!.textContent!, /Gitea.*4 pending.*2 PRs/);
  assert.equal(infra.querySelectorAll('.row-pending').length, 4);
  assert.equal(infra.querySelectorAll('.row-pr').length, 2);

  // Within a repository: pull requests first, then by status.
  assert.deepEqual(
    [...infra.querySelectorAll('.row')].map((row) => row.querySelector('.row-name')!.textContent),
    ['kube-prometheus-stack', 'traefik', 'fluxcd/flux2', 'cert-manager', 'grafana', 'postgres'],
  );
  assert.deepEqual(
    [...infra.querySelectorAll('.row-pending .row-meta')].map((meta) => meta.textContent),
    ['Awaiting schedule', 'Rate-limited', 'Pending approval', 'Pending approval'],
  );

  // A pending row: dependency, versions and type, with a checkbox to request the PR.
  const grafana = select('grafana')!.closest('.row')!;
  assert.match(grafana.textContent!, /grafana.*Pending approval.*12\.3\.1\s*→\s*13\.0\.2.*Major/);

  // A row with a pull request: marked as such, with CI state and a link that opens it.
  const traefik = [...infra.querySelectorAll('.row-pr')].find((row) => row.textContent!.includes('traefik'))!;
  assert.match(traefik.textContent!, /traefik.*PR #10.*Checks passing.*3\.6\.4\s*→\s*4\.0\.1.*Major/);
  assert.match(traefik.querySelector('.pr-mark')!.getAttribute('title')!, /Pull request open/);
  const open = traefik.querySelector('a[aria-label="Open pull request #10 for traefik"]')!;
  assert.equal(open.getAttribute('href'), 'https://gitea.example/demo/home-infra/pulls/10');
  assert.equal(traefik.querySelector('input'), null);

  await click(select('grafana'));
  await click(select('node'));
  assert.match(text('.dock')[0]!, /2 selected/);

  await click(button('Request 2 PRs'));
  assert.ok(requests.includes('POST /api/check'));
  assert.match(text('.dock')[0]!, /2 pull requests requested/);
  assert.equal(text('.state-queued').length, 2);
  assert.equal(text('.tile-note')[0], '2 queued');
  // Requested rows are no longer selectable.
  assert.equal(select('grafana'), null);

  await click(button('Run Renovate now'));
  assert.ok(requests.includes('POST /api/runners/0/run'));
  assert.ok(button('Running')?.disabled);
  assert.equal(document.querySelector('.dock'), null);

  // Renovate finishes; the next poll notices and the list refreshes itself.
  clock.now += 6_000;
  await act(async () => t.mock.timers.tick(4_000));
  await settle();
  assert.match(text('.runner-status')[0]!, /Last run succeeded/);
  assert.ok(requests.includes('GET /api/snapshot?refresh=1'));
  assert.deepEqual(tiles(), [8, 7, 6]);
  assert.ok(text(`${UPDATES} .row-pr .row-name`).some((name) => name?.startsWith('grafana')));
  assert.match(group('demo/home-infra').querySelector('.group-toggle')!.textContent!, /3 pending.*3 PRs/);
});

test('repositories collapse and expand, one at a time or all together', async () => {
  const toggle = () => group('demo/home-infra').querySelector('.group-toggle') as HTMLButtonElement;
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');

  await click(toggle());
  assert.equal(toggle().getAttribute('aria-expanded'), 'false');
  assert.equal(group('demo/home-infra').querySelectorAll('.row').length, 0);
  assert.ok(group('demo/snowpilot').querySelectorAll('.row').length > 0);
  // The header still says what is inside.
  assert.match(toggle().textContent!, /3 pending.*3 PRs/);

  await click(button('Collapse all'));
  assert.equal(document.querySelectorAll(`${UPDATES} .row`).length, 0);
  await click(button('Expand all'));
  assert.equal(document.querySelectorAll(`${UPDATES} .row`).length, 15);
  assert.equal(toggle().getAttribute('aria-expanded'), 'true');
});

test('filters narrow the list, and a request can be cancelled before Renovate runs', async () => {
  await click(filter('Forge', 'GitHub'));
  assert.deepEqual(text(`${UPDATES} .group-name`), ['demo/snowpilot', 'demo/workbench']);
  assert.ok(text(`${UPDATES} .group-forge`).every((forge) => forge === 'GitHub'));

  await click(filter('Update type', 'Patch'));
  assert.deepEqual(text(`${UPDATES} .row-pending .row-name`), ['go']);
  await click(filter('Update type', 'Minor'));
  assert.deepEqual(text(`${UPDATES} .row-pending .row-name`), ['aws-sdk-go-v2 monorepo']);
  assert.match(text(`${UPDATES} .row-pending .row-side`)[0]!, /3 packages/);
  await click(filter('Update type', 'Other'));
  assert.match(text(`${UPDATES} .empty`)[0]!, /No updates match these filters/);
  await click(filter('Update type', 'All'));
  await click(filter('Forge', 'All'));

  // "All" in a repository's header selects that repository's pending updates.
  await click(
    [...group('demo/unifi-as-code').querySelectorAll('.group-actions button')].find((el) => el.textContent === 'All'),
  );
  assert.match(text('.dock')[0]!, /2 selected/);
  await click(button('Clear'));

  await click(select('go'));
  await click(button('Request PR'));
  assert.equal(text('.state-queued').length, 1);
  await click(document.querySelector('button[aria-label="Cancel the pull request for go"]'));
  assert.equal(text('.state-queued').length, 0);
  assert.ok(select('go'));
});
