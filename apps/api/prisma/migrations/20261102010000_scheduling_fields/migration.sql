-- AlterTable
ALTER TABLE "EmailCampaign" ADD COLUMN     "hourlyLimit" INTEGER NOT NULL,
ADD COLUMN     "requestHash" TEXT;

-- AlterTable
ALTER TABLE "ScheduledEmail" ADD COLUMN     "sendAttemptAt" TIMESTAMP(3);
