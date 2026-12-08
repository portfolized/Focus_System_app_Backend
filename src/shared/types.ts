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
