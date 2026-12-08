// Named imports: Vercel compiles in a different module mode where the SDK's default export doesn't type-check.
import {
  Anthropic,
  APIConnectionTimeoutError,
  APIError,
  AuthenticationError,
  PermissionDeniedError,
  RateLimitError,
} from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod/v4";
import { config } from "../config.js";
import { ApiError } from "./http.js";

/**
 * Claude-powered helpers (task suggestions, breaking a task into steps).
 * Optional: without ANTHROPIC_API_KEY the endpoints answer 503 and the clients hide the buttons.
 * Uses the small, fast model (Claude Haiku 5.5 by default, override with ANTHROPIC_MODEL).
 */

let client: Anthropic | null = null;
export function anthropic() {
  if (!config.ai.apiKey) throw new ApiError(503, "AI suggestions are not set up on the server (ANTHROPIC_API_KEY)");
  client ??= new Anthropic({ apiKey: config.ai.apiKey, timeout: 30_000, maxRetries: 1 });
  return client;
}

export const aiEnabled = () => !!config.ai.apiKey;

const SYSTEM = `You help people plan focused work in a productivity app built around 25-minute focus sessions.
Write short, concrete, actionable items that start with a verb (for example "Draft the intro paragraph"), each one
small enough to finish in one to four focus sessions. Never repeat items the user already has. Plain text only:
no emoji, no numbering, no markdown. Match the language the user writes in.`;

/** Runs one structured request and returns the parsed object. */
async function ask<T extends z.ZodType>(
  schema: T,
  input: string | ChatTurn[],
  system: string = SYSTEM,
): Promise<z.infer<T>> {
  try {
    const response = await anthropic().messages.parse({
      model: config.ai.model,
      max_tokens: 4000,
      system,
      messages: typeof input === "string" ? [{ role: "user", content: input }] : input,
      output_config: { effort: "low", format: zodOutputFormat(schema) },
    });
    if (response.stop_reason === "refusal") throw new ApiError(422, "The assistant could not help with that one");
    if (!response.parsed_output) throw new ApiError(502, "The assistant's answer could not be read, try again");
    return response.parsed_output;
  } catch (err) {
    aiError(err);
  }
}

/** Maps SDK errors to friendly API errors. */
export function aiError(err: unknown): never {
  if (err instanceof ApiError) throw err;
  if (err instanceof AuthenticationError || err instanceof PermissionDeniedError) {
    console.error("[ai] key rejected:", err.message);
    throw new ApiError(503, "AI suggestions are not available: the server's API key was rejected");
  }
  if (err instanceof RateLimitError) throw new ApiError(429, "The assistant is busy, try again in a minute");
  if (err instanceof APIConnectionTimeoutError) throw new ApiError(504, "The assistant took too long, try again");
  if (err instanceof APIError && err.status === 400 && /credit balance/i.test(err.message)) {
    console.error("[ai] no credits:", err.message);
    throw new ApiError(503, "AI is paused: the Anthropic account is out of credits (Plans & Billing)");
  }
  if (err instanceof APIError) {
    console.error("[ai] API error", err.status, err.message);
    throw new ApiError(502, "The assistant is unavailable right now, try again");
  }
  throw err;
}

const SuggestionsSchema = z.object({
  suggestions: z.array(
    z.object({
      title: z.string(),
      sessions: z.number().int(),
      priority: z.enum(["do-first", "schedule", "delegate", "eliminate"]),
    }),
  ),
});

export type TaskSuggestion = { title: string; sessions: number; eisenhower: string };

const clean = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);
const list = (items: string[]) => (items.length ? items.map((t) => `- ${clean(t, 160)}`).join("\n") : "(none)");

export async function suggestTasks(input: {
  goalTitle: string | null;
  openTasks: string[];
  doneTasks: string[];
  todayTasks: string[];
  hint: string;
}): Promise<TaskSuggestion[]> {
  const prompt = [
    input.goalTitle ? `Goal: ${clean(input.goalTitle, 200)}` : "No specific goal: suggest useful next tasks for today.",
    `Open tasks for this goal:\n${list(input.openTasks)}`,
    `Recently finished:\n${list(input.doneTasks)}`,
    `Already planned for today:\n${list(input.todayTasks)}`,
    input.hint ? `What the user asked for: ${clean(input.hint, 500)}` : "",
    "Suggest 3 to 5 next tasks that move this forward. For each, estimate focus sessions (1-4) and pick an Eisenhower priority.",
  ]
    .filter(Boolean)
    .join("\n\n");
  const out = await ask(SuggestionsSchema, prompt);
  const seen = new Set(input.openTasks.map((t) => t.toLowerCase().trim()));
  return out.suggestions
    .map((s) => ({
      title: clean(s.title, 300),
      sessions: Math.min(4, Math.max(1, Math.round(s.sessions || 1))),
      eisenhower: s.priority,
    }))
    .filter((s) => s.title && !seen.has(s.title.toLowerCase()))
    .slice(0, 5);
}

