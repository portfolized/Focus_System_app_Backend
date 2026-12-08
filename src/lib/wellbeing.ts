import { shiftDate } from "../shared/logic.js";
import type { AppCategory, ReelPlatform, WellbeingDTO } from "../shared/types.js";
import { prisma } from "./db.js";

export const WELLBEING_DAYS = 30;
/** Apps listed per day; the rest of that day's time is folded into one "Other apps" row so totals stay exact. */
export const APPS_PER_DAY = 15;

/** Screen time + Reel Score for the last 30 days, as the clients render them (part of bootstrap, so bounded). */
export async function loadWellbeing(userId: string, today: string): Promise<WellbeingDTO> {
  const from = shiftDate(today, -(WELLBEING_DAYS - 1));
  const [rows, reels] = await Promise.all([
    prisma.screenTimeDay.findMany({
      where: { userId, date: { gte: from } },
      orderBy: [{ date: "asc" }, { minutes: "desc" }],
    }),
    prisma.reelStatDay.findMany({ where: { userId, date: { gte: from } }, orderBy: { date: "asc" } }),
  ]);
  const screenTime: WellbeingDTO["screenTime"] = [];
  let dayCount = 0;
  let rest: WellbeingDTO["screenTime"][number] | null = null;
  for (const r of rows) {
    if (screenTime.length && screenTime[screenTime.length - 1].date !== r.date) dayCount = 0;
    if (dayCount >= APPS_PER_DAY) {
      if (!rest || rest.date !== r.date) {
        rest = { date: r.date, packageName: "other", appLabel: "Other apps", category: "other", minutes: 0, opens: 0 };
        screenTime.push(rest);
      }
      rest.minutes += r.minutes;
      rest.opens += r.opens;
      continue;
    }
    dayCount++;
    screenTime.push({
      date: r.date,
      packageName: r.packageName,
      appLabel: r.appLabel,
      category: r.category as AppCategory,
      minutes: r.minutes,
      opens: r.opens,
    });
  }
  const latest = [...rows, ...reels].reduce<Date | null>(
    (m, r) => (m && m.getTime() > r.updatedAt.getTime() ? m : r.updatedAt),
    null,
  );
  return {
    screenTime,
    reels: reels.map((r) => ({
      date: r.date,
      platform: r.platform as ReelPlatform,
      watched: r.watched,
      blocked: r.blocked,
      minutes: r.minutes,
    })),
    lastReportAt: latest?.toISOString() ?? null,
  };
}
