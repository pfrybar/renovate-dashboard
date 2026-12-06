// Reads and edits the markdown body of a Renovate "Dependency Dashboard" issue.
//
// The format is defined by Renovate's lib/workers/repository/dependency-dashboard.ts.
// Each update is one line:
//
//    - [ ] <!-- approve-branch=renovate/grafana-13.x -->Update dependency grafana to v13
//
// Renovate acts on a line when it finds the literal ` - [x] <!-- <marker>-branch=<branch> -->`
// on its next run. The `x` must be lowercase, and nothing else in the body matters.

import type { PendingSection } from '../../../shared/types.js';

export type DashboardSection = PendingSection | 'open';

export interface DashboardItem {
  section: DashboardSection;
  /** The action Renovate takes when the box is ticked: approve, unschedule, unlimit, retry, ... */
  marker: string;
  branch: string;
  checked: boolean;
  title: string;
  prNumber?: number;
  /** Dependency names in the trailing list. Renovate only prints it for two or more. */
  deps: string[];
}

export interface DetectedDependency {
  name: string;
  /** The value in the package file, which may be a range such as `^1.4.5`. */
  current?: string;
  updates: string[];
}

export interface ParsedDashboard {
  items: DashboardItem[];
  /** Dependency name to every place it was detected (a dependency can appear in several files). */
  detected: Map<string, DetectedDependency[]>;
  problems: string[];
}

const HEADINGS: Record<string, DashboardSection> = {
  'pending approval': 'pending-approval',
  'group size not met': 'group-size-not-met',
  'awaiting schedule': 'awaiting-schedule',
  'rate-limited': 'rate-limited',
  'rate limited': 'rate-limited',
  errored: 'errored',
  'pr creation approval required': 'pr-creation-approval',
  'pr edited (blocked)': 'pr-edited',
  'edited/blocked': 'pr-edited',
  'pending status checks': 'pending-status-checks',
  'pending branch automerge': 'pending-branch-automerge',
  'other branches': 'other-branches',
  open: 'open',
  'pr closed (blocked)': 'pr-closed',
  'ignored or blocked': 'pr-closed',
};

/** Used when a line sits under a heading this parser does not know. */
const MARKER_SECTIONS: Record<string, DashboardSection> = {
  approve: 'pending-approval',
  approveGroup: 'group-size-not-met',
  unschedule: 'awaiting-schedule',
  unlimit: 'rate-limited',
  retry: 'errored',
  approvePr: 'pr-creation-approval',
  unpend: 'pending-status-checks',
  other: 'other-branches',
  rebase: 'open',
  recreate: 'pr-closed',
};

const ITEM_RE = /^\s*- \[([ xX])\] <!-- ([a-zA-Z]+)-branch=(\S+) -->(.*)$/;
const HEADING_RE = /^##\s+(.+?)\s*$/;
const DEPS_SUFFIX_RE = / \((`[^`]+`(?:, `[^`]+`)*)\)\s*$/;
// GitHub bodies link PRs as ../pull/N; Renovate rewrites that to pulls/N on Gitea.
const PR_LINK_RE = /^\[(.*)\]\((?:[^)\s]*\/)?pulls?\/(\d+)\)\s*$/;
const DETECTED_RE = /^\s*- `([^`]+)`(?:\s*→\s*\[Updates:\s*(.*)\])?\s*$/;

export function parseDashboard(body: string): ParsedDashboard {
  const items: DashboardItem[] = [];
  const detected = new Map<string, DetectedDependency[]>();
  const problems: string[] = [];
  let section: DashboardSection | undefined;
  let area: 'updates' | 'detected' | 'problems' = 'updates';

  for (const line of body.split(/\r?\n/)) {
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const name = heading[1]!.toLowerCase();
      section = HEADINGS[name];
      area = name === 'detected dependencies' ? 'detected' : name === 'repository problems' ? 'problems' : 'updates';
      continue;
    }

    if (area === 'detected') {
      const dep = parseDetectedLine(line);
      if (dep) detected.set(dep.name, [...(detected.get(dep.name) ?? []), dep]);
      continue;
    }

    if (area === 'problems') {
      const problem = /^\s*-\s+(.+)$/.exec(line);
      if (problem) problems.push(problem[1]!.trim());
      continue;
    }

    const item = ITEM_RE.exec(line);
    if (!item) continue;
    const marker = item[2]!;
    const itemSection = section ?? MARKER_SECTIONS[marker];
    if (!itemSection) continue;
    items.push({
      section: itemSection,
      marker,
      branch: item[3]!,
      checked: item[1] === 'x',
      ...parseItemText(item[4]!),
    });
  }

  return { items, detected, problems };
}

function parseItemText(text: string): Pick<DashboardItem, 'title' | 'prNumber' | 'deps'> {
  let rest = text;
  let deps: string[] = [];
  const suffix = DEPS_SUFFIX_RE.exec(rest);
  if (suffix) {
    deps = [...suffix[1]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    rest = rest.slice(0, suffix.index);
  }
  const link = PR_LINK_RE.exec(rest.trim());
  if (link) return { title: link[1]!.trim(), prNumber: Number(link[2]), deps };
  return { title: rest.trim(), deps };
}

function parseDetectedLine(line: string): DetectedDependency | undefined {
  const match = DETECTED_RE.exec(line);
  if (!match) return undefined;
  const text = match[1]!;
  const updates = match[2] ? [...match[2].matchAll(/`([^`]+)`/g)].map((m) => m[1]!) : [];

  // Name and version share one code span. Renovate prints "unknown version" or
  // "lock file @ <version>" when the package file holds no usable value.
  if (text.endsWith(' unknown version')) return { name: text.slice(0, -' unknown version'.length), updates };
  const locked = /^(.*) lock file @ (\S+)$/.exec(text);
  if (locked) return { name: locked[1]!, current: locked[2]!, updates };
  const split = text.lastIndexOf(' ');
  if (split < 0) return { name: text, updates };
  return { name: text.slice(0, split), current: text.slice(split + 1), updates };
}

export interface CheckChange {
  marker: string;
  branch: string;
  checked: boolean;
}

export interface CheckOutcome {
  body: string;
  /** Lines that were found, whether or not their state had to change. */
  found: CheckChange[];
  missing: CheckChange[];
  changed: boolean;
}

/**
 * Ticks or unticks checkbox lines, leaving every other byte of the body alone.
 * A line that Renovate has since moved or removed is reported in `missing`.
 */
export function setChecks(body: string, changes: CheckChange[]): CheckOutcome {
  let next = body;
  const found: CheckChange[] = [];
  const missing: CheckChange[] = [];

  for (const change of changes) {
    const comment = `<!-- ${change.marker}-branch=${change.branch} -->`;
    const re = new RegExp(`(^[ \\t]*- \\[)[ xX](\\] ${escapeRegExp(comment)})`, 'm');
    if (!re.test(next)) {
      missing.push(change);
      continue;
    }
    next = next.replace(re, `$1${change.checked ? 'x' : ' '}$2`);
    found.push(change);
  }

  return { body: next, found, missing, changed: next !== body };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
