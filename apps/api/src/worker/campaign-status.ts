// Campaign status is derived from its emails:
//   SCHEDULED → RUNNING (first email claimed) → COMPLETED (no SCHEDULED/PROCESSING left)
import { prisma } from '../lib/prisma.js';
import { CampaignStatus } from '../generated/prisma/client.js';

export async function markCampaignRunning(campaignId: string): Promise<void> {
  await prisma.emailCampaign.updateMany({
    where: { id: campaignId, status: CampaignStatus.SCHEDULED },
    data: { status: CampaignStatus.RUNNING },
  });
}

/** Single atomic statement, so concurrent workers finishing the last emails can't race. */
export async function refreshCampaignCompletion(campaignId: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "EmailCampaign"
    SET "status" = 'COMPLETED', "updatedAt" = NOW()
    WHERE "id" = ${campaignId}::uuid
      AND "status" IN ('SCHEDULED', 'RUNNING')
      AND NOT EXISTS (
        SELECT 1 FROM "ScheduledEmail"
        WHERE "campaignId" = ${campaignId}::uuid
          AND "status" IN ('SCHEDULED', 'PROCESSING')
      )`;
}
