import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ForgeKind, PendingUpdate, RepoSummary, Snapshot } from '../../shared/types';
import { api } from './api';
import {
  AlertIcon,
  CheckIcon,
  ChevronIcon,
  CrossIcon,
  ExternalIcon,
  RefreshIcon,
  SearchIcon,
  Spinner,
} from './components/Icons';
import { PendingRow, PullRequestRow } from './components/Rows';
import { Runner } from './components/Runner';
import {
  NO_FILTERS,
  applyFilters,
  groupByRepo,
  relativeTime,
  type Filters,
  type RepoGroup,
  type TypeFilter,
} from './filters';

const STALE_MS = 5 * 60 * 1000;
const TYPE_FILTERS: { value: TypeFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'major', label: 'Major' },
  { value: 'minor', label: 'Minor' },
  { value: 'patch', label: 'Patch' },
  { value: 'other', label: 'Other' },
];
const FORGE_LABELS: Record<ForgeKind, string> = { github: 'GitHub', gitea: 'Gitea' };

interface Notice {
  tone: 'good' | 'bad';
  text: string;
  offerRun?: boolean;
}

export default function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useStoredSet('renovate-dashboard:collapsed');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [runRequest, setRunRequest] = useState(0);
  const [, setTick] = useState(0);
  const loadedAt = useRef(0);

  const accept = useCallback((next: Snapshot) => {
    setSnapshot(next);
    loadedAt.current = Date.now();
    // Drop selections that are no longer on a dashboard or are already ticked.
    const selectable = new Set(next.pending.filter(isSelectable).map((item) => item.id));
    setSelected((current) => new Set([...current].filter((id) => selectable.has(id))));
  }, []);

  const load = useCallback(
    async (refresh: boolean) => {
      setLoading(true);
      try {
        accept(await api.snapshot(refresh));
        setError(null);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [accept],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - loadedAt.current > STALE_MS) void load(false);
    };
    document.addEventListener('visibilitychange', onVisible);
    // Keeps "updated 3 min ago" moving.
    const timer = setInterval(() => setTick((tick) => tick + 1), 30_000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [load]);

  const groups = useMemo(
    () =>
      groupByRepo(
        applyFilters(snapshot?.pending ?? [], filters),
        applyFilters(snapshot?.pullRequests ?? [], filters),
        snapshot?.repos ?? [],
      ),
    [snapshot, filters],
  );
  const selectableShown = useMemo(() => groups.flatMap((group) => group.pending.filter(isSelectable)), [groups]);
  const shown = groups.reduce((sum, group) => sum + group.pending.length + group.pullRequests.length, 0);
  const allCollapsed = groups.length > 0 && groups.every((group) => collapsed.has(group.key));
  const filtered = filters.forge !== 'all' || filters.type !== 'all' || filters.query.trim() !== '';

  const toggleCollapsed = useCallback((key: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  const selectMany = useCallback((items: PendingUpdate[], on: boolean) => {
    setNotice(null);
    setSelected((current) => {
      const next = new Set(current);
      for (const item of items) on ? next.add(item.id) : next.delete(item.id);
      return next;
    });
  }, []);

  const toggle = useCallback((id: string) => {
    setNotice(null);
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const check = useCallback(
    async (ids: string[], checked: boolean) => {
      setBusy(true);
      setNotice(null);
      try {
        const response = await api.check(ids, checked);
        accept(response.snapshot);
        const failed = response.results.filter((result) => !result.ok);
        const done = response.results.length - failed.length;
        if (failed.length > 0) {
          setNotice({
            tone: 'bad',
            text: `${done > 0 ? `${done} done. ` : ''}${failed.length} could not be changed: ${failed[0]!.error ?? 'unknown error'}`,
          });
        } else if (checked) {
          setSelected(new Set());
          setNotice({
            tone: 'good',
            text: `${done} ${done === 1 ? 'pull request' : 'pull requests'} requested. Renovate creates ${done === 1 ? 'it' : 'them'} the next time it runs.`,
            offerRun: response.snapshot.runners.length > 0,
          });
        }
      } catch (e) {
        setNotice({ tone: 'bad', text: (e as Error).message });
      } finally {
        setBusy(false);
      }
    },
    [accept],
  );

  const undo = useCallback((id: string) => void check([id], false), [check]);
  const onRunFinished = useCallback(() => void load(true), [load]);

  if (!snapshot) {
    return (
      <main className="page">
        <header className="header">
          <h1>Dependency Updates</h1>
        </header>
        {error ? (
          <div className="banner banner-bad" role="alert">
            <AlertIcon />
            <span>
              Could not load updates: {error}{' '}
              <button type="button" className="link" onClick={() => void load(false)}>
                Try again
              </button>
            </span>
          </div>
        ) : (
          <p className="loading" role="status">
            <Spinner /> Reading repositories…
          </p>
        )}
      </main>
    );
  }

  const queued = snapshot.pending.filter((item) => item.queued).length;
  const count = selected.size;
  const allShownSelected = selectableShown.length > 0 && selectableShown.every((item) => selected.has(item.id));

  return (
    <main className={`page${count > 0 || notice ? ' page-docked' : ''}`}>
      <header className="header">
        <div>
          <h1>
            Dependency Updates
            {snapshot.demo && <span className="badge badge-other">Demo data</span>}
          </h1>
          <p className="subtitle">
            Updated {relativeTime(snapshot.generatedAt) || 'just now'}
            {snapshot.forges.map((forge) => (
              <span key={forge.kind}>
                {' · '}
                <a href={forge.url} target="_blank" rel="noreferrer">
                  {forge.label}
                </a>
                {forge.user ? ` (${forge.user})` : ''}
              </span>
            ))}
          </p>
        </div>
        <button type="button" className="button button-quiet" onClick={() => void load(true)} disabled={loading}>
          {loading ? <Spinner /> : <RefreshIcon />}
          <span>Refresh</span>
        </button>
      </header>

      {error && (
        <div className="banner banner-bad" role="alert">
          <AlertIcon />
          <span>Refresh failed: {error}. Showing the last result.</span>
        </div>
      )}
      {snapshot.forges
        .filter((forge) => forge.error)
        .map((forge) => (
          <div key={forge.kind} className="banner banner-bad" role="alert">
            <AlertIcon />
            <span>
              {forge.label} could not be read: {forge.error}
            </span>
          </div>
        ))}

      <section className="tiles" aria-label="Summary">
        <div className="tile">
          <span className="tile-label">Pending</span>
          <span className={`tile-value${snapshot.pending.length > 0 ? ' tile-accent' : ''}`}>
            {snapshot.pending.length}
          </span>
          {queued > 0 && <span className="tile-note">{queued} queued</span>}
        </div>
        <div className="tile">
          <span className="tile-label">Open PRs</span>
          <span className="tile-value">{snapshot.pullRequests.length}</span>
        </div>
        <div className="tile">
          <span className="tile-label">Repositories</span>
          <span className="tile-value">{snapshot.repos.length}</span>
        </div>
      </section>

      {snapshot.runners.map((runner) => (
        <Runner key={runner.id} runner={runner} requestRun={runRequest} onFinished={onRunFinished} />
      ))}

      <section className="filters" aria-label="Filters">
        {snapshot.forges.length > 1 && (
          <div className="segments" role="group" aria-label="Forge">
            {(['all', ...snapshot.forges.map((forge) => forge.kind)] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={filters.forge === value}
                onClick={() => setFilters((current) => ({ ...current, forge: value }))}
              >
                {value === 'all' ? 'All' : FORGE_LABELS[value]}
              </button>
            ))}
          </div>
        )}
        <div className="segments" role="group" aria-label="Update type">
          {TYPE_FILTERS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={filters.type === value}
              onClick={() => setFilters((current) => ({ ...current, type: value }))}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="search">
          <SearchIcon />
          <input
            type="search"
            placeholder="Search packages and repositories"
            aria-label="Search packages and repositories"
            value={filters.query}
            onChange={(event) => setFilters((current) => ({ ...current, query: event.target.value }))}
          />
        </label>
      </section>

      <section className="card" aria-labelledby="updates-heading">
        <div className="card-head">
          <h2 id="updates-heading">
            Available updates <span className="count">{shown}</span>
          </h2>
          <div className="card-actions">
            {selectableShown.length > 0 && (
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => selectMany(selectableShown, !allShownSelected)}
              >
                {allShownSelected ? 'Select none' : 'Select all pending'}
              </button>
            )}
            {groups.length > 1 && (
              <button
                type="button"
                className="link"
                onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(groups.map((group) => group.key)))}
              >
                {allCollapsed ? 'Expand all' : 'Collapse all'}
              </button>
            )}
          </div>
        </div>
        {groups.length === 0 ? (
          <p className="empty">
            {filtered
              ? 'No updates match these filters.'
              : 'No updates available. Everything Renovate tracks is current.'}
          </p>
        ) : (
          groups.map((group) => (
            <RepoGroupSection
              key={group.key}
              group={group}
              open={!collapsed.has(group.key)}
              selected={selected}
              busy={busy}
              onToggleOpen={toggleCollapsed}
              onToggle={toggle}
              onUndo={undo}
              onSelectMany={selectMany}
            />
          ))
        )}
      </section>

      <details className="card repos">
        <summary>
          <h2>
            Repositories <span className="count">{snapshot.repos.length}</span>
          </h2>
          <span className="muted">
            {snapshot.forges.reduce((sum, forge) => sum + forge.reposSeen, 0)} checked for a Renovate config
          </span>
        </summary>
        {snapshot.repos.length === 0 ? (
          <p className="empty">No repository with a Renovate config was found.</p>
        ) : (
          <ul className="rows">
            {snapshot.repos.map((repo) => (
              <RepoRow key={`${repo.forge}:${repo.fullName}`} repo={repo} />
            ))}
          </ul>
        )}
      </details>

      {(count > 0 || notice) && (
        <div className="dock" role="status" aria-live="polite">
          {count > 0 ? (
            <div className="dock-bar">
              <span className="dock-text">
                {count} selected
                <button type="button" className="link" onClick={() => setSelected(new Set())} disabled={busy}>
                  Clear
                </button>
              </span>
              <button
                type="button"
                className="button button-primary"
                disabled={busy}
                onClick={() => void check([...selected], true)}
              >
                {busy ? <Spinner /> : <CheckIcon />}
                {count === 1 ? 'Request PR' : `Request ${count} PRs`}
              </button>
            </div>
          ) : (
            notice && (
              <div className={`dock-bar dock-${notice.tone}`}>
                <span className="dock-text">
                  {notice.tone === 'good' ? <CheckIcon /> : <AlertIcon />}
                  <span>{notice.text}</span>
                </span>
                <span className="dock-actions">
                  {notice.offerRun && (
                    <button
                      type="button"
                      className="button button-primary"
                      onClick={() => {
                        setRunRequest((value) => value + 1);
                        setNotice(null);
                      }}
                    >
                      Run Renovate now
                    </button>
                  )}
                  <button type="button" className="icon-button" onClick={() => setNotice(null)} aria-label="Dismiss">
                    <CrossIcon />
                  </button>
                </span>
              </div>
            )
          )}
        </div>
      )}
    </main>
  );
}

const isSelectable = (item: PendingUpdate) => item.checkable && !item.queued;

/** A set of strings kept in localStorage, so collapsed repositories stay collapsed across visits. */
function useStoredSet(
  key: string,
): [
  ReadonlySet<string>,
  (next: ReadonlySet<string> | ((current: ReadonlySet<string>) => ReadonlySet<string>)) => void,
] {
  const [value, setValue] = useState<ReadonlySet<string>>(() => {
    try {
      return new Set(JSON.parse(window.localStorage.getItem(key) ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(key, JSON.stringify([...value]));
    } catch {
      // Storage can be unavailable (private mode); the state still works for this visit.
    }
  }, [key, value]);
  return [value, setValue];
}

function RepoGroupSection({
  group,
  open,
  selected,
  busy,
  onToggleOpen,
  onToggle,
  onUndo,
  onSelectMany,
}: {
  group: RepoGroup;
  open: boolean;
  selected: ReadonlySet<string>;
  busy: boolean;
  onToggleOpen: (key: string) => void;
  onToggle: (id: string) => void;
  onUndo: (id: string) => void;
  onSelectMany: (items: PendingUpdate[], on: boolean) => void;
}) {
  const selectable = group.pending.filter(isSelectable);
  const allSelected = selectable.length > 0 && selectable.every((item) => selected.has(item.id));
  const listId = `group-${group.key.replace(/[^a-z0-9]+/gi, '-')}`;
  const prs = group.pullRequests.length;
  return (
    <section className={`group${open ? '' : ' group-closed'}`} aria-label={group.repo}>
      <div className="group-head">
        <button
          type="button"
          className="group-toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => onToggleOpen(group.key)}
        >
          <ChevronIcon />
          <span className="group-name">{group.repo}</span>
          <span className="group-forge">{FORGE_LABELS[group.forge]}</span>
          <span className="group-counts">
            {group.pending.length > 0 && <span>{group.pending.length} pending</span>}
            {prs > 0 && (
              <span>
                {prs} {prs === 1 ? 'PR' : 'PRs'}
              </span>
            )}
          </span>
        </button>
        <span className="group-actions">
          {open && selectable.length > 1 && (
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => onSelectMany(selectable, !allSelected)}
            >
              {allSelected ? 'None' : 'All'}
            </button>
          )}
          {group.url && (
            <a
              className="icon-button"
              href={group.url}
              target="_blank"
              rel="noreferrer"
              title="Open the dependency dashboard"
              aria-label={`Open the dependency dashboard for ${group.repo}`}
            >
              <ExternalIcon />
            </a>
          )}
        </span>
      </div>
      {open && (
        <ul className="rows" id={listId}>
          {group.pullRequests.map((item) => (
            <PullRequestRow key={item.id} item={item} />
          ))}
          {group.pending.map((item) => (
            <PendingRow
              key={item.id}
              item={item}
              selected={selected.has(item.id)}
              busy={busy}
              onToggle={onToggle}
              onUndo={onUndo}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function RepoRow({ repo }: { repo: RepoSummary }) {
  return (
    <li className="row">
      <div className="row-static repo-row">
        <span className="row-main">
          <span className="row-name">
            <a href={repo.dashboardUrl ?? repo.url} target="_blank" rel="noreferrer">
              {repo.fullName}
            </a>
          </span>
          <span className="row-meta">
            <span>{FORGE_LABELS[repo.forge]}</span>
            <span className="state">{repo.configFile}</span>
            {repo.note && <span className="state state-note">{repo.note}</span>}
          </span>
        </span>
        <span className="row-side repo-counts">
          <span>{repo.pending} pending</span>
          <span>
            {repo.openPrs} open {repo.openPrs === 1 ? 'PR' : 'PRs'}
          </span>
        </span>
      </div>
    </li>
  );
}
