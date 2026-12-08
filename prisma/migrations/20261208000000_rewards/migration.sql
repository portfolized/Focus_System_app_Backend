-- Personal rewards bought with finished focus sessions: { items: [{ id, title, cost }], spent, history: [{ rewardId, title, cost, at }] }
ALTER TABLE "User" ADD COLUMN "rewards" JSONB NOT NULL DEFAULT '{}';
