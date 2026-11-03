-- AlterTable
ALTER TABLE "SlackIntegration" ADD COLUMN     "disconnectedReason" TEXT,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "lastNotifiedAt" TIMESTAMP(3),
ADD COLUMN     "scopes" TEXT,
ADD COLUMN     "webhookUrlEnc" TEXT;
