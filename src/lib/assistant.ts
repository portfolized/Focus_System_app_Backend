import type { MessageParam, Tool, ToolResultBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { z as z4 } from "zod/v4";
import { config } from "../config.js";
import { aiError, anthropic } from "./ai.js";
import { prisma } from "./db.js";
import { financeFacts, financeSummary, shiftMonth, toTransactionDTO } from "./finance.js";
import { ApiError } from "./http.js";
import { budgetSchema, taskCreateSchema, taskUpdateSchema, savingsCreateSchema, savingsMoveSchema, txCreateSchema } from "./validation.js";
import { minutesNowInTz, pad2, shiftDate, streakCount } from "../shared/logic.js";
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES, type AiAction, type AiInsight, type AiMemoryItem } from "../shared/types.js";
import type { Prisma } from "@prisma/client";

/**
 * The AI assistant: a small agent on the cheap model. It reads the user's data through tools
 * (all scoped to the user) and proposes changes as AiActions. Nothing is written here: the user
 * taps an action and the client sends its requests through the normal, validated endpoints.
 */

export type ChatTurn = { role: "user" | "assistant"; content: string };

export interface UserCtx {
  id: string;
  name: string;
  currency: string;
  timeZone: string;
  today: string;
  pomoWork: number;
}

const MAX_STEPS = 5;
const MAX_ACTIONS = 12;

const money = (cents: number, currency: string) => {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
};
const nowHHMM = (tz: string) => {
  const m = minutesNowInTz(tz);
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
};
const toCents = (major: number) => Math.round(major * 100);
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? "";
const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** "2026-12-10" → "Thu 10 Dec" (day-first, like the clients). */
const dayLabel = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const when = (date: string | null | undefined, today: string) =>
  date === null ? "someday" : !date || date === today ? "today" : date === shiftDate(today, 1) ? "tomorrow" : dayLabel(date);

// ---------------------------------------------------------------- data views (also used as tool results)

async function taskLines(u: UserCtx, scope: string, goalId?: string) {
  const t = u.today;
  const where =
    scope === "overdue" ? { dueDate: { lt: t }, completed: false }
    : scope === "today" ? { dueDate: t }
    : scope === "upcoming" ? { dueDate: { gt: t, lte: shiftDate(t, 14) }, completed: false }
    : scope === "someday" ? { dueDate: null, completed: false }
    : scope === "done_recent" ? { completed: true }
    : { completed: false };
  const tasks = await prisma.task.findMany({
    where: { userId: u.id, ...where, ...(goalId ? { goalId } : {}) },
    include: { goal: { select: { title: true } } },
    orderBy: scope === "done_recent" ? [{ completedAt: "desc" }] : [{ dueDate: "asc" }, { startTime: "asc" }, { createdAt: "asc" }],
    take: 50,
  });
  if (!tasks.length) return `No tasks (${scope}).`;
  return tasks
    .map((x) => {
      const bits = [
        x.completed ? "done" : "",
        x.dueDate === null ? "someday" : x.dueDate,
        x.startTime ? `${x.startTime}${x.endTime ? `-${x.endTime}` : ""}` : "",
        x.isPriority ? "priority" : "",
        x.goal ? `goal "${x.goal.title}"` : "",
      ].filter(Boolean);
      return `[${x.id}] ${short(x.title, 120)} (${bits.join(", ")})`;
    })
    .join("\n");
}

async function focusStats(u: UserCtx, days: number) {
  const from = shiftDate(u.today, -(days - 1));
  const [logs, streak] = await Promise.all([
    prisma.pomoLog.findMany({ where: { userId: u.id, date: { gte: from } }, orderBy: { date: "asc" } }),
    prisma.streakDay.findMany({ where: { userId: u.id }, select: { date: true } }),
  ]);
  const byDay = new Map<string, { s: number; m: number }>();
  for (const l of logs) {
    const d = byDay.get(l.date) ?? { s: 0, m: 0 };
    d.s += l.sessions;
    d.m += l.minutes;
    byDay.set(l.date, d);
  }
  const total = [...byDay.values()].reduce((a, d) => ({ s: a.s + d.s, m: a.m + d.m }), { s: 0, m: 0 });
  const weekday = new Map<string, number>();
  for (const [date, d] of byDay) {
    const wd = new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
    weekday.set(wd, (weekday.get(wd) ?? 0) + d.m);
  }
  return [
    `Last ${days} days: ${total.s} focus sessions, ${total.m} minutes, active on ${byDay.size} days. Streak ${streakCount(streak.map((s) => s.date), u.today)} days.`,
    `Minutes by weekday: ${[...weekday].map(([d, m]) => `${d} ${m}`).join(", ") || "none"}.`,
    `Per day: ${[...byDay].map(([d, v]) => `${d} ${v.m}m`).join(", ") || "none"}.`,
  ].join("\n");
}

