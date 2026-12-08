-- Focus hub: Focus Guard config, Google Calendar sync, screen time and Reel Score.

-- Focus Guard (app blocking + reels controls), shared by every device.
ALTER TABLE "User" ADD COLUMN "guardConfig" JSONB NOT NULL DEFAULT '{}';

-- Google Calendar event mirrored from a task.
ALTER TABLE "Task" ADD COLUMN "googleEventId" TEXT;
ALTER TABLE "Task" ADD COLUMN "googleImported" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "GoogleAccount" (
    "userId" TEXT NOT NULL,
    "email" TEXT NOT NULL DEFAULT '',
    "refreshToken" TEXT NOT NULL,
    "accessToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "calendarId" TEXT NOT NULL DEFAULT 'primary',
    "syncEnabled" BOOLEAN NOT NULL DEFAULT true,
    "lastSyncAt" TIMESTAMP(3),
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GoogleAccount_pkey" PRIMARY KEY ("userId")
);
ALTER TABLE "GoogleAccount" ADD CONSTRAINT "GoogleAccount_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ScreenTimeDay" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "packageName" TEXT NOT NULL,
    "appLabel" TEXT NOT NULL DEFAULT '',
    "category" TEXT NOT NULL DEFAULT 'other',
    "minutes" INTEGER NOT NULL DEFAULT 0,
    "opens" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ScreenTimeDay_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ScreenTimeDay_userId_date_packageName_key" ON "ScreenTimeDay"("userId", "date", "packageName");
CREATE INDEX "ScreenTimeDay_userId_date_idx" ON "ScreenTimeDay"("userId", "date");
ALTER TABLE "ScreenTimeDay" ADD CONSTRAINT "ScreenTimeDay_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ReelStatDay" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "watched" INTEGER NOT NULL DEFAULT 0,
    "blocked" INTEGER NOT NULL DEFAULT 0,
    "minutes" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ReelStatDay_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReelStatDay_userId_date_platform_key" ON "ReelStatDay"("userId", "date", "platform");
CREATE INDEX "ReelStatDay_userId_date_idx" ON "ReelStatDay"("userId", "date");
ALTER TABLE "ReelStatDay" ADD CONSTRAINT "ReelStatDay_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
