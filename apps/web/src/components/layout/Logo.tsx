export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className="grid h-8 w-8 place-items-center rounded-lg bg-ink-900 text-sm font-bold text-white">
        RI
      </span>
      {!compact && <span className="text-base font-semibold tracking-tight">ReachInbox</span>}
    </span>
  );
}