async function goalLines(u: UserCtx) {
  const goals = await prisma.goal.findMany({
    where: { userId: u.id },
    include: { tasks: { select: { completed: true } } },
    orderBy: { sortOrder: "asc" },
    take: 30,
  });
  if (!goals.length) return "No goals.";
  return goals
    .map((g) => `[${g.id}] ${g.title} (${g.tasks.filter((t) => t.completed).length}/${g.tasks.length} tasks done)`)
    .join("\n");
}

async function accountLines(u: UserCtx) {
  const accounts = await prisma.financeAccount.findMany({ where: { userId: u.id, archived: false }, select: { id: true, name: true, type: true } });
  return accounts.length ? accounts.map((a) => `[${a.id}] ${a.name} (${a.type})`).join("\n") : "No accounts (transactions can have no account).";
}

// ---------------------------------------------------------------- memory: what the assistant learns about the user

const MAX_MEMORY = 60;

export function normalizeMemory(v: unknown): AiMemoryItem[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((m) =>
    m && typeof m === "object" && typeof m.id === "string" && typeof m.text === "string"
      ? [{ id: m.id, text: m.text, at: typeof m.at === "string" ? m.at : "" }]
      : [],
  );
}

export async function getMemory(userId: string) {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { aiMemory: true } });
  return normalizeMemory(u?.aiMemory);
}

async function saveMemory(userId: string, items: AiMemoryItem[]) {
  await prisma.user.update({
    where: { id: userId },
    data: { aiMemory: items.slice(-MAX_MEMORY) as unknown as Prisma.InputJsonValue },
  });
}

export async function forgetMemory(userId: string, id: string | null) {
  const items = id ? (await getMemory(userId)).filter((m) => m.id !== id) : [];
  await saveMemory(userId, items);
  return items;
}

async function remember(u: UserCtx, text: string, replaces?: string) {
  const fact = text.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!fact) throw new ApiError(400, "Empty fact");
  let items = await getMemory(u.id);
  if (replaces) items = items.filter((m) => m.id !== replaces);
  if (items.some((m) => m.text.toLowerCase() === fact.toLowerCase())) return null;
  const item = { id: randomUUID().slice(0, 8), text: fact, at: u.today };
  await saveMemory(u.id, [...items, item]);
  return item;
}

async function focusStatus(u: UserCtx) {
  const [f, user, logs] = await Promise.all([
    prisma.focusState.findUnique({ where: { userId: u.id } }),
    prisma.user.findUnique({ where: { id: u.id }, select: { customBreaks: true } }),
    prisma.pomoLog.findMany({ where: { userId: u.id, date: u.today }, select: { sessions: true, minutes: true } }),
  ]);
  const done = logs.reduce((a, l) => ({ s: a.s + l.sessions, m: a.m + l.minutes }), { s: 0, m: 0 });
  const ideas = Array.isArray(user?.customBreaks)
    ? (user.customBreaks as { title?: unknown }[]).flatMap((b) => (typeof b?.title === "string" ? [b.title] : []))
    : [];
  let state = "idle, ready to start a focus session";
  if (f) {
    const ended = f.running && f.endsAt && f.endsAt.getTime() <= Date.now();
    const left = f.running && f.endsAt ? Math.max(0, Math.round((f.endsAt.getTime() - Date.now()) / 60000)) : Math.round(f.secondsLeft / 60);
    if (f.mode === "work") {
      state = ended ? "a focus session just finished (a break can start now)"
        : f.running ? `in a focus session, ${left} min left`
        : f.secondsLeft < f.totalSeconds ? `focus session paused, ${left} min left`
        : "idle, ready to start a focus session";
    } else {
      state = f.running && !ended ? `on a ${f.mode === "longBreak" ? "long" : "short"} break, ${left} min left${f.breakActivity ? ` (${f.breakActivity})` : ""}`
        : `focus session finished, break not started yet (a break can start now; suggested: ${f.mode === "longBreak" ? "long" : "short"})`;
    }
  }
  return `Timer: ${state}. Sessions in this cycle: ${f?.sessionCount ?? 0}. Today: ${done.s} sessions, ${done.m} min.` +
    `${ideas.length ? ` Their own break ideas: ${ideas.slice(0, 12).join("; ")}.` : ""}`;
}

/** A compact snapshot sent with every chat so most questions need no tool call. */
async function snapshot(u: UserCtx) {
  const [memory, timer, today, overdue, goals, focus, fin, accounts] = await Promise.all([
    getMemory(u.id),
    focusStatus(u),
    taskLines(u, "today"),
    taskLines(u, "overdue"),
    goalLines(u),
    focusStats(u, 7),
    financeSummary(u.id, u.currency, u.today.slice(0, 7), u.today),
    accountLines(u),
  ]);
  return [
    `Now: ${u.today} ${nowHHMM(u.timeZone)} (${u.timeZone}). Name: ${firstName(u.name)}. Focus session length: ${u.pomoWork} min. Currency: ${u.currency}.`,
    `What you know about the user (from earlier chats; ids for forget):\n${memory.length ? memory.map((m) => `[${m.id}] ${m.text}`).join("\n") : "Nothing yet."}`,
    timer,
    `Today's tasks:\n${today}`,
    `Overdue:\n${overdue}`,
    `Goals:\n${goals}`,
    `Focus:\n${focus}`,
    `Money this month:\n${financeFacts(fin)}`,
    `Accounts:\n${accounts}`,
  ].join("\n\n");
}

