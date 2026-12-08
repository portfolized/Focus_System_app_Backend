-- What the AI assistant has learned about the user.
ALTER TABLE "User" ADD COLUMN "aiMemory" JSONB NOT NULL DEFAULT '[]';
