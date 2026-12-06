import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig, matchesAny, parseRunners } from './config.js';

test('loadConfig applies defaults and reads both forges', () => {
  const config = loadConfig({ GITHUB_TOKEN: 'gh', GITEA_URL: 'https://git.example.com/', GITEA_TOKEN: 'gt' });
  assert.equal(config.port, 8080);
  assert.equal(config.dashboardTitle, 'Dependency Dashboard');
  assert.equal(config.branchPrefix, 'renovate/');
  assert.equal(config.cacheTtlMs, 300_000);
  assert.deepEqual(config.github, { token: 'gh', apiUrl: undefined, affiliation: undefined });
  assert.deepEqual(config.gitea, { url: 'https://git.example.com/', token: 'gt' });
  assert.deepEqual(config.runners, []);
});

test('loadConfig rejects half-configured Gitea and bad numbers', () => {
  assert.throws(() => loadConfig({ GITEA_TOKEN: 'gt' }), /GITEA_URL is not/);
  assert.throws(() => loadConfig({ GITEA_URL: 'https://git.example.com' }), /GITEA_TOKEN is not/);
  assert.throws(() => loadConfig({ GITEA_URL: 'git.example.com', GITEA_TOKEN: 'gt' }), /http/);
  assert.throws(() => loadConfig({ PORT: 'eighty' }), /PORT/);
});

test('parseRunners reads forge, repository, workflow and optional ref', () => {
  assert.deepEqual(parseRunners('gitea:infra/renovate:renovate.yml@main, github:me/runner:run.yaml'), [
    { id: '0', forge: 'gitea', repo: 'infra/renovate', workflow: 'renovate.yml', ref: 'main' },
    { id: '1', forge: 'github', repo: 'me/runner', workflow: 'run.yaml', ref: undefined },
  ]);
  assert.deepEqual(parseRunners(undefined), []);
  assert.throws(() => parseRunners('infra/renovate:renovate.yml'), /RENOVATE_RUNNERS/);
});

test('matchesAny supports wildcards and forge prefixes', () => {
  assert.equal(matchesAny(['infra/*'], 'gitea', 'infra/home'), true);
  assert.equal(matchesAny(['infra/*'], 'gitea', 'other/home'), false);
  assert.equal(matchesAny(['github:me/*'], 'gitea', 'me/tool'), false);
  assert.equal(matchesAny(['github:me/*'], 'github', 'me/tool'), true);
  assert.equal(matchesAny(['me/tool.js'], 'github', 'me/toolxjs'), false);
  assert.equal(matchesAny([], 'github', 'me/tool'), false);
});
