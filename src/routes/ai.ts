import { Router, type Request } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { aiEnabled, breakDownTask, coachLine, planDay, suggestTasks, type PlanCandidate } from "../lib/ai.js";
import { brainDump, forgetMemory, getMemory, insights, planGoal, runChat, type UserCtx } from "../lib/assistant.js";
import { currentUser, requireAuth } from "../lib/auth.js";
import { prisma } from "../lib/db.js";
import { ApiError, requestTimeZone, requestToday } from "../lib/http.js";
import { assertGoalOwned } from "../lib/tasks.js";
import { shiftDate, streakCount } from "../shared/logic.js";

/**
 * Claude-powered helpers. Nothing is saved here: the client shows the ideas and adds the ones the
 * user picks through the normal task / subtask endpoints.
 *   GET  /api/ai                 → { enabled, model }
 *   POST /api/ai/suggest-tasks   { goalId?: string | null, hint?: string } → { suggestions: [{ title, sessions, eisenhower }] }
 *   POST /api/ai/breakdown       { title, notes?, existing?: string[] } → { steps: string[] }
 *   POST /api/ai/plan-day        { note? } → { picks: [{ taskId, why }], newTasks: [{ title, why }] }
 *   GET  /api/ai/coach?period=day|week → { line }
 *   POST /api/ai/chat            { messages: [{ role, content }] } → { reply, actions: AiAction[], remembered: string[] }
 *   POST /api/ai/quick-add       { text, schedule? } → { summary, actions }   (voice / typed brain dump → tasks + money)
 *   GET  /api/ai/insights        → { insights: AiInsight[] }
 *   POST /api/ai/plan-goal       { goalId, deadline?, perWeek?, note? } → { summary, actions }
 *   GET  /api/ai/memory          → { memory: AiMemoryItem[] };  DELETE /api/ai/memory[/:id]
 * AiActions are proposals: the client runs their `requests` through the normal endpoints when the user taps them.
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
  if (recent.length >= config.ai.hourlyLimit) throw new ApiError(429, "You've used the assistant a lot this hour, try again later");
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

const planSchema = z.object({ note: z.string().max(400).optional().default("") });

aiRouter.post("/plan-day", async (req, res) => {
  const user = currentUser(req);
  const { note } = planSchema.parse(req.body ?? {});
  rateLimit(user.id);
  const today = requestToday(req, user.timezone);
  const [tasks, goals] = await Promise.all([
    prisma.task.findMany({
      where: { userId: user.id, completed: false, OR: [{ dueDate: null }, { dueDate: { lte: today } }] },
      include: { goal: { select: { title: true } } },
      orderBy: [{ isPriority: "desc" }, { dueDate: "asc" }, { createdAt: "asc" }],
      take: 60,
    }),
    prisma.goal.findMany({ where: { userId: user.id }, select: { title: true }, take: 12 }),
  ]);
  // Short refs instead of database ids keep the prompt small; mapped back below.
  const refs = new Map<string, string>();
  const candidates: PlanCandidate[] = tasks.map((t, i) => {
    const ref = `t${i + 1}`;
    refs.set(ref, t.id);
    const overdueDays = t.dueDate && t.dueDate < today
      ? Math.round((Date.parse(today + "T00:00:00Z") - Date.parse(t.dueDate + "T00:00:00Z")) / 86_400_000)
      : 0;
    return { ref, title: t.title, goal: t.goal?.title ?? null, overdueDays, queued: t.dueDate === null, isPriority: t.isPriority };
  });
  const plan = await planDay({ candidates, goals: goals.map((g) => g.title), note });
  res.json({
    picks: plan.picks.map((p) => ({ taskId: refs.get(p.ref)!, why: p.why })),
    newTasks: plan.newTasks,
  });
});

const coachSchema = z.object({ period: z.enum(["day", "week"]).optional().default("day") });

aiRouter.get("/coach", async (req, res) => {
  const user = currentUser(req);
  const { period } = coachSchema.parse(req.query);
  rateLimit(user.id);
  const today = requestToday(req, user.timezone);
  const from = shiftDate(today, period === "day" ? -1 : -6);
  const [logs, done, open, overdue, streak] = await Promise.all([
    prisma.pomoLog.findMany({ where: { userId: user.id, date: { gte: from } } }),
    prisma.task.findMany({
      where: { userId: user.id, completed: true, completedAt: { gte: new Date(Date.parse(from + "T00:00:00Z") - 86_400_000) } },
      select: { title: true, completedAt: true },
      take: 40,
    }),
    prisma.task.count({ where: { userId: user.id, completed: false, dueDate: today } }),
    prisma.task.findMany({ where: { userId: user.id, completed: false, dueDate: { lt: today } }, select: { title: true }, take: 5 }),
    prisma.streakDay.findMany({ where: { userId: user.id }, select: { date: true } }),
  ]);
  const byDay = new Map<string, { sessions: number; minutes: number }>();
  for (const l of logs) {
    const d = byDay.get(l.date) ?? { sessions: 0, minutes: 0 };
    d.sessions += l.sessions;
    d.minutes += l.minutes;
    byDay.set(l.date, d);
  }
  const total = [...byDay.values()].reduce((a, d) => ({ sessions: a.sessions + d.sessions, minutes: a.minutes + d.minutes }), { sessions: 0, minutes: 0 });
  const facts = [
    `Focus: ${total.sessions} sessions, ${total.minutes} minutes`,
    `Tasks finished: ${done.length}${done.length ? ` (e.g. ${done.slice(0, 3).map((d) => d.title.slice(0, 60)).join("; ")})` : ""}`,
    `Tasks planned for today still open: ${open}`,
    overdue.length ? `Overdue: ${overdue.map((o) => o.title.slice(0, 60)).join("; ")}` : "Nothing overdue",
    `Current streak: ${streakCount(streak.map((s) => s.date), today)} days`,
  ];
  if (period === "week") {
    const best = [...byDay.entries()].sort((a, b) => b[1].minutes - a[1].minutes)[0];
    if (best) facts.push(`Best focus day: ${best[0]} (${best[1].minutes} min)`);
  }
  res.json({ line: await coachLine({ period, facts, name: user.name.trim().split(/\s+/)[0] ?? "" }) });
});

function ctx(req: Request): UserCtx {
  const user = currentUser(req);
  return {
    id: user.id,
    name: user.name,
    currency: user.currency,
    timeZone: requestTimeZone(req, user.timezone),
    today: requestToday(req, user.timezone),
    pomoWork: user.pomoWork,
  };
}

const chatSchema = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) }))
    .min(1)
    .max(30)
    .refine((m) => m[m.length - 1].role === "user", "the last message must be from the user"),
});

aiRouter.post("/chat", async (req, res) => {
  const { messages } = chatSchema.parse(req.body ?? {});
  rateLimit(currentUser(req).id);
  // The API needs alternating turns starting with the user: merge repeats, drop a leading assistant turn.
  const turns: { role: "user" | "assistant"; content: string }[] = [];
  for (const m of messages) {
    const last = turns[turns.length - 1];
    if (last?.role === m.role) last.content += `\n\n${m.content}`;
    else if (turns.length || m.role === "user") turns.push({ ...m });
  }
  res.json(await runChat(ctx(req), turns));
});

const quickAddSchema = z.object({
  text: z.string().trim().min(1, "is required").max(20000),
  schedule: z.boolean().optional().default(true),
});

aiRouter.post("/quick-add", async (req, res) => {
  const body = quickAddSchema.parse(req.body ?? {});
  rateLimit(currentUser(req).id);
  res.json(await brainDump(ctx(req), body.text, body.schedule));
});

aiRouter.get("/insights", async (req, res) => {
  rateLimit(currentUser(req).id);
  res.json({ insights: await insights(ctx(req)) });
});

const planGoalSchema = z.object({
  goalId: z.string().min(1),
  deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional().default(null),
  perWeek: z.number().int().min(1).max(60).optional().default(8),
  note: z.string().max(500).optional().default(""),
});

aiRouter.post("/plan-goal", async (req, res) => {
  const body = planGoalSchema.parse(req.body ?? {});
  rateLimit(currentUser(req).id);
  res.json(await planGoal(ctx(req), body.goalId, body.deadline, body.perWeek, body.note));
});

aiRouter.get("/memory", async (req, res) => {
  res.json({ memory: await getMemory(currentUser(req).id) });
});

aiRouter.delete("/memory", async (req, res) => {
  res.json({ memory: await forgetMemory(currentUser(req).id, null) });
});

aiRouter.delete("/memory/:id", async (req, res) => {
  res.json({ memory: await forgetMemory(currentUser(req).id, req.params.id) });
});
