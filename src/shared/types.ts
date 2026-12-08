// Data shapes exchanged by the API. The Flutter app mirrors these in lib/models.

export type Eisenhower = "do-first" | "schedule" | "delegate" | "eliminate";
export type FocusMode = "work" | "shortBreak" | "longBreak";

export interface SubtaskDTO {
  id: string;
  title: string;
  completed: boolean;
  sortOrder: number;
}

export interface TaskDTO {
  id: string;
  goalId: string | null;
  title: string;
  description: string;
  completed: boolean;
  completedAt: string | null;
  /** YYYY-MM-DD, or null while the task waits in its goal's queue. */
  dueDate: string | null;
  startTime: string | null;
  endTime: string | null;
  eisenhower: Eisenhower | null;
  isPriority: boolean;
  pomodoroCount: number;
  subtasks: SubtaskDTO[];
  /** Google Calendar event mirrored from this task, when the calendar is connected. */
  googleEventId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoalDTO {
  id: string;
  title: string;
  color: string;
  icon: string;
  sortOrder: number;
}

/** A break reward the user added in Settings. "short" = quick treat, "long" = bigger treat. */
export interface BreakIdea {
  id: string;
  title: string;
  emoji: string;
  length: "short" | "long";
}

export interface UserSettings {
  pomoWork: number;
  pomoShortBreak: number;
  pomoLongBreak: number;
  pomoLongInterval: number;
  youtubeUrl: string;
  alarmEnabled: boolean;
  reminderMinutes: number;
  customBreaks: BreakIdea[];
  guard: GuardConfig;
  rewards: RewardsState;
  /** ISO 4217 code used by the finance tracker, e.g. "USD". */
  currency: string;
}

// ---------------------------------------------------------------- personal rewards

/** A treat the user buys with finished focus sessions ("4 sessions → one episode"). */
export interface RewardItem {
  id: string;
  title: string;
  /** Price in finished focus sessions (1-50). */
  cost: number;
}

export interface RewardRedemption {
  rewardId: string;
  title: string;
  cost: number;
  /** ISO time */
  at: string;
}

export interface RewardsState {
  items: RewardItem[];
  /** Sessions already spent. Balance = all finished sessions (sum of pomoLogs.sessions) - spent. */
  spent: number;
  /** Most recent first, at most 30. */
  history: RewardRedemption[];
}

export function normalizeRewards(v: unknown): RewardsState {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const items = Array.isArray(o.items)
    ? o.items.flatMap((r) =>
        r && typeof r === "object" && typeof r.id === "string" && typeof r.title === "string"
          ? [{ id: r.id, title: r.title, cost: Math.min(50, Math.max(1, Math.round(Number(r.cost) || 1))) }]
          : [],
      )
    : [];
  const history = Array.isArray(o.history)
    ? o.history.flatMap((h) =>
        h && typeof h === "object" && typeof h.rewardId === "string" && typeof h.at === "string"
          ? [{ rewardId: h.rewardId, title: String(h.title ?? ""), cost: Number(h.cost) || 0, at: h.at }]
          : [],
      )
    : [];
  return { items, spent: Math.max(0, Math.round(Number(o.spent) || 0)), history: history.slice(0, 30) };
}

// ---------------------------------------------------------------- Focus Guard

/** Short-video platforms the guard understands (Android package names live in the app). */
export type ReelPlatform = "instagram" | "tiktok" | "youtube" | "facebook" | "snapchat";
export const REEL_PLATFORMS: ReelPlatform[] = ["instagram", "tiktok", "youtube", "facebook", "snapchat"];
export const REEL_PLATFORM_LABELS: Record<ReelPlatform, string> = {
  instagram: "Instagram",
  tiktok: "TikTok",
  youtube: "YouTube",
  facebook: "Facebook",
  snapchat: "Snapchat",
};
/** What the short-video surface is called on each platform. */
export const REEL_SURFACE_LABELS: Record<ReelPlatform, string> = {
  instagram: "Reels",
  tiktok: "For You feed",
  youtube: "Shorts",
  facebook: "Reels",
  snapchat: "Spotlight",
};

export interface BlockedApp {
  packageName: string;
  label: string;
}

export interface PlatformRule {
  /** Close the short-video surface (Reels / Shorts / For You / Spotlight). */
  blockReels: boolean;
  /** Keep only people you follow: Explore / For You / Discover / Watch feeds are closed too. */
  friendsOnly: boolean;
}

/**
 * Focus Guard settings, stored on the user and enforced by the phone's accessibility service.
 * The website edits them; the app enforces them.
 */
export interface GuardConfig {
  /** Master switch for the guard on the phone. */
  enabled: boolean;
  /** Close the apps in `blockedApps` while a focus session is running. */
  blockDuringFocus: boolean;
  /** Close the apps in `blockedApps` all day, focus session or not. */
  blockAllDay: boolean;
  blockedApps: BlockedApp[];
  /** Per-platform reels rules. They apply all day unless `reelsOnlyDuringFocus`. */
  reels: Record<ReelPlatform, PlatformRule>;
  reelsOnlyDuringFocus: boolean;
  /** Reel Score budget: short videos allowed per day, 0 = unlimited. The counter counts down from this. */
  dailyReelBudget: number;
  /** Changes to the guard are refused while a focus session is running. */
  strictMode: boolean;
}

export const DEFAULT_PLATFORM_RULE: PlatformRule = { blockReels: false, friendsOnly: false };

export const DEFAULT_GUARD: GuardConfig = {
  enabled: false,
  blockDuringFocus: true,
  blockAllDay: false,
  blockedApps: [],
  reels: {
    instagram: { ...DEFAULT_PLATFORM_RULE },
    tiktok: { ...DEFAULT_PLATFORM_RULE },
    youtube: { ...DEFAULT_PLATFORM_RULE },
    facebook: { ...DEFAULT_PLATFORM_RULE },
    snapchat: { ...DEFAULT_PLATFORM_RULE },
  },
  reelsOnlyDuringFocus: false,
  dailyReelBudget: 0,
  strictMode: false,
};

/** Fills in defaults for a stored (possibly partial or older) config. */
export function normalizeGuard(v: unknown): GuardConfig {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const reelsIn = (o.reels && typeof o.reels === "object" ? o.reels : {}) as Record<string, unknown>;
  const reels = {} as Record<ReelPlatform, PlatformRule>;
  for (const p of REEL_PLATFORMS) {
    const r = (reelsIn[p] && typeof reelsIn[p] === "object" ? reelsIn[p] : {}) as Record<string, unknown>;
    reels[p] = { blockReels: r.blockReels === true, friendsOnly: r.friendsOnly === true };
  }
  const apps = Array.isArray(o.blockedApps) ? o.blockedApps : [];
  return {
    enabled: o.enabled === true,
    blockDuringFocus: o.blockDuringFocus !== false,
    blockAllDay: o.blockAllDay === true,
    blockedApps: apps.flatMap((a: unknown) =>
      a && typeof a === "object" && typeof (a as BlockedApp).packageName === "string"
        ? [{ packageName: (a as BlockedApp).packageName, label: String((a as BlockedApp).label ?? "") }]
        : [],
    ),
    reels,
    reelsOnlyDuringFocus: o.reelsOnlyDuringFocus === true,
    dailyReelBudget:
      typeof o.dailyReelBudget === "number" && o.dailyReelBudget >= 0 ? Math.floor(o.dailyReelBudget) : 0,
    strictMode: o.strictMode === true,
  };
}

// ---------------------------------------------------------------- wellbeing (screen time + Reel Score)

export type AppCategory = "social" | "video" | "messaging" | "games" | "browser" | "productivity" | "other";

export interface ScreenTimeDTO {
  date: string;
  packageName: string;
  appLabel: string;
  category: AppCategory;
  minutes: number;
  opens: number;
}

export interface ReelStatDTO {
  date: string;
  platform: ReelPlatform;
  watched: number;
  blocked: number;
  minutes: number;
}

export interface WellbeingDTO {
  /** Last 30 days of per-app screen time reported by the phone. */
  screenTime: ScreenTimeDTO[];
  /** Last 30 days of Reel Score counts reported by the phone. */
  reels: ReelStatDTO[];
  /** When the phone last reported (ISO); null = never. */
  lastReportAt: string | null;
}

// ---------------------------------------------------------------- Google Calendar

export interface GoogleStatusDTO {
  /** The server has Google OAuth credentials configured. */
  available: boolean;
  connected: boolean;
  email: string;
  calendarId: string;
  syncEnabled: boolean;
  lastSyncAt: string | null;
}

export interface UserDTO {
  id: string;
  email: string;
  name: string;
  xp: number;
  timezone: string;
  settings: UserSettings;
  createdAt: string;
}

export interface PomoLogDTO {
  id: string;
  date: string;
  taskId: string | null;
  sessions: number;
  minutes: number;
}

export interface FocusDTO {
  mode: FocusMode;
  running: boolean;
  /** Epoch ms when the current phase ends (only when running). */
  endsAt: number | null;
  /** Remaining seconds (authoritative when paused, informational when running). */
  secondsLeft: number;
  totalSeconds: number;
  sessionCount: number;
  attachedTaskId: string | null;
  /** The reward picked for the current break. */
  breakActivity: string | null;
  version: number;
}

export interface XpEvent {
  amount: number;
  reason: string;
  total: number;
  level: number;
  leveledUp: boolean;
}

export interface BootstrapDTO {
  user: UserDTO;
  goals: GoalDTO[];
  tasks: TaskDTO[];
  pomoLogs: PomoLogDTO[];
  streakDays: string[];
  focus: FocusDTO;
  wellbeing: WellbeingDTO;
  google: GoogleStatusDTO;
  events: XpEvent[];
  serverTime: number;
  today: string;
}

// ---------------------------------------------------------------- finance tracker
// All amounts are integers in minor units (cents) of the user's currency.

export const ACCOUNT_TYPES = ["cash", "bank", "card", "savings", "investment", "loan"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];
/** Accounts whose balance is money owed (shown as liabilities). */
export const LIABILITY_TYPES: readonly AccountType[] = ["card", "loan"];

export const TX_KINDS = ["income", "expense", "transfer"] as const;
export type TxKind = (typeof TX_KINDS)[number];

export const EXPENSE_CATEGORIES = [
  "Food", "Groceries", "Transport", "Housing", "Bills", "Shopping", "Health",
  "Entertainment", "Education", "Travel", "Subscriptions", "Gifts", "Other",
] as const;
export const INCOME_CATEGORIES = ["Salary", "Business", "Freelance", "Investments", "Gifts", "Refunds", "Other"] as const;

export interface FinanceAccountDTO {
  id: string;
  name: string;
  type: AccountType;
  openingBalance: number;
  /** Opening balance plus every transaction. Negative on a card/loan = owed. */
  balance: number;
  archived: boolean;
  sortOrder: number;
}

export interface TransactionDTO {
  id: string;
  kind: TxKind;
  amount: number;
  category: string;
  note: string;
  date: string; // YYYY-MM-DD
  accountId: string | null;
  toAccountId: string | null;
  createdAt: string;
}

export interface BudgetDTO {
  id: string;
  category: string;
  monthlyLimit: number;
}

export interface FinanceCategoryStat {
  category: string;
  amount: number;
  /** Same category last month. */
  prevAmount: number;
  count: number;
  /** Monthly limit when a budget exists for it. */
  budget: number | null;
}

export interface FinanceMonthStat {
  month: string; // YYYY-MM
  income: number;
  expense: number;
  net: number;
}

export interface FinanceSummaryDTO {
  currency: string;
  month: string; // YYYY-MM being viewed
  accounts: FinanceAccountDTO[];
  budgets: BudgetDTO[];
  /** That month's transactions, newest first. */
  transactions: TransactionDTO[];
  totals: {
    /** Accounts plus investment holdings, minus what is owed. */
    netWorth: number;
    /** Positive account balances plus the value of the investment holdings. */
    assets: number;
    liabilities: number; // positive number owed
    income: number;
    expense: number;
    net: number;
    /** net / income, null without income. */
    savingsRate: number | null;
    /** expense / days elapsed in the month (whole month when it's over). */
    dailyAvgExpense: number;
    /** Expense pace extrapolated to the end of the month. */
    projectedExpense: number;
    prevIncome: number;
    prevExpense: number;
    budgetTotal: number;
    budgetSpent: number;
    txCount: number;
    /** Average monthly expense over the trend months that had activity. */
    avgMonthlyExpense: number;
  };
  byCategory: FinanceCategoryStat[]; // expenses, largest first
  incomeByCategory: { category: string; amount: number }[];
  /** Last 12 months ending with `month`, oldest first. */
  trend: FinanceMonthStat[];
  /** Every day of `month`. */
  daily: { date: string; income: number; expense: number }[];
  topExpenses: TransactionDTO[];
  /** Savings goals and what is left to spend. Always "now", whatever month is viewed. */
  plan: MoneyPlanDTO;
  /** Investment holdings. Always "now". */
  portfolio: PortfolioDTO;
}

// ---------------------------------------------------------------- savings goals & free to spend

/** Account types that count as money you can divide up (cards, loans and investments don't). */
export const MONEY_TYPES: readonly AccountType[] = ["cash", "bank", "savings"];

export const SAVINGS_ICONS = ["piggy", "shield", "home", "car", "plane", "laptop", "school", "gift", "heart", "star"] as const;
export type SavingsIcon = (typeof SAVINGS_ICONS)[number];

/** done = target reached · on_track / behind = against the target date · none = nothing to judge. */
export type SavingsStatus = "done" | "on_track" | "behind" | "none";

export interface SavingsGoalDTO {
  id: string;
  name: string;
  icon: SavingsIcon;
  /** null = an open pot with no target. */
  target: number | null;
  targetDate: string | null; // YYYY-MM-DD
  /** What the user means to put in each month (0 = no plan). */
  monthlyPlan: number;
  /** Money sitting in it now. */
  saved: number;
  savedThisMonth: number;
  /** target − saved, never below 0; 0 without a target. */
  remaining: number;
  /** What it takes per month to reach the target by the target date; null without both. */
  neededPerMonth: number | null;
  /** The pace used for the forecast: the monthly plan, else the average of the last 3 months. */
  pace: number;
  /** YYYY-MM the target is reached at that pace; null when unknown or already reached. */
  projectedMonth: string | null;
  status: SavingsStatus;
  /** Closed: its money counts as free again. */
  archived: boolean;
  sortOrder: number;
}

export interface SavingsMoveDTO {
  id: string;
  goalId: string;
  /** Positive = put in, negative = taken out. */
  amount: number;
  date: string;
  note: string;
  createdAt: string;
}

export interface MoneyPlanDTO {
  /** Balance of the cash, bank and savings accounts (not archived). */
  money: number;
  /** Owed on cards right now: kept back for the bill. */
  cardDebt: number;
  /** Total sitting in the open savings goals. */
  setAside: number;
  /** money − cardDebt − setAside. Negative = more set aside than there is. */
  spendable: number;
  /** Days left in the current month, today included. */
  daysLeft: number;
  /** spendable / daysLeft, 0 when nothing is free. */
  perDay: number;
  monthlyPlanTotal: number;
  savedThisMonth: number;
  /** True when at least one cash, bank or savings account exists. */
  hasMoneyAccounts: boolean;
  goals: SavingsGoalDTO[];
  /** Latest moves, newest first. */
  recentMoves: SavingsMoveDTO[];
}

// ---------------------------------------------------------------- investments

export const INVESTMENT_TYPES = ["stocks", "funds", "crypto", "gold", "deposit", "property", "retirement", "bonds", "other"] as const;
export type InvestmentType = (typeof INVESTMENT_TYPES)[number];

export interface InvestmentDTO {
  id: string;
  name: string;
  type: InvestmentType;
  symbol: string;
  quantity: number | null;
  /** What was paid in. */
  invested: number;
  /** What it is worth now (typed in by the user). */
  value: number;
  valueDate: string; // YYYY-MM-DD the value was last updated
  gain: number;
  /** gain / invested; null when nothing was invested. */
  returnRate: number | null;
  note: string;
  /** Sold holdings stay in the list but count for nothing. */
  sold: boolean;
  sortOrder: number;
}

export interface PortfolioDTO {
  invested: number;
  value: number;
  gain: number;
  returnRate: number | null;
  /** Holdings still held, grouped by type, largest first. share is 0..1 of the value. */
  byType: { type: InvestmentType; value: number; invested: number; share: number; count: number }[];
  holdings: InvestmentDTO[];
}

// ---------------------------------------------------------------- AI actions
// What the assistant proposes. Nothing runs until the user taps it; the client then sends `requests`
// in order through the normal endpoints. "{goalId}" in a later path/body is replaced with the id of
// the goal the first request created (only create_goal uses it).

export type AiActionType =
  | "create_task"
  | "update_task"
  | "delete_task"
  | "create_goal"
  | "add_transaction"
  | "set_budget"
  | "create_savings_goal"
  | "add_to_savings"
  | "start_focus"
  | "start_break";

export interface AiRequest {
  method: "POST" | "PATCH" | "PUT" | "DELETE";
  path: string; // e.g. "/api/tasks"
  body?: Record<string, unknown>;
}

export interface AiAction {
  id: string;
  type: AiActionType;
  /** Ready-to-show button text, e.g. "Add task: Draft intro · Tue 10 Dec". */
  label: string;
  requests: AiRequest[];
  /** start_focus: the task to attach (the client switches to Focus after running it). */
  taskId?: string | null;
}

export interface AiInsight {
  area: "focus" | "tasks" | "money";
  title: string;
  detail: string;
}

/** A lasting fact the assistant saved about the user (visible and deletable in Settings). */
export interface AiMemoryItem {
  id: string;
  text: string;
  at: string; // YYYY-MM-DD it was saved
}
