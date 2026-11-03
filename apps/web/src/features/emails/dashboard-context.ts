import { createContext, useContext } from 'react';
import type { EmailListView } from '@reachinbox/shared';

export type EmailCounts = Record<EmailListView, number>;

export interface DashboardContextValue {
  /** Totals per tab for the sidebar; null until first loaded. */
  counts: EmailCounts | null;
  /** Bumped whenever email data may have changed (new campaign, manual refresh). Lists
   *  include it in their query key, so they refetch. */
  dataVersion: number;
  invalidate: () => void;
}

export const DashboardContext = createContext<DashboardContextValue | null>(null);

export function useDashboard(): DashboardContextValue {
  const ctx = useContext(DashboardContext);
  if (!ctx) throw new Error('useDashboard must be used inside <AppLayout>');
  return ctx;
}
