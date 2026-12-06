// Works out what an update changes (name, from, to, update type) from the pieces
// Renovate leaves behind. A dashboard line only carries the PR title, so the
// current version comes from the dashboard's "Detected Dependencies" section and,
// for open PRs, from the table in the PR body.

import type { UpdateSummary, UpdateType } from '../../../shared/types.js';
import type { DetectedDependency } from './dashboard.js';

export interface ParsedTitle {
  name: string;
  /** Only present with custom title templates that spell out both versions. */
  from?: string;
  to?: string;
  /** Set when the title alone settles the type (digest, pin, lock file, or a "(major)" suffix). */
  typeHint?: UpdateType;
  security: boolean;
}

/** A row of the "This PR contains the following updates" table. */
export interface TableRow {
  name: string;
  from?: string;
  to?: string;
  updateType?: UpdateType;
}

const TYPE_RANK: UpdateType[] = ['other', 'lockfile', 'pin', 'digest', 'patch', 'minor', 'major'];

/**
 * Parses a Renovate PR title. The default template is
 * "Update dependency <name> to <version>", with variations per manager
 * ("Update <name> Docker tag to ...", "Update module <name> to ...") and an
 * optional semantic-commit prefix ("chore(deps): update ...").
 */
export function parseTitle(raw: string): ParsedTitle {
  let text = raw.trim().replace(/^[a-z]+(\([^)]*\))?!?:\s*/i, '');

  // Suffixes, in any order: "[SECURITY]", and trailing "(...)" groups, which are
  // "(major)" when updates are split by type, the base branch when a repository
  // has several, or a custom "(1.2.3 -> 1.2.4)" template.
  let security = false;
  let typeHint: UpdateType | undefined;
  let from: string | undefined;
  let arrowTo: string | undefined;
  for (;;) {
    const securitySuffix = /\s*\[security\]\s*$/i.exec(text);
    if (securitySuffix) {
      security = true;
      text = text.slice(0, securitySuffix.index);
      continue;
    }
    const suffix = /\s*\(([^()]*)\)\s*$/.exec(text);
    if (!suffix || suffix.index === 0) break;
    const inner = suffix[1]!.trim();
    const arrow = /^(\S+)\s*(?:➔|→|->|=>)\s*(\S+)$/.exec(inner);
    if (/^(major|minor|patch)$/i.test(inner)) typeHint = inner.toLowerCase() as UpdateType;
    else if (arrow) [from, arrowTo] = [arrow[1], arrow[2]];
    else if (/\s/.test(inner)) break;
    text = text.slice(0, suffix.index);
  }

  if (/^lock file maintenance/i.test(text)) return { name: 'Lock file maintenance', typeHint: 'lockfile', security };

  let to = arrowTo;
  const target = /^(.*)\s+to\s+(\S+)$/i.exec(text);
  if (target && !arrowTo) {
    text = target[1]!;
    to = target[2]!;
  }

  const action = /^(update|pin|replace|roll back)\s+/i.exec(text);
  if (action) {
    text = text.slice(action[0].length);
    if (action[1]!.toLowerCase() === 'pin') typeHint ??= 'pin';
  }

  const digest = /^(.*?)\s+(?:docker\s+)?digests?$/i.exec(text);
  if (digest) {
    typeHint ??= 'digest';
    // Docker digest titles read "<name>:<tag> Docker digest".
    text = digest[1]!.replace(/:[^:/]+$/, '');
  } else {
    text = text
      .replace(/^(dependency|module|helm release|helm chart|chart|image|action|terraform|rust crate|plugin)\s+/i, '')
      .replace(/\s+(docker tag|action|orb)$/i, '');
  }

  return { name: text.trim() || raw.trim(), from, to, typeHint, security };
}

/** Classifies a version change, or returns undefined when either side is not a version. */
export function classifyChange(from: string | undefined, to: string | undefined): UpdateType | undefined {
  const a = versionParts(from);
  const b = versionParts(to);
  if (!a || !b) return undefined;
  if (a[0] !== b[0]) return 'major';
  if (a[1] !== b[1]) return 'minor';
  if (a[2] !== b[2]) return 'patch';
  return undefined;
}

function versionParts(value: string | undefined): [number, number, number] | undefined {
  if (!value) return undefined;
  const match = /^[\s~^<>=v]*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?![0-9a-f]*[a-f])/i.exec(value);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/** Summary for a dashboard line: the title, plus whatever the dashboard detected. */