// ---------------------------------------------------------------- tools

const dateProp = { type: "string", description: "YYYY-MM-DD" } as const;
const timeProp = { type: "string", description: "HH:mm, 24h" } as const;

export const TOOLS: Tool[] = [
  {
    name: "list_tasks",
    description: "List the user's tasks with their ids. Use before changing a task you don't have the id of.",
    input_schema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["today", "overdue", "upcoming", "someday", "done_recent", "all_open"] },
        goal_id: { type: "string" },
      },
      required: ["scope"],
    },
  },
  {
    name: "focus_stats",
    description: "Focus sessions and minutes per day and per weekday over the last N days, plus the streak.",
    input_schema: { type: "object", properties: { days: { type: "integer", minimum: 1, maximum: 90 } }, required: ["days"] },
  },
  {
    name: "money_month",
    description: "Income, spending, savings, categories vs budget and vs last month for one month.",
    input_schema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM" } }, required: ["month"] },
  },
  {
    name: "search_transactions",
    description: "Find transactions by text (note/category), kind, category or month. Newest first.",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        kind: { type: "string", enum: ["income", "expense", "transfer"] },
        category: { type: "string" },
        month: { type: "string", description: "YYYY-MM" },
      },
    },
  },
  {
    name: "create_task",
    description:
      "Propose a new task. Omit due_date for today, null for someday (no date). Give start_time/end_time when the user " +
      "mentions a time or asks you to schedule it. Title starts with a verb, no date/time words in it.",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        due_date: { anyOf: [dateProp, { type: "null" }] },
        start_time: timeProp,
        end_time: timeProp,
        priority: { type: "boolean" },
        goal_id: { type: "string" },
        notes: { type: "string" },
        subtasks: { type: "array", items: { type: "string" } },
      },
      required: ["title"],
    },
  },
  {
    name: "update_task",
    description: "Propose changing a task: reschedule (due_date, null = someday), set times, priority, rename or mark done.",
    input_schema: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        title: { type: "string" },
        due_date: { anyOf: [dateProp, { type: "null" }] },
        start_time: { anyOf: [timeProp, { type: "null" }] },
        end_time: { anyOf: [timeProp, { type: "null" }] },
        priority: { type: "boolean" },
        completed: { type: "boolean" },
      },
      required: ["task_id"],
    },
  },
  {
    name: "delete_task",
    description: "Propose deleting a task.",
    input_schema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"] },
  },
  {
    name: "create_goal",
    description: "Propose a new goal with its first tasks (spread due dates realistically; null = someday).",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string" },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: { title: { type: "string" }, due_date: { anyOf: [dateProp, { type: "null" }] } },
            required: ["title"],
          },
        },
      },
      required: ["title", "tasks"],
    },
  },
  {
    name: "add_transaction",
    description: "Propose recording money the user spent or received. amount in normal units (12.5).",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["expense", "income"] },
        amount: { type: "number" },
        category: { type: "string", description: `Expense: ${EXPENSE_CATEGORIES.join(", ")}. Income: ${INCOME_CATEGORIES.join(", ")}.` },
        note: { type: "string" },
        date: dateProp,
        account_id: { type: "string" },
      },
      required: ["kind", "amount", "category"],
    },
  },
  {
    name: "set_budget",
    description: "Propose a monthly spending limit for a category. monthly_limit in normal units.",
    input_schema: {
      type: "object",
      properties: { category: { type: "string" }, monthly_limit: { type: "number" } },
      required: ["category", "monthly_limit"],
    },
  },
  {
    name: "create_savings_goal",
    description:
      "Propose a savings goal: a pot of money set aside for something (emergency fund, a trip, a laptop). Amounts in normal units.",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string" },
        target: { type: "number", description: "How much to reach. Leave out for an open pot." },
        target_date: dateProp,
        monthly_plan: { type: "number", description: "What to put in each month." },
      },
      required: ["name"],
    },
  },
  {
    name: "add_to_savings",
    description: "Propose moving free-to-spend money into one of the user's savings goals (ids are in the money snapshot). amount in normal units.",
    input_schema: {
      type: "object",
      properties: { goal_id: { type: "string" }, amount: { type: "number" } },
      required: ["goal_id", "amount"],
    },
  },
  {
    name: "start_break",
    description:
      "Propose starting a break. Only when the timer says a break can start. Pick short or long from how long they've " +
      "focused, and a concrete activity that fits them (their own ideas, the time of day, what they told you).",
    input_schema: {
      type: "object",
      properties: { length: { type: "string", enum: ["short", "long"] }, activity: { type: "string" } },
      required: ["length", "activity"],
    },
  },
  {
    name: "remember",
    description:
      "Save a lasting fact about the user so you understand them better next time: preferences, energy times, routines, " +
      "what helps or distracts them, goals, constraints, how they like to be spoken to. One short sentence. Saved " +
      "immediately (they can see and delete it in Settings). Don't save one-off details or anything sensitive " +
      "(health, passwords, account numbers). Use replaces to update an outdated fact.",
    input_schema: {
      type: "object",
      properties: { fact: { type: "string" }, replaces: { type: "string", description: "id of the fact this updates" } },
      required: ["fact"],
    },
  },
  {
    name: "forget",
    description: "Delete a saved fact (by id) when the user asks or it is no longer true.",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "start_focus",
    description: "Propose starting a focus session now, on an existing task (task_id) when relevant.",
    input_schema: { type: "object", properties: { task_id: { type: "string" } } },
  },
];

