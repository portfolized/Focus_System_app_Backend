import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { aiEnabled, breakDownTask, suggestTasks } from "../lib/ai.js";
import { currentUser, requireAuth } from "../lib/auth.js";
import { prisma } from "../lib/db.js";
import { ApiError, requestToday } from "../lib/http.js";
import { assertGoalOwned } from "../lib/tasks.js";

/**
 * Claude-powered helpers. Nothing is saved here: the client shows the ideas and adds the ones the
 * user picks through the normal task / subtask endpoints.
 *   GET  /api/ai                 → { enabled, model }
 *   POST /api/ai/suggest-tasks   { goalId?: string | null, hint?: string } → { suggestions: [{ title, sessions, eisenhower }] }
 *   POST /api/ai/breakdown       { title, notes?, existing?: string[] } → { steps: string[] }
 */
export const aiRouter = Router();
aiRouter.use(requireAuth);

aiRouter.get("/", (_req, res) => {
  res.json({ enabled: aiEnabled(), model: aiEnabled() ? config.ai.model : null });
});

// Best-effort per-user limit (in memory; each serverless instance counts on its own).
const hits = new Map<string, number[]>();
function rateLimit(userId: string) {
  const now = Date.now();
  const recent = (hits.get(userId) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= config.ai.hourlyLimit) throw new ApiError(429, "That's a lot of suggestions for one hour, try again later");
  recent.push(now);
  hits.set(userId, recent);
}

const suggestSchema = z.object({
  goalId: z.string().nullable().optional(),
  hint: z.string().max(500).optional().default(""),
});

aiRouter.post("/suggest-tasks", async (req, res) => {
  const user = currentUser(req);
  const body = suggestSchema.parse(req.body ?? {});
  const goalId = body.goalId || null;
  await assertGoalOwned(user.id, goalId);
  rateLimit(user.id);
  const today = requestToday(req, user.timezone);
  const [goal, open, done, todays] = await Promise.all([
    goalId ? prisma.goal.findFirst({ where: { id: goalId, userId: user.id }, select: { title: true } }) : null,
    prisma.task.findMany({
      where: { userId: user.id, completed: false, ...(goalId ? { goalId } : {}) },
      orderBy: { createdAt: "desc" },
      take: 40,
      select: { title: true },
    }),
    prisma.task.findMany({
      where: { userId: user.id, completed: true, ...(goalId ? { goalId } : {}) },
      orderBy: { completedAt: "desc" },
      take: 10,
      select: { title: true },
    }),
    prisma.task.findMany({ where: { userId: user.id, dueDate: today }, take: 30, select: { title: true } }),
  ]);
  const suggestions = await suggestTasks({
    goalTitle: goal?.title ?? null,
    openTasks: open.map((t) => t.title),
    doneTasks: done.map((t) => t.title),
    todayTasks: todays.map((t) => t.title),
    hint: body.hint,
  });
  res.json({ suggestions });
});

const breakdownSchema = z.object({
  title: z.string().trim().min(1, "is required").max(300),
  notes: z.string().max(5000).optional().default(""),
  existing: z.array(z.string().max(300)).max(50).optional().default([]),
});

aiRouter.post("/breakdown", async (req, res) => {
  const user = currentUser(req);
  const body = breakdownSchema.parse(req.body ?? {});
  rateLimit(user.id);
  res.json({ steps: await breakDownTask(body) });
});
