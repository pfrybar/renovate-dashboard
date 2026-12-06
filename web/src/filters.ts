import type {
  ForgeKind,
  PendingSection,
  PendingUpdate,
  PullRequestItem,
  RepoSummary,
  UpdateSummary,
  UpdateType,
} from '../../shared/types';

export type TypeFilter = 'all' | 'major' | 'minor' | 'patch' | 'other';

export interface Filters {
  forge: ForgeKind | 'all';
  type: TypeFilter;
  query: string;
}

export const NO_FILTERS: Filters = { forge: 'all', type: 'all', query: '' };

/** Digest, pin and lock-file updates share the "Other" filter with unclassified ones. */
export function typeBucket(type: UpdateType): Exclude<TypeFilter, 'all'> {
  return type === 'major' || type === 'minor' || type === 'patch' ? type : 'other';
}

type Filterable = UpdateSummary & { forge: ForgeKind; repo: string; title: string };

export function applyFilters<T extends Filterable>(items: T[], filters: Filters): T[] {
  const words = filters.query.toLowerCase().split(/\s+/).filter(Boolean);
  return items.filter((item) => {
    if (filters.forge !== 'all' && item.forge !== filters.forge) return false;
    if (filters.type !== 'all' && typeBucket(item.updateType) !== filters.type) return false;
    if (words.length === 0) return true;
    const haystack = [item.name, item.repo, item.title, ...item.deps].join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * Order within a repository, after the updates that already have a pull request:
 * first what Renovate will create by itself, then what waits for a decision,
 * then what needs attention on the dashboard.
 */
const SECTION_ORDER: PendingSection[] = [
  'awaiting-schedule',
  'rate-limited',
  'pending-status-checks',
  'pending-branch-automerge',
  'pending-approval',
  'pr-creation-approval',
  'group-size-not-met',
  'errored',
  'other-branches',
  'pr-edited',
  'pr-closed',
];

/** Smallest change first. Updates whose type could not be worked out go last. */
const TYPE_ORDER: UpdateType[] = ['digest', 'pin', 'lockfile', 'patch', 'minor', 'major', 'other'];

const byType = (a: UpdateSummary, b: UpdateSummary) =>
  TYPE_ORDER.indexOf(a.updateType) - TYPE_ORDER.indexOf(b.updateType);

/** By status, then by update type, then by repository and name. */
export function sortPending(items: PendingUpdate[]): PendingUpdate[] {
  return [...items].sort(
    (a, b) =>
      SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section) ||
      byType(a, b) ||
      a.repo.localeCompare(b.repo) ||
      a.name.localeCompare(b.name),
  );
}

/** By update type, then by name. */
export function sortPullRequests(items: PullRequestItem[]): PullRequestItem[] {
  return [...items].sort((a, b) => byType(a, b) || a.name.localeCompare(b.name) || a.number - b.number);
}

export interface RepoGroup {
  /** `forge:owner/name` */
  key: string;
  forge: ForgeKind;
  repo: string;
  /** The dashboard issue when there is one, otherwise the repository. */
  url?: string;
  pending: PendingUpdate[];
  pullRequests: PullRequestItem[];
}

/** One group per repository that has anything to show. Rows are drawn pull requests first. */
export function groupByRepo(
  pending: PendingUpdate[],
  pullRequests: PullRequestItem[],
  repos: RepoSummary[],
): RepoGroup[] {
  const groups = new Map<string, RepoGroup>();
  const group = (forge: ForgeKind, repo: string): RepoGroup => {
    const key = `${forge}:${repo}`;
    let found = groups.get(key);
    if (!found) {
      const summary = repos.find((candidate) => candidate.forge === forge && candidate.fullName === repo);
      found = { key, forge, repo, url: summary?.dashboardUrl ?? summary?.url, pending: [], pullRequests: [] };
      groups.set(key, found);
    }
    return found;
  };
  for (const item of sortPending(pending)) group(item.forge, item.repo).pending.push(item);
  for (const item of sortPullRequests(pullRequests)) group(item.forge, item.repo).pullRequests.push(item);
  return [...groups.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.forge.localeCompare(b.forge));
}

export function relativeTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (Number.isNaN(seconds)) return '';
  if (seconds < 45) return 'just now';
  const units: [number, string][] = [
    [60, 'min'],
    [3600, 'h'],
    [86400, 'd'],
  ];
  let label = 'just now';
  for (const [size, unit] of units) {
    if (seconds >= size * 0.75) label = `${Math.max(1, Math.round(seconds / size))} ${unit} ago`;
  }
  return label;
}
