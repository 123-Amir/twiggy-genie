/** The only way this server touches commerce data: the Commerce API, with the caller's own token. */
export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi(baseUrl: string, token: string, timeoutMs: number) {
  return async function api<T = any>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    let res: Response;
    let data: any;
    try {
      res = await fetch(new URL(path, baseUrl), {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      data = await res.json();
    } catch {
      throw new ApiError(503, 'UPSTREAM_UNAVAILABLE',
        'Twiggy did not respond. The action may or may not have happened; check the cart or order status before retrying.');
    }
    if (!res.ok) {
      const e = data?.error ?? {};
      throw new ApiError(res.status, e.code ?? 'UPSTREAM_ERROR', e.message ?? 'Request failed', e.details);
    }
    return data as T;
  };
}

export const query = (params: Record<string, unknown>) => {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) q.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  return q.size ? `?${q}` : '';
};
