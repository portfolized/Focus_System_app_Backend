import { z } from "zod";
import { REEL_PLATFORMS } from "../shared/types.js";

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine((d) => {
    const t = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
  }, "is not a real date");
const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "must be HH:mm")
  .nullable();
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a hex color");

export const eisenhowerSchema = z.enum(["do-first", "schedule", "delegate", "eliminate"]).nullable();

export const registerSchema = z.object({
  name: z.string().trim().min(1, "is required").max(80),
  email: z.string().trim().toLowerCase().pipe(z.email("is not a valid email")),
  password: z.string().min(8, "must be at least 8 characters").max(200),
  timezone: z.string().optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().min(1, "is required"),
  password: z.string().min(1, "is required"),
  timezone: z.string().optional(),
});

export const updateMeSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  timezone: z.string().optional(),
  currentPassword: z.string().optional(),
  newPassword: z.string().min(8, "must be at least 8 characters").max(200).optional(),
});

export const taskCreateSchema = z.object({
  title: z.string().trim().min(1, "is required").max(300),
  description: z.string().max(5000).optional().default(""),
  goalId: z.string().nullable().optional().default(null),
  // Omitted = today; null = the goal's queue (no date yet).
  dueDate: date.nullable().optional(),
  startTime: time.optional().default(null),
  endTime: time.optional().default(null),
  eisenhower: eisenhowerSchema.optional().default(null),
  isPriority: z.boolean().optional().default(false),
  subtasks: z
    .array(z.object({ title: z.string().trim().min(1).max(300), completed: z.boolean().optional() }))
    .max(100)
    .optional()
    .default([]),
});

export const taskUpdateSchema = z.object({
  title: z.string().trim().min(1, "is required").max(300).optional(),
  description: z.string().max(5000).optional(),
  goalId: z.string().nullable().optional(),
  dueDate: date.nullable().optional(),
  startTime: time.optional(),
  endTime: time.optional(),
  eisenhower: eisenhowerSchema.optional(),
  isPriority: z.boolean().optional(),
  completed: z.boolean().optional(),
});

export const subtaskCreateSchema = z.object({ title: z.string().trim().min(1).max(300) });
export const subtaskUpdateSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  completed: z.boolean().optional(),
});

export const goalCreateSchema = z.object({
  title: z.string().trim().min(1, "is required").max(80),
  color: color.optional(),
  icon: z.string().max(40).optional(),
});
export const goalUpdateSchema = goalCreateSchema.partial();

const platformRuleSchema = z.object({ blockReels: z.boolean(), friendsOnly: z.boolean() });

/** Focus Guard config (see GuardConfig in shared/types). Stored whole; the server only validates shape. */
export const guardSchema = z.object({
  enabled: z.boolean(),
  blockDuringFocus: z.boolean(),
  /** Added after 1.1.0: older clients don't send it, so it defaults to false. */
  blockAllDay: z.boolean().optional().default(false),
  blockedApps: z
    .array(z.object({ packageName: z.string().min(1).max(200), label: z.string().max(120).optional().default("") }))
    .max(200),
  reels: z.object({
    instagram: platformRuleSchema,
    tiktok: platformRuleSchema,
    youtube: platformRuleSchema,
    facebook: platformRuleSchema,
    snapchat: platformRuleSchema,
  }),
  reelsOnlyDuringFocus: z.boolean(),
  dailyReelBudget: z.number().int().min(0).max(5000),
  strictMode: z.boolean(),
});

export const settingsSchema = z.object({
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "must be a 3-letter currency code").optional(),
  guard: guardSchema.optional(),
  pomoWork: z.number().int().min(1).max(120).optional(),
  pomoShortBreak: z.number().int().min(1).max(60).optional(),
  pomoLongBreak: z.number().int().min(1).max(60).optional(),
  pomoLongInterval: z.number().int().min(1).max(10).optional(),
  youtubeUrl: z.string().max(500).optional(),
  alarmEnabled: z.boolean().optional(),
  reminderMinutes: z.number().int().min(-1).max(240).optional(),
  rewardItems: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        title: z.string().trim().min(1, "is required").max(120),
        cost: z.number().int().min(1).max(50),
      }),
    )
    .max(30)
    .optional(),
  customBreaks: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        title: z.string().trim().min(1, "is required").max(120),
        emoji: z.string().max(16).optional().default(""),
        length: z.enum(["short", "long"]),
      }),
    )
    .max(60)
    .optional(),
});

