// Reads the "This PR contains the following updates" table from a Renovate PR body.
//
//   | Package | Change | Age | Confidence |
//   |---|---|---|---|
//   | [grafana](https://...) | `12.3.0` → `13.0.0` | ![age](...) | ![confidence](...) |
//
// The column set is configurable (prBodyColumns), so columns are found by header name.

import type { UpdateType } from '../../../shared/types.js';
import type { TableRow } from './summary.js';

const UPDATE_TYPES: Record<string, UpdateType> = {
  major: 'major',
  minor: 'minor',
  patch: 'patch',
  digest: 'digest',
  pin: 'pin',
  pindigest: 'pin',
  lockfilemaintenance: 'lockfile',
};

export function parseUpdatesTable(body: string | null | undefined): TableRow[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => {
    const cells = splitRow(line).map((cell) => cell.toLowerCase());
    return cells.includes('package') && cells.includes('change');
  });
  if (headerIndex < 0) return [];

  const header = splitRow(lines[headerIndex]!).map((cell) => cell.toLowerCase());
  const packageCol = header.indexOf('package');
  const changeCol = header.indexOf('change');
  const updateCol = header.indexOf('update');

  const rows: TableRow[] = [];
  for (const line of lines.slice(headerIndex + 2)) {
    if (!line.trim().startsWith('|')) break;
    const cells = splitRow(line);
    const name = packageName(cells[packageCol] ?? '');
    if (!name) continue;
    const change = /`([^`]*)`\s*(?:→|->)\s*`([^`]*)`/.exec(cells[changeCol] ?? '');
    const lockfile = /all locks refreshed/i.test(cells[changeCol] ?? '');
    const declared = updateCol >= 0 ? UPDATE_TYPES[(cells[updateCol] ?? '').toLowerCase()] : undefined;
    rows.push({
      name,
      from: change?.[1] || undefined,
      to: change?.[2] || undefined,
      updateType: declared ?? (lockfile ? 'lockfile' : undefined),
    });
  }
  return rows;
}

/** Splits a markdown table row on unescaped pipes. */
function splitRow(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return [];
  return trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, '|'));
}

/** The package cell is "[name](url)", optionally followed by " ([source](url), [changelog](url))". */
function packageName(cell: string): string {
  const text = cell.replace(/&#8203;/g, '').replace(/​/g, '');
  const link = /^\[([^\]]+)\]\([^)]*\)/.exec(text);
  const name = link ? link[1]! : text.replace(/\s*\(.*$/, '');
  return name.replace(/`/g, '').trim();
}
