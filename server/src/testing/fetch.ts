// A fetch stand-in for forge client tests: routes requests to a handler and records them.

export interface RecordedRequest {
  method: string;
  url: URL;
  path: string;
  body: any;
  headers: Record<string, string>;
}

export type Handler = (request: RecordedRequest) => unknown;

export class StatusResponse {
  constructor(
    readonly status: number,
    readonly body: unknown = undefined,
    readonly headers: Record<string, string> = {},
  ) {}
}

export function fakeFetch(handler: Handler): { fetch: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const request: RecordedRequest = {
      method: init?.method ?? 'GET',
      url,
      path: url.pathname,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    requests.push(request);
    const result = handler(request);
    if (result instanceof StatusResponse) {
      const hasBody = result.body !== undefined && result.status !== 204;
      return new Response(hasBody ? JSON.stringify(result.body) : null, {
        status: result.status,
        headers: result.headers,
      });
    }
    if (result === undefined) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(result), { status: 200 });
  };
  return { fetch: impl as typeof fetch, requests };
}
