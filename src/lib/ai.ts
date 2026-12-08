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
function anthropic() {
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
async function ask<T extends z.ZodType>(schema: T, prompt: string): Promise<z.infer<T>> {
  try {
    const response = await anthropic().messages.parse({
      model: config.ai.model,
      max_tokens: 4000,
      system: SYSTEM,
      messages: [{ role: "user", content: prompt }],
      output_config: { effort: "low", format: zodOutputFormat(schema) },
    });
    if (response.stop_reason === "refusal") throw new ApiError(422, "The assistant could not help with that one");
    if (!response.parsed_output) throw new ApiError(502, "The assistant's answer could not be read, try again");
    return response.parsed_output;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof AuthenticationError || err instanceof PermissionDeniedError) {
      console.error("[ai] key rejected:", err.message);
      throw new ApiError(503, "AI suggestions are not available: the server's API key was rejected");
    }
    if (err instanceof RateLimitError) throw new ApiError(429, "The assistant is busy, try again in a minute");
    if (err instanceof APIConnectionTimeoutError) throw new ApiError(504, "The assistant took too long, try again");
    if (err instanceof APIError) {
      console.error("[ai] API error", err.status, err.message);
      throw new ApiError(502, "The assistant is unavailable right now, try again");
    }
    throw err;
  }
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