const str = z.string().trim();
const optDate = z.union([z.string(), z.null()]).optional();
const optTime = z.union([z.string(), z.null()]).optional();

/** Builds one proposal from a write-tool call (validated exactly like the endpoint will). */
async function propose(u: UserCtx, name: string, raw: unknown): Promise<AiAction> {
  const id = randomUUID();
  switch (name) {
    case "create_task": {
      const i = z
        .object({
          title: str, due_date: optDate, start_time: optTime, end_time: optTime, priority: z.boolean().optional(),
          goal_id: z.string().optional(), notes: z.string().optional(), subtasks: z.array(z.string()).max(20).optional(),
        })
        .parse(raw);
      if (i.goal_id) await mustOwnGoal(u, i.goal_id);
      const body = taskCreateSchema.parse({
        title: i.title,
        ...(i.due_date !== undefined ? { dueDate: i.due_date } : {}),
        startTime: i.start_time ?? null,
        endTime: i.start_time ? (i.end_time ?? null) : null,
        isPriority: i.priority ?? false,
        goalId: i.goal_id ?? null,
        description: i.notes ?? "",
        subtasks: (i.subtasks ?? []).filter(Boolean).map((title) => ({ title })),
      });
      const time = body.startTime ? ` ${body.startTime}${body.endTime ? `–${body.endTime}` : ""}` : "";
      return { id, type: "create_task", label: `Add task: ${short(body.title)} · ${when(body.dueDate, u.today)}${time}`, requests: [{ method: "POST", path: "/api/tasks", body: stripUndefined(body) }] };
    }
    case "update_task": {
      const i = z
        .object({
          task_id: z.string(), title: str.optional(), due_date: optDate, start_time: optTime, end_time: optTime,
          priority: z.boolean().optional(), completed: z.boolean().optional(),
        })
        .parse(raw);
      const task = await mustOwnTask(u, i.task_id);
      const body = taskUpdateSchema.parse(
        stripUndefined({
          title: i.title, dueDate: i.due_date, startTime: i.start_time, endTime: i.end_time,
          isPriority: i.priority, completed: i.completed,
        }),
      );
      const what =
        body.completed === true ? "Mark done"
        : body.dueDate !== undefined ? `Move to ${when(body.dueDate, u.today)}${body.startTime ? ` ${body.startTime}` : ""}`
        : body.startTime !== undefined ? `Set time ${body.startTime ?? "none"}`
        : body.isPriority !== undefined ? (body.isPriority ? "Make priority" : "Remove priority")
        : "Update";
      return { id, type: "update_task", label: `${what}: ${short(task.title)}`, requests: [{ method: "PATCH", path: `/api/tasks/${task.id}`, body }] };
    }
    case "delete_task": {
      const i = z.object({ task_id: z.string() }).parse(raw);
      const task = await mustOwnTask(u, i.task_id);
      return { id, type: "delete_task", label: `Delete: ${short(task.title)}`, requests: [{ method: "DELETE", path: `/api/tasks/${task.id}` }] };
    }
    case "create_goal": {
      const i = z
        .object({ title: str.min(1).max(80), tasks: z.array(z.object({ title: str, due_date: optDate })).max(15) })
        .parse(raw);
      const tasks = i.tasks.map((t) =>
        stripUndefined(taskCreateSchema.parse({ title: t.title, dueDate: t.due_date === undefined ? null : t.due_date, goalId: "{goalId}" })),
      );
      return {
        id,
        type: "create_goal",
        label: `New goal: ${short(i.title)}${tasks.length ? ` · ${tasks.length} tasks` : ""}`,
        requests: [{ method: "POST", path: "/api/goals", body: { title: i.title } }, ...tasks.map((body) => ({ method: "POST" as const, path: "/api/tasks", body }))],
      };
    }
    case "add_transaction": {
      const i = z
        .object({ kind: z.enum(["expense", "income"]), amount: z.number().positive(), category: str, note: z.string().optional(), date: z.string().optional(), account_id: z.string().optional() })
        .parse(raw);
      if (i.account_id) await mustOwnAccount(u, i.account_id);
      const body = txCreateSchema.parse({
        kind: i.kind, amount: toCents(i.amount), category: i.category || "Other", note: i.note ?? "", date: i.date || u.today, accountId: i.account_id ?? null,
      });
      return {
        id,
        type: "add_transaction",
        label: `Log ${body.kind}: ${money(body.amount, u.currency)} · ${body.category}${body.note ? ` · ${short(body.note, 30)}` : ""}`,
        requests: [{ method: "POST", path: "/api/finance/transactions", body }],
      };
    }
    case "set_budget": {
      const i = z.object({ category: str, monthly_limit: z.number().positive() }).parse(raw);
      const body = budgetSchema.parse({ category: i.category, monthlyLimit: toCents(i.monthly_limit) });
      return { id, type: "set_budget", label: `Budget ${body.category}: ${money(body.monthlyLimit, u.currency)}/month`, requests: [{ method: "PUT", path: "/api/finance/budgets", body }] };
    }
    case "create_savings_goal": {
      const i = z
        .object({ name: str.min(1), target: z.number().positive().optional(), target_date: z.string().optional(), monthly_plan: z.number().min(0).optional() })
        .parse(raw);
      const body = savingsCreateSchema.parse({
        name: i.name,
        target: i.target ? toCents(i.target) : null,
        targetDate: i.target_date || null,
        monthlyPlan: i.monthly_plan ? toCents(i.monthly_plan) : 0,
      });
      return {
        id,
        type: "create_savings_goal",
        label: `Savings goal: ${short(body.name, 30)}${body.target ? ` · ${money(body.target, u.currency)}` : ""}${body.monthlyPlan ? ` · ${money(body.monthlyPlan, u.currency)}/month` : ""}`,
        requests: [{ method: "POST", path: "/api/finance/savings", body }],
      };
    }
    case "add_to_savings": {
      const i = z.object({ goal_id: str.min(1), amount: z.number().positive() }).parse(raw);
      const goal = await prisma.savingsGoal.findFirst({ where: { id: i.goal_id, userId: u.id, archived: false }, select: { id: true, name: true } });
      if (!goal) throw new ApiError(404, `No savings goal with id ${i.goal_id}.`);
      const body = savingsMoveSchema.parse({ amount: toCents(i.amount) });
      return {
        id,
        type: "add_to_savings",
        label: `Set aside ${money(body.amount, u.currency)} for ${short(goal.name, 30)}`,
        requests: [{ method: "POST", path: `/api/finance/savings/${goal.id}/move`, body: { amount: body.amount, note: body.note } }],
      };
    }
    case "start_break": {
      const i = z.object({ length: z.enum(["short", "long"]), activity: z.string().trim().max(160) }).parse(raw);
      const mode = i.length === "long" ? "longBreak" : "shortBreak";
      return {
        id,
        type: "start_break",
        label: `Start ${i.length} break${i.activity ? `: ${short(i.activity, 50)}` : ""}`,
        requests: [{ method: "POST", path: "/api/focus", body: { action: "break", mode, activity: i.activity || null } }],
      };
    }
    case "start_focus": {
      const i = z.object({ task_id: z.string().optional() }).parse(raw ?? {});
      const task = i.task_id ? await mustOwnTask(u, i.task_id) : null;
      return {
        id,
        type: "start_focus",
        label: task ? `Start focus: ${short(task.title)}` : "Start a focus session",
        taskId: task?.id ?? null,
        requests: task ? [{ method: "POST", path: "/api/focus", body: { action: "attach", taskId: task.id } }] : [],
      };
    }
  }
  throw new ApiError(400, `Unknown tool ${name}`);
}

