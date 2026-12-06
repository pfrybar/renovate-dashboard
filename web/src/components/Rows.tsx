import type { ReactNode } from 'react';
import type { CiState, PendingUpdate, PullRequestItem, UpdateSummary, UpdateType } from '../../../shared/types';
import { SECTION_LABELS } from '../../../shared/types';
import { relativeTime } from '../filters';
import { CheckIcon, ClockIcon, DashIcon, ExternalIcon, PullRequestIcon, ShieldIcon } from './Icons';

const TYPE_LABELS: Record<UpdateType, string> = {
  major: 'Major',
  minor: 'Minor',
  patch: 'Patch',
  digest: 'Digest',
  pin: 'Pin',
  lockfile: 'Lock file',
  other: 'Update',
};

function Versions({ item }: { item: UpdateSummary }) {
  if (item.to) {
    return (
      <span className="versions">
        {item.from && <span className="version">{item.from}</span>}
        <span className="arrow" aria-label="to">
          →
        </span>
        <span className="version version-new">{item.to}</span>
      </span>
    );
  }
  if (item.deps.length > 1) return <span className="versions muted">{item.deps.length} packages</span>;
  return <span className="versions" />;
}

/** Name on the left; version change and type on the right, in the same place on every row. */
function Body({ item, children }: { item: UpdateSummary & { title: string }; children: ReactNode }) {
  return (
    <>
      <span className="row-main">
        <span className="row-name" title={item.title}>
          {item.name}
          {item.security && (
            <span className="badge badge-security">
              <ShieldIcon size={12} />
              Security
            </span>
          )}
        </span>
        <span className="row-meta">{children}</span>
      </span>
      <span className="row-side">
        <Versions item={item} />
        <span className={`badge badge-type badge-${item.updateType}`}>{TYPE_LABELS[item.updateType]}</span>
      </span>
    </>
  );
}

export function PendingRow({
  item,
  selected,
  busy,
  onToggle,
  onUndo,
}: {
  item: PendingUpdate;
  selected: boolean;
  busy: boolean;
  onToggle: (id: string) => void;
  onUndo: (id: string) => void;
}) {
  const body = (
    <Body item={item}>
      {item.queued ? (
        <span className="state state-queued">
          <ClockIcon size={13} />
          PR requested, waiting for the next Renovate run
        </span>
      ) : (
        <span className="state">{SECTION_LABELS[item.section]}</span>
      )}
    </Body>
  );

  if (item.checkable && !item.queued) {
    return (
      <li className={`row row-pending row-selectable${selected ? ' row-selected' : ''}`}>
        <label>
          <input
            type="checkbox"
            checked={selected}
            disabled={busy}
            onChange={() => onToggle(item.id)}
            aria-label={`Request a pull request for ${item.name}`}
          />
          <span className="lead check" aria-hidden="true">
            <CheckIcon size={14} />
          </span>
          {body}
          <span className="row-action" />
        </label>
      </li>
    );
  }

  return (
    <li className={`row row-pending${item.queued ? ' row-queued' : ''}`}>
      <div className="row-static">
        {item.queued ? (
          <button
            type="button"
            className="lead check check-queued"
            disabled={busy}
            onClick={() => onUndo(item.id)}
            title="Cancel the request"
            aria-label={`Cancel the pull request for ${item.name}`}
          >
            <CheckIcon size={14} />
          </button>
        ) : (
          <span className="lead check check-none" title="Handle this one on the dashboard itself" aria-hidden="true">
            <DashIcon size={14} />
          </span>
        )}
        {body}
        {item.checkable ? (
          <span className="row-action" />
        ) : (
          <a
            className="row-action icon-button"
            href={item.dashboardUrl}
            target="_blank"
            rel="noreferrer"
            title="Open the dashboard"
            aria-label={`Open the dashboard for ${item.name}`}
          >
            <ExternalIcon />
          </a>
        )}
      </div>
    </li>
  );
}

const CI_LABELS: Record<CiState, string> = {
  success: 'Checks passing',
  failure: 'Checks failing',
  pending: 'Checks running',
  none: 'No checks',
};

export function PullRequestRow({ item }: { item: PullRequestItem }) {
  const opened = relativeTime(item.createdAt);
  return (
    <li className="row row-pr">
      <div className="row-static">
        <span className={`lead pr-mark ci-${item.ci}`} title={`Pull request open. ${CI_LABELS[item.ci]}`}>
          <PullRequestIcon size={15} />
        </span>
        <Body item={item}>
          <span className="state state-pr">PR #{item.number}</span>
          <span className={`state state-ci-${item.ci}`}>{CI_LABELS[item.ci]}</span>
          {item.draft && <span className="state">Draft</span>}
          {opened && <span className="state">Opened {opened}</span>}
        </Body>
        <a
          className="row-action icon-button"
          href={item.url}
          target="_blank"
          rel="noreferrer"
          title={`Open pull request #${item.number}`}
          aria-label={`Open pull request #${item.number} for ${item.name}`}
        >
          <ExternalIcon />
        </a>
      </div>
    </li>
  );
}
