// Queue reconciliation: make Redis agree with PostgreSQL.
//
// Every SCHEDULED or PROCESSING email row must have a live (waiting/delayed/active) job.
// Rows can end up without one if:
//   • the API crashed after the DB commit but before enqueueing,
//   • Redis lost recent writes (AOF fsyncs every second) or was wiped,
//   • a finished job was removed/retained while the row still says pending.
//
// This runs ONCE on API start, once on worker start, and when the worker's Redis
// connection comes back after an outage. It is event-driven, not a timer, so it isn't
// polling or cron. It's idempotent: running it twice adds nothing the second time.
import { prisma } from '../lib/prisma.js';
import { createLogger } from '../lib/logger.js';
import { EmailStatus } from '../generated/prisma/client.js';
import { enqueueEmails, getEmailQueue, type EnqueueableEmail } from './email.queue.js';

const log = createLogger('reconcile');
const PAGE = 1000;

export interface ReconcileResult {
  scanned: number;
  enqueued: number;
  replacedFinishedJobs: number;
}

export async function reconcileQueue(reason: string): Promise<ReconcileResult> {
  const queue = getEmailQueue();
  const result: ReconcileResult = { scanned: 0, enqueued: 0, replacedFinishedJobs: 0 };
  let cursor: string | undefined;

  for (;;) {
    const rows = await prisma.scheduledEmail.findMany({
      where: { status: { in: [EmailStatus.SCHEDULED, EmailStatus.PROCESSING] } },
      select: { id: true, scheduledAt: true },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (rows.length === 0) break;
    cursor = rows.at(-1)!.id;
    result.scanned += rows.length;

    const missing: EnqueueableEmail[] = [];
    await Promise.all(
      rows.map(async (row) => {
        const job = await queue.getJob(row.id);
        if (!job) return missing.push(row);
        const state = await job.getState();
        // A finished job won't run again, but the row still needs sending: replace it.
        if (state === 'completed' || state === 'failed') {
          await job.remove();
          result.replacedFinishedJobs++;
          missing.push(row);
        }
      }),
    );

    if (missing.length > 0) {
      await enqueueEmails(missing);
      result.enqueued += missing.length;
    }
    if (rows.length < PAGE) break;
  }

  const level = result.enqueued > 0 ? 'warn' : 'info';
  log[level]({ reason, ...result }, 'queue reconciliation finished');
  return result;
}
