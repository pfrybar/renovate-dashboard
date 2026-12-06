import { useCallback, useEffect, useRef, useState } from 'react';
import type { RunnerInfo, RunnerStatusResponse, WorkflowRunInfo } from '../../../shared/types';
import { api } from '../api';
import { relativeTime } from '../filters';
import { AlertIcon, CheckIcon, CrossIcon, PlayIcon, Spinner } from './Icons';

const POLL_MS = 4000;

const isActive = (run: WorkflowRunInfo | null | undefined) => run?.state === 'queued' || run?.state === 'running';

function describe(run: WorkflowRunInfo | null): { text: string; tone: 'idle' | 'active' | 'good' | 'bad' } {
  if (!run) return { text: 'No runs yet', tone: 'idle' };
  switch (run.state) {
    case 'queued':
      return { text: 'Waiting for a runner', tone: 'active' };
    case 'running':
      return { text: `Running, started ${relativeTime(run.startedAt) || 'just now'}`, tone: 'active' };
    case 'success':
      return { text: `Last run succeeded ${relativeTime(run.finishedAt ?? run.startedAt)}`, tone: 'good' };
    case 'failure':
      return { text: `Last run failed ${relativeTime(run.finishedAt ?? run.startedAt)}`, tone: 'bad' };
    case 'cancelled':
      return { text: `Last run was cancelled ${relativeTime(run.finishedAt ?? run.startedAt)}`, tone: 'bad' };
    default:
      return { text: 'Last run status unknown', tone: 'idle' };
  }
}

/**
 * Shows the workflow that runs Renovate and lets the user start it.
 * `requestRun` changes when the parent wants a run started (after approving updates).
 */
export function Runner({
  runner,
  requestRun,
  onFinished,
}: {
  runner: RunnerInfo;
  requestRun: number;
  onFinished: () => void;
}) {
  const [status, setStatus] = useState<RunnerStatusResponse | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasActive = useRef(false);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  const accept = useCallback((next: RunnerStatusResponse) => {
    setStatus(next);
    setError(next.error ?? null);
    const active = isActive(next.run);
    if (wasActive.current && !active) finished.current();
    wasActive.current = active;
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .runnerStatus(runner.id)
      .then((next) => !cancelled && accept(next))
      .catch((e: Error) => !cancelled && setError(e.message));
    return () => {
      cancelled = true;
    };
  }, [runner.id, accept]);

  const active = isActive(status?.run);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      api
        .runnerStatus(runner.id)
        .then(accept)
        .catch((e: Error) => setError(e.message));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [active, runner.id, accept]);

  const start = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      accept(await api.runRunner(runner.id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  }, [runner.id, accept]);

  const lastRequest = useRef(requestRun);
  useEffect(() => {
    if (requestRun !== lastRequest.current) {
      lastRequest.current = requestRun;
      void start();
    }
  }, [requestRun, start]);

  const { text, tone } = describe(status?.run ?? null);
  const link = status?.run?.url ?? runner.url;

  return (
    <div className="runner">
      <div className="runner-text">
        <span className="runner-title">
          Renovate
          <a href={runner.url} target="_blank" rel="noreferrer" className="runner-source">
            {runner.forge === 'github' ? 'GitHub' : 'Gitea'} / {runner.repo}
          </a>
        </span>
        {error ? (
          <span className="runner-status tone-bad">
            <AlertIcon size={14} />
            {error}
          </span>
        ) : status ? (
          <a className={`runner-status tone-${tone}`} href={link} target="_blank" rel="noreferrer">
            {tone === 'active' && <Spinner size={14} />}
            {tone === 'good' && <CheckIcon size={14} />}
            {tone === 'bad' && <CrossIcon size={14} />}
            {text}
          </a>
        ) : (
          <span className="runner-status tone-idle">Checking the last run…</span>
        )}
      </div>
      <button type="button" className="button" onClick={() => void start()} disabled={starting || active}>
        {starting || active ? <Spinner size={14} /> : <PlayIcon size={14} />}
        {active ? 'Running' : 'Run Renovate'}
      </button>
    </div>
  );
}
