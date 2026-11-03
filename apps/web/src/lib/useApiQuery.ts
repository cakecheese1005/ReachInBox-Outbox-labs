// Tiny data-fetching hook: loading / error / data for one request, cancelled when the key
// changes or the component unmounts. Previous data stays visible while a new page loads
// (no flashing during pagination). No caching library needed for this app's size.
import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { toApiError, type ApiError } from './errors';

export interface QueryState<T> {
  data: T | undefined;
  error: ApiError | undefined;
  /** First load (nothing to show yet). */
  isLoading: boolean;
  /** Any request in flight, including refetches. */
  isFetching: boolean;
  refetch: () => void;
}

interface Settled<T> {
  /** Which request produced this result. */
  token: string | null;
  data?: T;
  error?: ApiError;
}

/**
 * @param key  Everything the request depends on, serialized (e.g. `sent:2`).
 *             A new key triggers a new request. `null` disables the query.
 */
export function useApiQuery<T>(
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
): QueryState<T> {
  const [nonce, setNonce] = useState(0);
  const [settled, setSettled] = useState<Settled<T>>({ token: null });
  const token = key === null ? null : `${key}#${nonce}`;

  // Always calls the latest fetcher without making it an effect dependency.
  const run = useEffectEvent((signal: AbortSignal) => fetcher(signal));

  useEffect(() => {
    if (token === null) return;
    const controller = new AbortController();
    run(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setSettled({ token, data });
      },
      (err: unknown) => {
        if (!controller.signal.aborted) {
          setSettled((prev) => ({ token, data: prev.data, error: toApiError(err) }));
        }
      },
    );
    return () => controller.abort();
  }, [token]);

  const refetch = useCallback(() => setNonce((n) => n + 1), []);

  // "In flight" is derived, not stored: the latest settled result is for an older request.
  const isFetching = token !== null && settled.token !== token;
  const error = settled.token === token ? settled.error : undefined;
  return {
    data: settled.data,
    error,
    isLoading: isFetching && settled.data === undefined,
    isFetching,
    refetch,
  };
}
