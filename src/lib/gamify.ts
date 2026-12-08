import type { Prisma } from "@prisma/client";
import { getLevelInfo } from "../shared/logic.js";
import type { XpEvent } from "../shared/types.js";

type Tx = Prisma.TransactionClient;

/** Adds (or with a negative amount, removes) XP. Never drops below 0. */
export async function awardXp(tx: Tx, userId: string, amount: number, reason: string): Promise<XpEvent> {
  // Atomic increment: concurrent awards (a session finishing while a task is ticked) must not overwrite each other.
  const after = await tx.user.update({ where: { id: userId }, data: { xp: { increment: amount } }, select: { xp: true } });
  let total = after.xp;
  if (total < 0) {
    await tx.user.update({ where: { id: userId }, data: { xp: 0 } });
    total = 0;
  }
  const beforeXp = Math.max(0, after.xp - amount);
  const prevLevel = getLevelInfo(beforeXp).level;
  const level = getLevelInfo(total).level;
  return { amount: total - beforeXp, reason, total, level, leveledUp: level > prevLevel };
}

export async function markStreak(tx: Tx, userId: string, date: string) {
  await tx.streakDay.upsert({
    where: { userId_date: { userId, date } },
    create: { userId, date },
    update: {},
  });
}