export const focusActionSchema = z.discriminatedUnion("action", [
  // taskId attaches that task first. A focus session can only start with a task attached.
  z.object({ action: z.literal("start"), taskId: z.string().optional() }),
  z.object({ action: z.literal("pause") }),
  z.object({ action: z.literal("reset") }),
  z.object({ action: z.literal("skip") }),
  z.object({ action: z.literal("mode"), mode: z.enum(["work", "shortBreak", "longBreak"]) }),
  z.object({ action: z.literal("attach"), taskId: z.string().nullable() }),
  // After a finished focus session: start the chosen break with a reward.
  z.object({
    action: z.literal("break"),
    mode: z.enum(["shortBreak", "longBreak"]),
    activity: z.string().trim().max(160).nullable().optional(),
  }),
]);

// Legacy localStorage export from the original HTML version.
const legacyTask = z.object({
  id: z.string(),
  title: z.string(),
  goalId: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  completed: z.boolean().optional(),
  createdAt: z.string().optional(),
  dueDate: z.string().nullable().optional(),
  startTime: z.string().nullable().optional(),
  endTime: z.string().nullable().optional(),
  eisenhower: z.string().nullable().optional(),
  eatTheFrog: z.boolean().optional(),
  pomodoroCount: z.number().optional(),
  subtasks: z
    .array(z.object({ id: z.string().optional(), title: z.string(), completed: z.boolean().optional() }))
    .nullable()
    .optional(),
});

export const importSchema = z.object({
  tasks: z.array(legacyTask).max(20000).optional().default([]),
  goals: z
    .array(z.object({ id: z.string(), title: z.string(), color: z.string().optional(), icon: z.string().optional() }))
    .max(500)
    .optional()
    .default([]),
  xp: z.number().min(0).optional(),
  pomoLog: z
    .array(z.object({ date: z.string(), sessions: z.number().optional(), taskId: z.string().nullable().optional() }))
    .max(50000)
    .optional()
    .default([]),
  streaks: z.array(z.string()).max(20000).optional().default([]),
  pomoSettings: z
    .object({
      work: z.number().optional(),
      shortBreak: z.number().optional(),
      longBreak: z.number().optional(),
      longBreakInterval: z.number().optional(),
    })
    .optional(),
  focusAudio: z.object({ youtubeUrl: z.string().optional(), alarmEnabled: z.boolean().optional() }).optional(),
});

// ---------------------------------------------------------------- wellbeing reports from the phone

const appCategory = z.enum(["social", "video", "messaging", "games", "browser", "productivity", "other"]);

export const screenTimeReportSchema = z.object({
  days: z
    .array(
      z.object({
        date,
        apps: z
          .array(
            z.object({
              packageName: z.string().min(1).max(200),
              label: z.string().max(120).optional().default(""),
              category: appCategory.optional().default("other"),
              minutes: z.number().int().min(0).max(1440),
              opens: z.number().int().min(0).max(100000).optional().default(0),
            }),
          )
          .max(300),
      }),
    )
    .min(1)
    .max(31)
    // A date listed twice would make the second "replace the day" wipe the first: keep the last copy.
    .transform((days) => [...new Map(days.map((d) => [d.date, d])).values()]),
});

export const reelsReportSchema = z.object({
  days: z
    .array(
      z.object({
        date,
        platforms: z
          .array(
            z.object({
              platform: z.enum(REEL_PLATFORMS as [string, ...string[]]),
              watched: z.number().int().min(0).max(100000),
              blocked: z.number().int().min(0).max(100000).optional().default(0),
              minutes: z.number().int().min(0).max(1440).optional().default(0),
            }),
          )
          .max(10),
      }),
    )
    .min(1)
    .max(31)
    // A date listed twice would make the second "replace the day" wipe the first: keep the last copy.
    .transform((days) => [...new Map(days.map((d) => [d.date, d])).values()]),
});

// ---------------------------------------------------------------- finance
/** Minor units (cents). ±10 trillion keeps well inside Number.MAX_SAFE_INTEGER. */
const money = z.number().int("must be a whole number of cents").min(-1e13).max(1e13);
const positiveMoney = money.refine((n) => n > 0, "must be more than 0");
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "must be YYYY-MM");
export { month as monthSchema };

