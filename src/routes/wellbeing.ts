import { Router } from "express";
import { currentUser, requireAuth } from "../lib/auth.js";
import { prisma } from "../lib/db.js";
import { requestToday } from "../lib/http.js";
import { loadWellbeing } from "../lib/wellbeing.js";
import { reelsReportSchema, screenTimeReportSchema } from "../lib/validation.js";

/**
 * Digital wellbeing data reported by the phone.
 *   GET  /api/wellbeing                 → last 30 days (same shape as bootstrap.wellbeing)
 *   POST /api/wellbeing/screen-time     { days: [{ date, apps: [{ packageName, label, category, minutes, opens }] }] }
 *   POST /api/wellbeing/reels           { days: [{ date, platforms: [{ platform, watched, blocked, minutes }] }] }
 * The phone is the source of truth: values replace what is stored for that day/app.
 */
export const wellbeingRouter = Router();
wellbeingRouter.use(requireAuth);

wellbeingRouter.get("/", async (req, res) => {
  const user = currentUser(req);
  res.json({ wellbeing: await loadWellbeing(user.id, requestToday(req, user.timezone)) });
});

wellbeingRouter.post("/screen-time", async (req, res) => {
  const user = currentUser(req);
  const body = screenTimeReportSchema.parse(req.body);
  let rows = 0;
  // A day is reported whole: replace it with two statements per day (a phone that was offline for days
  // sends many days × many apps, so per-row upserts would blow the transaction timeout).
  const now = new Date();
  await prisma.$transaction(
    body.days.flatMap((day) => {
      rows += day.apps.length;
      return [
        prisma.screenTimeDay.deleteMany({ where: { userId: user.id, date: day.date } }),
        prisma.screenTimeDay.createMany({
          data: day.apps.map((a) => ({
            userId: user.id,
            date: day.date,
            packageName: a.packageName,
            appLabel: a.label,
            category: a.category,
            minutes: a.minutes,
            opens: a.opens,
            updatedAt: now,
          })),
          skipDuplicates: true,
        }),
      ];
    }),
  );
  res.json({ ok: true, rows });
});

wellbeingRouter.post("/reels", async (req, res) => {
  const user = currentUser(req);
  const body = reelsReportSchema.parse(req.body);
  let rows = 0;
  const now = new Date();
  await prisma.$transaction(
    body.days.flatMap((day) => {
      rows += day.platforms.length;
      return [
        prisma.reelStatDay.deleteMany({
          where: { userId: user.id, date: day.date, platform: { in: day.platforms.map((p) => p.platform) } },
        }),
        prisma.reelStatDay.createMany({
          data: day.platforms.map((p) => ({
            userId: user.id,
            date: day.date,
            platform: p.platform,
            watched: p.watched,
            blocked: p.blocked,
            minutes: p.minutes,
            updatedAt: now,
          })),
          skipDuplicates: true,
        }),
      ];
    }),
  );
  res.json({ ok: true, rows });
});
