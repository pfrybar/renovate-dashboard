import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { CheckResponse, RunnerStatusResponse, Snapshot } from '../../shared/types.js';
import { createApp } from './app.js';
import { createDemoForges } from './forge/demo.js';
import { DashboardService } from './service.js';

let base = '';
let close: () => void = () => undefined;

before(async () => {
  const service = new DashboardService(
    {
      demo: true,
      dashboardTitle: 'Dependency Dashboard',
      branchPrefix: 'renovate/',
      cacheTtlMs: 60_000,
      include: [],
      exclude: [],
      runners: [{ id: '0', forge: 'gitea', repo: 'demo/renovate-runner', workflow: 'renovate.yml' }],
    },
    createDemoForges(),
  );
  const server = createApp(service).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});

after(() => close());

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('serves the snapshot and a health check', async () => {
  assert.equal(await (await fetch(`${base}/healthz`)).text(), 'ok');
  const snapshot = (await (await fetch(`${base}/api/snapshot`)).json()) as Snapshot;
  assert.equal(snapshot.demo, true);
  assert.equal(snapshot.pending.length, 10);
  assert.equal(snapshot.runners.length, 1);
});

test('ticks checkboxes and reports the result per update', async () => {
  const response = await fetch(`${base}/api/check`, json({ ids: ['github:demo/snowpilot:renovate/go-1.x', 'nope'] }));
  assert.equal(response.status, 200);
  const data = (await response.json()) as CheckResponse;
  assert.deepEqual(data.results, [
    { id: 'nope', ok: false, error: 'Unknown update' },
    { id: 'github:demo/snowpilot:renovate/go-1.x', ok: true },
  ]);
  assert.equal(data.snapshot.pending.find((update) => update.branch === 'renovate/go-1.x')!.queued, true);
});

test('rejects malformed requests with a clear error', async () => {
  const bad = await fetch(`${base}/api/check`, json({ ids: 'not-a-list' }));
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /ids: string\[\]/);

  const empty = await fetch(`${base}/api/check`, json({ ids: [] }));
  assert.equal(empty.status, 400);

  assert.equal((await fetch(`${base}/api/runners/7`)).status, 404);
  assert.equal((await fetch(`${base}/api/unknown`)).status, 404);
});

test('refuses writes that are not JSON, which blocks cross-site form posts', async () => {
  const form = await fetch(`${base}/api/runners/0/run`, { method: 'POST' });
  assert.equal(form.status, 415);
  const text = await fetch(`${base}/api/check`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"ids":["x"]}',
  });
  assert.equal(text.status, 415);
});

test('starts the runner and reports its status', async () => {
  const started = (await (
    await fetch(`${base}/api/runners/0/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' } })
  ).json()) as RunnerStatusResponse;
  assert.equal(started.run?.state, 'queued');
  const status = (await (await fetch(`${base}/api/runners/0`)).json()) as RunnerStatusResponse;
  assert.equal(status.run?.state, 'running');
  assert.equal(status.runner.repo, 'demo/renovate-runner');
});