export const accountCreateSchema = z.object({
  name: z.string().trim().min(1, "is required").max(60),
  type: z.enum(["cash", "bank", "card", "savings", "investment", "loan"]),
  openingBalance: money.optional().default(0),
});
export const accountUpdateSchema = z.object({
  name: z.string().trim().min(1, "is required").max(60).optional(),
  type: z.enum(["cash", "bank", "card", "savings", "investment", "loan"]).optional(),
  openingBalance: money.optional(),
  archived: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});

const txFields = {
  kind: z.enum(["income", "expense", "transfer"]),
  amount: positiveMoney,
  category: z.string().trim().max(40).optional().default(""),
  note: z.string().trim().max(300).optional().default(""),
  date,
  accountId: z.string().min(1).max(40).nullable().optional().default(null),
  toAccountId: z.string().min(1).max(40).nullable().optional().default(null),
};
export const txCreateSchema = z.object(txFields);
export const txUpdateSchema = z.object({
  kind: txFields.kind.optional(),
  amount: positiveMoney.optional(),
  category: z.string().trim().max(40).optional(),
  note: z.string().trim().max(300).optional(),
  date: date.optional(),
  accountId: z.string().min(1).max(40).nullable().optional(),
  toAccountId: z.string().min(1).max(40).nullable().optional(),
});
export const txQuerySchema = z.object({
  month: month.optional(),
  q: z.string().trim().max(100).optional(),
  accountId: z.string().max(40).optional(),
  kind: z.enum(["income", "expense", "transfer"]).optional(),
  category: z.string().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional().default(200),
});

export const budgetSchema = z.object({
  category: z.string().trim().min(1, "is required").max(40),
  monthlyLimit: positiveMoney,
});

// ---------------------------------------------------------------- savings goals & investments
const amountOrMore = money.refine((n) => n >= 0, "can't be negative");
const savingsIcon = z.enum(["piggy", "shield", "home", "car", "plane", "laptop", "school", "gift", "heart", "star"]);
const investmentType = z.enum(["stocks", "funds", "crypto", "gold", "deposit", "property", "retirement", "bonds", "other"]);

export const savingsCreateSchema = z.object({
  name: z.string().trim().min(1, "is required").max(60),
  icon: savingsIcon.optional().default("piggy"),
  target: positiveMoney.nullable().optional().default(null),
  targetDate: date.nullable().optional().default(null),
  monthlyPlan: amountOrMore.optional().default(0),
  /** Money already saved for it, put in straight away. */
  initial: amountOrMore.optional().default(0),
});
export const savingsUpdateSchema = z.object({
  name: z.string().trim().min(1, "is required").max(60).optional(),
  icon: savingsIcon.optional(),
  target: positiveMoney.nullable().optional(),
  targetDate: date.nullable().optional(),
  monthlyPlan: amountOrMore.optional(),
  archived: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});
/** Positive = put in, negative = take out. */
export const savingsMoveSchema = z.object({
  amount: money.refine((n) => n !== 0, "can't be 0"),
  date: date.optional(),
  note: z.string().trim().max(200).optional().default(""),
});
/** Divide money over several goals in one go. */
export const savingsDistributeSchema = z.object({
  moves: z
    .array(z.object({ goalId: z.string().min(1).max(40), amount: positiveMoney }))
    .min(1)
    .max(50)
    .refine((m) => new Set(m.map((x) => x.goalId)).size === m.length, "lists a goal twice"),
  date: date.optional(),
  note: z.string().trim().max(200).optional().default(""),
});

const quantity = z.number().min(0).max(1e12);
export const investmentCreateSchema = z.object({
  name: z.string().trim().min(1, "is required").max(60),
  type: investmentType,
  symbol: z.string().trim().max(20).optional().default(""),
  quantity: quantity.nullable().optional().default(null),
  invested: amountOrMore,
  /** Left out = worth what was paid. */
  value: amountOrMore.optional(),
  valueDate: date.optional(),
  note: z.string().trim().max(300).optional().default(""),
});
export const investmentUpdateSchema = z.object({
  name: z.string().trim().min(1, "is required").max(60).optional(),
  type: investmentType.optional(),
  symbol: z.string().trim().max(20).optional(),
  quantity: quantity.nullable().optional(),
  invested: amountOrMore.optional(),
  value: amountOrMore.optional(),
  valueDate: date.optional(),
  note: z.string().trim().max(300).optional(),
  sold: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
});
