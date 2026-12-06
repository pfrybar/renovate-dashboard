// Reads configuration from environment variables. See README.md for the full list.

import type { ForgeKind } from '../../shared/types.js';

export interface RunnerConfig {
  id: string;
  forge: ForgeKind;
  repo: string;
  workflow: string;
  ref?: string;
}

export interface Config {
  port: number;
  demo: boolean;
  dashboardTitle: string;
  branchPrefix: string;
  cacheTtlMs: number;
  include: string[];
  exclude: string[];
  github?: { token: string; apiUrl?: string; affiliation?: string };
  gitea?: { url: string; token: string };
  runners: RunnerConfig[];
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const githubToken = value(env.GITHUB_TOKEN);
  const giteaToken = value(env.GITEA_TOKEN);
  const giteaUrl = value(env.GITEA_URL);
  if (giteaToken && !giteaUrl) throw new Error('GITEA_TOKEN is set but GITEA_URL is not');
  if (giteaUrl && !giteaToken) throw new Error('GITEA_URL is set but GITEA_TOKEN is not');
  if (giteaUrl && !/^https?:\/\//.test(giteaUrl)) throw new Error('GITEA_URL must start with http:// or https://');

  return {
    port: integer(env.PORT, 8080, 'PORT'),
    demo: ['1', 'true', 'yes'].includes((env.DEMO ?? '').toLowerCase()),
    dashboardTitle: value(env.DASHBOARD_TITLE) ?? 'Dependency Dashboard',
    branchPrefix: value(env.BRANCH_PREFIX) ?? 'renovate/',
    cacheTtlMs: integer(env.CACHE_TTL, 300, 'CACHE_TTL') * 1000,
    include: list(env.REPO_INCLUDE),
    exclude: list(env.REPO_EXCLUDE),
    github: githubToken
      ? { token: githubToken, apiUrl: value(env.GITHUB_API_URL), affiliation: value(env.GITHUB_AFFILIATION) }
      : undefined,
    gitea: giteaToken && giteaUrl ? { url: giteaUrl, token: giteaToken } : undefined,
    runners: parseRunners(env.RENOVATE_RUNNERS),
  };
}

/** Format: `forge:owner/repo:workflow-file[@ref]`, comma-separated. */
export function parseRunners(raw: string | undefined): RunnerConfig[] {
  return list(raw).map((entry, index) => {
    const match = /^(github|gitea):([^:\s]+\/[^:\s]+):([^@\s]+)(?:@(\S+))?$/.exec(entry);
    if (!match) {
      throw new Error(`RENOVATE_RUNNERS: cannot read "${entry}". Expected forge:owner/repo:workflow.yml[@ref]`);
    }
    return { id: String(index), forge: match[1] as ForgeKind, repo: match[2]!, workflow: match[3]!, ref: match[4] };
  });
}

/**
 * Tests `owner/name` against patterns such as `infra/*` or `github:me/tool`.
 * A pattern without a forge prefix applies to every forge. `*` matches any run of characters.
 */
export function matchesAny(patterns: string[], forge: ForgeKind, fullName: string): boolean {
  return patterns.some((pattern) => {
    const scoped = /^(github|gitea):(.*)$/.exec(pattern);
    if (scoped && scoped[1] !== forge) return false;
    const glob = scoped ? scoped[2]! : pattern;
    const re = new RegExp(`^${glob.split('*').map(escapeRegExp).join('.*')}$`, 'i');
    return re.test(fullName);
  });
}

function value(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function list(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

function integer(raw: string | undefined, fallback: number, name: string): number {
  if (value(raw) === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be a whole number, got "${raw}"`);
  return parsed;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
