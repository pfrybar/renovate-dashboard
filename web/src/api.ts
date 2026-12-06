import type { CheckResponse, RunnerStatusResponse, Snapshot } from '../../shared/types';

// Relative URLs, so the app works when a reverse proxy serves it under a sub-path.
async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!response.ok) {
    const message = (data as { error?: string } | undefined)?.error;
    throw new Error(message ?? `Request failed (${response.status})`);
  }
  return data as T;
}

const post = (body?: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export const api = {
  snapshot: (refresh = false) => request<Snapshot>(`api/snapshot${refresh ? '?refresh=1' : ''}`),
  check: (ids: string[], checked: boolean) => request<CheckResponse>('api/check', post({ ids, checked })),
  runnerStatus: (id: string) => request<RunnerStatusResponse>(`api/runners/${encodeURIComponent(id)}`),
  runRunner: (id: string) => request<RunnerStatusResponse>(`api/runners/${encodeURIComponent(id)}/run`, post()),
};