export function summarizePending(
  title: string,
  deps: string[],
  detected: Map<string, DetectedDependency[]>,
): UpdateSummary {
  const parsed = parseTitle(title);
  const names = deps.length > 0 ? deps : detected.has(parsed.name) ? [parsed.name] : [];

  if (names.length <= 1) {
    const found = pickDetected(detected.get(names[0] ?? parsed.name), parsed.to);
    let from = displayVersion(found?.dep.current) ?? parsed.from;
    const to = found?.update ?? matchPrefixStyle(parsed.to, from);
    // Without a matching update the detected entry may be another base branch's,
    // already on the target version. Showing "1.2.3 -> 1.2.3" would be wrong.
    if (!found?.update && from !== undefined && sameVersion(from, to)) from = undefined;
    return {
      name: parsed.name,
      deps: names,
      from,
      to,
      updateType: parsed.typeHint ?? classifyChange(from, to) ?? typeFromTitle(parsed.to),
      security: parsed.security,
    };
  }

  // A grouped update: the title names the group, so there is no single from/to.
  const types = names.map((name) => {
    const found = pickDetected(detected.get(name), parsed.to);
    return classifyChange(found?.dep.current, found?.update);
  });
  const known = types.filter((type) => type !== undefined);
  return {
    name: parsed.name,
    deps: names,
    to: parsed.to,
    updateType:
      parsed.typeHint ??
      (known.length === names.length && known.length > 0 ? highest(known) : typeFromTitle(parsed.to)),
    security: parsed.security,
  };
}

/** Summary for an open PR: the table in its body is the most precise source. */
export function summarizePullRequest(title: string, rows: TableRow[]): UpdateSummary {
  const parsed = parseTitle(title);
  const deps = [...new Set(rows.map((row) => row.name))];
  const typed = rows
    .map((row) => row.updateType ?? classifyChange(row.from, row.to))
    .filter((type) => type !== undefined);
  const updateType = parsed.typeHint ?? (typed.length > 0 ? highest(typed) : typeFromTitle(parsed.to));

  const first = rows[0];
  const sameChange = first && rows.every((row) => row.from === first.from && row.to === first.to);
  if (first && deps.length === 1 && sameChange) {
    return { name: first.name, deps, from: first.from, to: first.to, updateType, security: parsed.security };
  }
  const type =
    typed.length === 0 && !parsed.typeHint ? (classifyChange(parsed.from, parsed.to) ?? updateType) : updateType;
  return { name: parsed.name, deps, from: parsed.from, to: parsed.to, updateType: type, security: parsed.security };
}

/**
 * Picks where a dependency was detected. Titles for major updates only carry the
 * major ("to v13"), so the detected update list supplies the full version.
 */
function pickDetected(
  entries: DetectedDependency[] | undefined,
  titleTo: string | undefined,
): { dep: DetectedDependency; update?: string } | undefined {
  if (!entries || entries.length === 0) return undefined;
  const wanted = versionParts(titleTo);
  const majorOnly = titleTo !== undefined && /^v?\d+$/.test(titleTo);
  if (titleTo === undefined) {
    // Group titles carry no version. A single listed update is unambiguous.
    const dep = entries.find((entry) => entry.updates.length > 0) ?? entries[0]!;
    return { dep, update: dep.updates.length === 1 ? dep.updates[0] : undefined };
  }
  for (const dep of entries) {
    const update = dep.updates.find((candidate) => {
      const parts = versionParts(candidate);
      if (!parts || !wanted) return false;
      return majorOnly ? parts[0] === wanted[0] : parts.every((part, i) => part === wanted[i]);
    });
    if (update) return { dep, update };
  }
  return { dep: entries.find((dep) => dep.updates.length > 0) ?? entries[0]! };
}

function typeFromTitle(to: string | undefined): UpdateType {
  // Renovate shortens the version to its major only for major updates.
  return to !== undefined && /^v?\d+$/.test(to) ? 'major' : 'other';
}

/** Renovate adds a "v" to versions in titles; drop it when the package file has none. */
function matchPrefixStyle(to: string | undefined, from: string | undefined): string | undefined {
  if (!to) return to;
  if (/^v\d/.test(to) && !(from && /^v\d/.test(from))) return to.slice(1);
  return to;
}

function sameVersion(a: string, b: string | undefined): boolean {
  return b !== undefined && a.replace(/^v/, '') === b.replace(/^v/, '');
}

function displayVersion(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const at = value.indexOf('@sha256:');
  return at > 0 ? value.slice(0, at) : value.startsWith('sha256:') ? value.slice(7, 14) : value;
}

function highest(types: UpdateType[]): UpdateType {
  return types.reduce((best, type) => (TYPE_RANK.indexOf(type) > TYPE_RANK.indexOf(best) ? type : best));
}