const BreakdownSchema = z.object({ steps: z.array(z.string()) });

export async function breakDownTask(input: { title: string; notes: string; existing: string[] }): Promise<string[]> {
  const prompt = [
    `Task: ${clean(input.title, 300)}`,
    input.notes ? `Notes: ${clean(input.notes, 1500)}` : "",
    input.existing.length ? `Steps it already has:\n${list(input.existing)}` : "",
    "Break this task into 3 to 6 small, ordered steps (subtasks), each a few words long. Skip steps it already has.",
  ]
    .filter(Boolean)
    .join("\n\n");
  const out = await ask(BreakdownSchema, prompt);
  const seen = new Set(input.existing.map((t) => t.toLowerCase().trim()));
  return out.steps
    .map((s) => clean(s, 300))
    .filter((s) => s && !seen.has(s.toLowerCase()))
    .slice(0, 6);
}

// ---------------------------------------------------------------- morning plan + coach

const PlanSchema = z.object({
  picks: z.array(z.object({ ref: z.string(), why: z.string() })),
  newTasks: z.array(z.object({ title: z.string(), why: z.string() })),
});

export type PlanCandidate = { ref: string; title: string; goal: string | null; overdueDays: number; queued: boolean; isPriority: boolean };

/** Picks the day's 3 most important tasks from the user's open tasks (and may propose new ones). */
export async function planDay(input: { candidates: PlanCandidate[]; goals: string[]; note: string }) {
  const lines = input.candidates.map(
    (c) =>
      `[${c.ref}] ${clean(c.title, 160)}${c.goal ? ` (goal: ${clean(c.goal, 80)})` : ""}${
        c.overdueDays > 0 ? ` (overdue ${c.overdueDays}d)` : c.queued ? " (in queue, no date)" : " (planned today)"
      }${c.isPriority ? " (marked main task)" : ""}`,
  );
  const prompt = [
    `Goals: ${input.goals.length ? input.goals.map((g) => clean(g, 80)).join("; ") : "(none)"}`,
    `Open tasks (ref in brackets):\n${lines.length ? lines.join("\n") : "(none)"}`,
    input.note ? `What the user says about today: ${clean(input.note, 400)}` : "",
    "Pick the 3 tasks that matter most today (fewer if there are fewer), most important first, using their refs. " +
      "Prefer overdue and important work toward goals over busywork. For each give a reason of at most 10 words. " +
      "If there are fewer than 3 good open tasks, propose new tasks in newTasks so picks + newTasks total at most 3; otherwise newTasks is empty.",
  ]
    .filter(Boolean)
    .join("\n\n");
  const out = await ask(PlanSchema, prompt);
  const known = new Set(input.candidates.map((c) => c.ref));
  const picks = out.picks.filter((p) => known.has(p.ref)).slice(0, 3).map((p) => ({ ref: p.ref, why: clean(p.why, 120) }));
  const newTasks = out.newTasks.slice(0, Math.max(0, 3 - picks.length)).map((n) => ({ title: clean(n.title, 300), why: clean(n.why, 120) }));
  return { picks, newTasks };
}

const CoachSchema = z.object({ line: z.string() });

/** One short, specific, encouraging sentence based on recent numbers. */
export async function coachLine(input: { period: "day" | "week"; facts: string[]; name: string }) {
  const prompt = [
    `Name: ${clean(input.name, 40) || "(unknown)"}`,
    `Facts (${input.period === "day" ? "yesterday and today so far" : "the last 7 days"}):\n${input.facts.map((f) => `- ${f}`).join("\n")}`,
    input.period === "day"
      ? "Write ONE sentence (max 22 words) to start the day: specific to these facts, warm, practical, suggests the first move. No greeting, no emoji."
      : "Write ONE sentence (max 28 words) summing up the week: name one real win and one concrete thing to try next week. No emoji.",
  ].join("\n\n");
  const out = await ask(CoachSchema, prompt);
  return clean(out.line, 240);
}

// ---------------------------------------------------------------- assistant chat

export type ChatTurn = { role: "user" | "assistant"; content: string };