function stripUndefined<T extends Record<string, unknown>>(o: T) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}
async function mustOwnTask(u: UserCtx, id: string) {
  const t = await prisma.task.findFirst({ where: { id, userId: u.id }, select: { id: true, title: true } });
  if (!t) throw new ApiError(404, `No task with id ${id}. Call list_tasks to get ids.`);
  return t;
}
async function mustOwnGoal(u: UserCtx, id: string) {
  if (!(await prisma.goal.count({ where: { id, userId: u.id } }))) throw new ApiError(404, `No goal with id ${id}.`);
}
async function mustOwnAccount(u: UserCtx, id: string) {
  if (!(await prisma.financeAccount.count({ where: { id, userId: u.id } }))) throw new ApiError(404, `No account with id ${id}.`);
}

async function readTool(u: UserCtx, name: string, raw: unknown): Promise<string> {
  const input = (raw ?? {}) as Record<string, unknown>;
  switch (name) {
    case "list_tasks":
      return taskLines(u, String(input.scope ?? "all_open"), typeof input.goal_id === "string" ? input.goal_id : undefined);
    case "focus_stats":
      return focusStats(u, Math.min(90, Math.max(1, Number(input.days) || 7)));
    case "money_month": {
      const m = typeof input.month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(input.month) ? input.month : u.today.slice(0, 7);
      const s = await financeSummary(u.id, u.currency, m, u.today);
      const top = s.topExpenses.map((t) => `${t.date} ${money(t.amount, u.currency)} ${t.category} ${short(t.note, 40)}`).join("; ");
      return `${m}:\n${financeFacts(s)}\nDaily average spend ${money(s.totals.dailyAvgExpense, u.currency)}, projected month ${money(s.totals.projectedExpense, u.currency)}.\nTop expenses: ${top || "none"}.`;
    }
    case "search_transactions": {
      const text = typeof input.text === "string" ? input.text.slice(0, 100) : "";
      const month = typeof input.month === "string" && /^\d{4}-\d{2}$/.test(input.month) ? input.month : null;
      const rows = await prisma.transaction.findMany({
        where: {
          userId: u.id,
          ...(typeof input.kind === "string" ? { kind: input.kind } : {}),
          ...(typeof input.category === "string" ? { category: input.category } : {}),
          ...(month ? { date: { gte: `${month}-01`, lt: `${shiftMonth(month, 1)}-01` } } : {}),
          ...(text ? { OR: [{ note: { contains: text, mode: "insensitive" as const } }, { category: { contains: text, mode: "insensitive" as const } }] } : {}),
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
        take: 40,
      });
      if (!rows.length) return "No matching transactions.";
      const total = rows.reduce((s, r) => s + (r.kind === "expense" ? Number(r.amount) : 0), 0);
      return (
        rows.map(toTransactionDTO).map((t) => `${t.date} ${t.kind} ${money(t.amount, u.currency)} ${t.category} ${short(t.note, 50)}`).join("\n") +
        `\nExpenses in these rows: ${money(total, u.currency)}.`
      );
    }
  }
  return "Unknown tool.";
}

const WRITE_TOOLS = new Set(["create_task", "update_task", "delete_task", "create_goal", "add_transaction", "set_budget", "create_savings_goal", "add_to_savings", "start_focus", "start_break"]);

const CHAT_SYSTEM = `You are the assistant inside Focus System: focused work (focus sessions, tasks, goals) and personal money.
You help the user decide what to do, plan and schedule their day, break work down, get unstuck, keep focus, and
understand and control their spending. A snapshot of their data is below; use the read tools for more. Never invent data.

Doing things: use the write tools (create_task, update_task, delete_task, create_goal, add_transaction, set_budget,
create_savings_goal, add_to_savings, start_focus, start_break). They don't run anything: each becomes a button the user taps to confirm, so propose freely when the user
asks for something or it clearly helps, then say briefly what you've lined up. When the user lists several things
(often dictated by voice), create one task per item. When asked to plan or schedule, give tasks start/end times that
fit between their existing timed tasks, start after the current time, use focus-session-sized blocks, and leave short
breaks. Resolve relative dates ("tomorrow", "Friday") from today's date.

Breaks: when a session has just finished or they sound tired, stressed or stuck, suggest a fitting break (short
after one session, long after about four or when they're drained) with a concrete activity, via start_break if the
timer allows it. Notice signs of overload (many overdue, long days) and say so kindly.

Getting to know them: you have a memory (in the snapshot). Use it to personalise every answer. When you learn
something lasting about them (preferences, energy peaks, routines, what helps), call remember; keep it current with
replaces/forget. Ask an occasional short question to understand them better when it helps.

Voice: messages may be voice transcripts; read past transcription errors. Replies may be read aloud, so keep them
natural to say.

Style: warm, direct, brief (1-4 short sentences or a short list). Plain text, no markdown headings, no emoji. Match
the user's language. Be specific with numbers from their data.`;

export async function runChat(u: UserCtx, history: ChatTurn[]) {
  const system = `${CHAT_SYSTEM}\n\n<snapshot>\n${await snapshot(u)}\n</snapshot>`;
  const messages: MessageParam[] = history.map((m) => ({ role: m.role, content: m.content }));
  const actions: AiAction[] = [];
  const remembered: string[] = [];
  let reply = "";
  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await anthropic().messages.create({
        model: config.ai.model,
        max_tokens: 2000,
        system,
        tools: TOOLS,
        messages,
        output_config: { effort: "low" },
      });
      if (res.stop_reason === "refusal") throw new ApiError(422, "The assistant could not help with that one");
      const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
      if (text) reply = text;
      const calls = res.content.flatMap((b) => (b.type === "tool_use" ? [b] : []));
      if (res.stop_reason !== "tool_use" || !calls.length) break;
      messages.push({ role: "assistant", content: res.content });
      const results: ToolResultBlockParam[] = [];
      for (const call of calls) {
        let content: string;
        let isError = false;
        try {
          if (call.name === "remember") {
            const i = z.object({ fact: z.string(), replaces: z.string().optional() }).parse(call.input);
            const item = await remember(u, i.fact, i.replaces);
            if (item) remembered.push(item.text);
            content = item ? `Saved as [${item.id}].` : "Already known.";
          } else if (call.name === "forget") {
            const i = z.object({ id: z.string() }).parse(call.input);
            await forgetMemory(u.id, i.id);
            content = "Forgotten.";
          } else if (WRITE_TOOLS.has(call.name)) {
            if (actions.length >= MAX_ACTIONS) throw new ApiError(400, "Too many proposals already; stop adding more.");
            const action = await propose(u, call.name, call.input);
            actions.push(action);
            content = `Proposed to the user as a button: "${action.label}". It runs when they tap it.`;
          } else {
            content = await readTool(u, call.name, call.input);
          }
        } catch (err) {
          isError = true;
          content =
            err instanceof z.ZodError ? `Invalid input: ${err.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`
            : err instanceof ApiError ? err.message
            : "That failed.";
          if (!(err instanceof z.ZodError) && !(err instanceof ApiError)) console.error("[assistant] tool", call.name, err);
        }
        results.push({ type: "tool_result", tool_use_id: call.id, content, ...(isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
    }
  } catch (err) {
    aiError(err);
  }
  if (!reply) reply = actions.length ? "Here's what I lined up. Tap to confirm." : "Sorry, I couldn't come up with an answer. Try asking another way.";
  return { reply: reply.slice(0, 6000), actions, remembered };
}

// ---------------------------------------------------------------- brain dump (voice or typed) → tasks + money

const DumpSchema = z4.object({
  summary: z4.string(),
  tasks: z4.array(
    z4.object({
      title: z4.string(),
      /** "" = today, "someday" = no date, else YYYY-MM-DD */
      date: z4.string(),
      start: z4.string(),
      end: z4.string(),
      priority: z4.boolean(),
      goal_id: z4.string(),
    }),
  ),
  money: z4.array(
    z4.object({ kind: z4.enum(["expense", "income"]), amount: z4.number(), category: z4.string(), note: z4.string(), date: z4.string() }),
  ),
});

/**
 * Turns a spoken or typed brain dump ("gym at 7, finish the report, call mom, spent 12 on lunch")
 * into separate tasks, scheduled around the existing timed tasks when `schedule` is on, plus money entries.
 */
export async function brainDump(u: UserCtx, text: string, schedule: boolean) {
  const [today, goals] = await Promise.all([taskLines(u, "today"), goalLines(u)]);
  const prompt = [
    `Now: ${u.today} ${nowHHMM(u.timeZone)}. Focus session: ${u.pomoWork} min.`,
    `Already planned today:\n${today}`,
    `Goals:\n${goals}`,
    `The user said (may be a voice transcript with filler words and no punctuation):\n<dump>\n${text}\n</dump>`,
    `Split it into separate tasks and money entries. Task titles: short, start with a verb, no date/time words, fix
transcription errors. date: "" for today, a YYYY-MM-DD for another day ("tomorrow", "Friday" resolved from today),
"someday" when they say later/sometime. start/end: HH:mm when they gave a time.${
      schedule
        ? ` Also schedule every task for today without a time: estimate a realistic length, place them after the current
time, between the already-planned timed tasks without overlapping, hardest work earlier, short breaks between blocks,
nothing after 22:00 (move the rest to tomorrow without times).`
        : ` Leave start/end "" when no time was given.`
    } priority: true only when they say it's important/urgent. goal_id: the matching goal id or "".
Money: anything they spent or earned, amount in normal units, category from: ${EXPENSE_CATEGORIES.join(", ")} /
${INCOME_CATEGORIES.join(", ")}; date "" for today. summary: one short friendly sentence about the plan.`,
  ].join("\n\n");

  let out: z4.infer<typeof DumpSchema>;
  try {
    const res = await anthropic().messages.parse({
      model: config.ai.model,
      max_tokens: 4000,
      messages: [{ role: "user", content: prompt }],
      output_config: { effort: "low", format: zodOutputFormat(DumpSchema) },
    });
    if (!res.parsed_output) throw new ApiError(502, "The assistant's answer could not be read, try again");
    out = res.parsed_output;
  } catch (err) {
    aiError(err);
  }

  const actions: AiAction[] = [];
  const goalIds = new Set((await prisma.goal.findMany({ where: { userId: u.id }, select: { id: true } })).map((g) => g.id));
  const isTime = (t: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  for (const t of out.tasks.slice(0, 30)) {
    const date = t.date === "someday" ? null : /^\d{4}-\d{2}-\d{2}$/.test(t.date) ? t.date : undefined;
    const start = isTime(t.start) ? t.start : "";
    const end = start && isTime(t.end) && t.end > start ? t.end : "";
    try {
      actions.push(
        await propose(u, "create_task", {
          title: t.title,
          ...(date !== undefined ? { due_date: date } : {}),
          ...(start ? { start_time: start } : {}),
          ...(end ? { end_time: end } : {}),
          priority: t.priority,
          ...(goalIds.has(t.goal_id) ? { goal_id: t.goal_id } : {}),
        }),
      );
    } catch {
      /* skip an item the model got wrong */
    }
  }
  for (const m of out.money.slice(0, 30)) {
    if (!(m.amount > 0)) continue;
    try {
      actions.push(
        await propose(u, "add_transaction", {
          kind: m.kind, amount: m.amount, category: m.category, note: m.note, date: /^\d{4}-\d{2}-\d{2}$/.test(m.date) ? m.date : u.today,
        }),
      );
    } catch {
      /* skip */
    }
  }
  return { summary: out.summary.trim().slice(0, 300), actions };
}

// ---------------------------------------------------------------- insights

const InsightsSchema = z4.object({
  insights: z4.array(z4.object({ area: z4.enum(["focus", "tasks", "money"]), title: z4.string(), detail: z4.string() })),
});

/** 3-5 short, specific observations from the user's own numbers, each with a suggestion. */
export async function insights(u: UserCtx): Promise<AiInsight[]> {
  const [focus, overdue, done, fin, prevFin] = await Promise.all([
    focusStats(u, 28),
    taskLines(u, "overdue"),
    prisma.task.count({ where: { userId: u.id, completed: true, completedAt: { gte: new Date(Date.now() - 28 * 86_400_000) } } }),
    financeSummary(u.id, u.currency, u.today.slice(0, 7), u.today),
    financeSummary(u.id, u.currency, shiftMonth(u.today.slice(0, 7), -1), u.today),
  ]);
  const prompt = [
    `Today ${u.today}.`,
    `Focus:\n${focus}`,
    `Tasks finished in the last 28 days: ${done}.`,
    `Overdue tasks:\n${overdue}`,
    `Money this month:\n${financeFacts(fin)}\nProjected spend this month ${money(fin.totals.projectedExpense, u.currency)}.`,
    `Money last month:\n${financeFacts(prevFin)}`,
    `Give 3 to 5 insights a good coach would notice in these numbers: patterns (best days, drops, streaks), risks
(overdue pile-up, budget overruns, spending jumps by category), and wins. Each: a short title (max 8 words) and one
detail sentence with the specific number and one concrete suggestion. Skip areas with no data. Plain text, no emoji.`,
  ].join("\n\n");
  try {
    const res = await anthropic().messages.parse({
      model: config.ai.model,
      max_tokens: 1500,
      messages: [{ role: "user", content: prompt }],
      output_config: { effort: "low", format: zodOutputFormat(InsightsSchema) },
    });
    return (res.parsed_output?.insights ?? []).slice(0, 5).map((i) => ({ area: i.area, title: i.title.slice(0, 80), detail: i.detail.slice(0, 300) }));
  } catch (err) {
    aiError(err);
  }
}

// ---------------------------------------------------------------- goal planner

const GoalPlanSchema = z4.object({
  summary: z4.string(),
  tasks: z4.array(z4.object({ title: z4.string(), date: z4.string(), sessions: z4.number().int() })),
});

/** Breaks a goal into dated tasks up to a deadline, at a pace the user can keep. */
export async function planGoal(u: UserCtx, goalId: string, deadline: string | null, perWeek: number, note: string) {
  const goal = await prisma.goal.findFirst({ where: { id: goalId, userId: u.id }, select: { id: true, title: true } });
  if (!goal) throw new ApiError(404, "Goal not found");
  const existing = await taskLines(u, "all_open", goalId);
  const prompt = [
    `Today ${u.today}. Goal: "${goal.title}". Deadline: ${deadline ?? "none (plan the next 4 weeks)"}.`,
    `The user can do about ${perWeek} focus sessions (${u.pomoWork} min each) a week for this goal.`,
    note ? `Their note: ${note}` : "",
    `Open tasks already in the goal:\n${existing}`,
    `Plan the remaining work as 4-15 concrete tasks (start with a verb, 1-4 sessions each), in a sensible order,
with dates spread from today to the deadline at that pace, skipping what's already there. date: YYYY-MM-DD.
summary: one sentence on the plan and whether the deadline is realistic.`,
  ]
    .filter(Boolean)
    .join("\n\n");
  let out: z4.infer<typeof GoalPlanSchema>;
  try {
    const res = await anthropic().messages.parse({
      model: config.ai.model,
      max_tokens: 3000,
      messages: [{ role: "user", content: prompt }],
      output_config: { effort: "low", format: zodOutputFormat(GoalPlanSchema) },
    });
    if (!res.parsed_output) throw new ApiError(502, "The assistant's answer could not be read, try again");
    out = res.parsed_output;
  } catch (err) {
    aiError(err);
  }
  const actions: AiAction[] = [];
  for (const t of out.tasks.slice(0, 15)) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(t.date) && t.date >= u.today ? t.date : null;
    try {
      const a = await propose(u, "create_task", { title: t.title, due_date: date, goal_id: goal.id });
      a.label = `${a.label}${t.sessions > 0 ? ` · ${t.sessions} session${t.sessions === 1 ? "" : "s"}` : ""}`;
      actions.push(a);
    } catch {
      /* skip */
    }
  }
  return { summary: out.summary.trim().slice(0, 300), actions };
}
