import axios from 'axios';
import type { ApiErrorBody } from '@reachinbox/shared';

export interface ApiError {
  /** HTTP status, or 0 for network errors / timeouts. */
  status: number;
  /** Backend error code (e.g. VALIDATION_ERROR), or NETWORK_ERROR / UNKNOWN. */
  code: string;
  message: string;
  details?: unknown;
}

/** Normalizes anything thrown by the API client into one shape for the UI. */
export function toApiError(err: unknown): ApiError {
  if (axios.isAxiosError(err)) {
    if (!err.response) {
      return {
        status: 0,
        code: 'NETWORK_ERROR',
        message:
          err.code === 'ECONNABORTED'
            ? 'The server took too long to respond. Please try again.'
            : 'Cannot reach the server. Check that the API is running and try again.',
      };
    }
    const body = err.response.data as Partial<ApiErrorBody> | undefined;
    return {
      status: err.response.status,
      code: body?.error?.code ?? `HTTP_${err.response.status}`,
      message: body?.error?.message ?? `Request failed (${err.response.status})`,
      details: body?.error?.details,
    };
  }
  return { status: 0, code: 'UNKNOWN', message: err instanceof Error ? err.message : String(err) };
}

/** Field-level messages from a 400 VALIDATION_ERROR (`details: [{ path, message }]`). */
export function validationMessages(error: ApiError): string[] {
  if (error.code !== 'VALIDATION_ERROR' || !Array.isArray(error.details)) return [];
  return (error.details as { path?: string; message?: string }[]).map((d) =>
    d.path ? `${d.path}: ${d.message ?? 'invalid'}` : (d.message ?? 'invalid'),
  );
}
