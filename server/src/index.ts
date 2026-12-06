import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { loadConfig, type Config } from './config.js';
import { createDemoForges } from './forge/demo.js';
import { GiteaForge } from './forge/gitea.js';
import { GitHubForge } from './forge/github.js';
import type { Forge } from './forge/types.js';
import { DashboardService } from './service.js';

function createForges(config: Config): Forge[] {
  if (config.demo) return createDemoForges();
  const forges: Forge[] = [];
  if (config.gitea) forges.push(new GiteaForge(config.gitea));
  if (config.github) forges.push(new GitHubForge(config.github));
  return forges;
}

function main(): void {
  const loaded = loadConfig();
  const config: Config = loaded.demo
    ? { ...loaded, runners: [{ id: '0', forge: 'gitea', repo: 'demo/renovate-runner', workflow: 'renovate.yml' }] }
    : loaded;
  const forges = createForges(config);
  if (forges.length === 0) {
    throw new Error('Set GITHUB_TOKEN, or GITEA_URL and GITEA_TOKEN, or DEMO=1 to try the app with sample data');
  }

  const app = createApp(new DashboardService(config, forges));
  const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/web');
  if (fs.existsSync(webDir)) {
    app.use(express.static(webDir, { index: false }));
    app.get(/.*/, (_req, res) => res.sendFile(path.join(webDir, 'index.html')));
  }

  const server = app.listen(config.port, () => {
    const names = forges.map((forge) => forge.label).join(' and ');
    console.log(`renovate-dashboard listening on :${config.port} (${config.demo ? 'demo data' : names})`);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close(() => process.exit(0)));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
