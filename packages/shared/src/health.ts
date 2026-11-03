export const DEPENDENCIES = ['postgres', 'redis', 'elasticsearch'] as const;
export type DependencyName = (typeof DEPENDENCIES)[number];

export type HealthState = 'up' | 'down';

export interface DependencyHealth {
  name: DependencyName;
  status: HealthState;
  latencyMs: number;
  /** Present only when status is "down". */
  error?: string;
  /** Extra, dependency-specific info (e.g. ES cluster status). */
  details?: Record<string, unknown>;
}

export interface LivenessResponse {
  status: 'ok';
  service: 'api';
  uptimeSec: number;
  timestamp: string;
}

export interface ReadinessResponse {
  status: 'ok' | 'degraded';
  timestamp: string;
  dependencies: DependencyHealth[];
}
