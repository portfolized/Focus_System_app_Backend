import type { Prisma } from "@prisma/client";
import { Router } from "express";
import { prisma } from "../lib/db.js";
import { currentUser, requireAuth } from "../lib/auth.js";
import { buildBootstrap } from "../lib/bootstrap.js";
import { applyFocusAction, getFocusState, phaseSeconds, reconcileFocus } from "../lib/focus.js";
import { badRequest, requestTimeZone } from "../lib/http.js";
import { toFocusDTO, toUserDTO } from "../lib/serialize.js";
import { findOwnedTask } from "../lib/tasks.js";
import { focusActionSchema, settingsSchema } from "../lib/validation.js";
import { youtubeId } from "../shared/logic.js";
import { normalizeGuard, normalizeRewards, REEL_PLATFORMS, type GuardConfig } from "../shared/types.js";

/** True when `next` protects less than `cur` (a rule turned off, an app removed, a smaller budget…). */
function loosens(cur: GuardConfig, next: GuardConfig) {
  if (cur.enabled && !next.enabled) return true;
  if (cur.blockDuringFocus && !next.blockDuringFocus) return true;
  if (cur.blockAllDay && !next.blockAllDay) return true;
  if (cur.strictMode && !next.strictMode) return true;
  const kept = new Set(next.blockedApps.map((a) => a.packageName));
  if (cur.blockedApps.some((a) => !kept.has(a.packageName))) return true;
  if (!cur.reelsOnlyDuringFocus && next.reelsOnlyDuringFocus) return true;
  if (cur.dailyReelBudget > 0 && (next.dailyReelBudget === 0 || next.dailyReelBudget > cur.dailyReelBudget)) return true;
  return REEL_PLATFORMS.some(
    (p) => (cur.reels[p].blockReels && !next.reels[p].blockReels) || (cur.reels[p].friendsOnly && !next.reels[p].friendsOnly),
  );
}

/** A focus session that has started: running, or paused partway. */
function inWorkSession(f: { mode: string; running: boolean; secondsLeft: number; totalSeconds: number }) {
  return f.mode === "work" && (f.running || f.secondsLeft < f.totalSeconds);
}

/** GET /api/bootstrap — everything a client needs to render, in one round trip. */
export const bootstrapRouter = Router();
bootstrapRouter.get("/", requireAuth, async (req, res) => {
  let user = currentUser(req);
  const tz = requestTimeZone(req, user.timezone);
  if (tz !== user.timezone) {
    user = await prisma.user.update({ where: { id: user.id }, data: { timezone: tz } });
  }
  res.json(await buildBootstrap(user, tz));
});

export const focusRouter = Router();
focusRouter.use(requireAuth);

/** GET /api/focus — current timer; also advances finished phases (logs sessions + XP). */
focusRouter.get("/", async (req, res) => {
  const user = currentUser(req);
  const { state, events } = await reconcileFocus(user, requestTimeZone(req, user.timezone));
  res.json({ focus: toFocusDTO(state), events, serverTime: Date.now() });
});

/**
 * POST /api/focus { action: start [taskId] | pause | reset | skip }, { action: attach, taskId },
 * { action: mode, mode } or { action: break, mode, activity }.
 */
focusRouter.post("/", async (req, res) => {
  const user = currentUser(req);
  const action = focusActionSchema.parse(req.body);
  if ((action.action === "attach" || action.action === "start") && action.taskId) {
    await findOwnedTask(user.id, action.taskId);
  }
  const { state, events } = await reconcileFocus(user, requestTimeZone(req, user.timezone));
  // Strict mode: a running or paused-partway session can't be thrown away (Reset / back to a fresh session),
  // otherwise "reset, then switch the guard off" would get around it.
  const guardNow = normalizeGuard(user.guardConfig);
  const discards = action.action === "reset" || (action.action === "mode" && action.mode === "work");
  if (discards && guardNow.enabled && guardNow.strictMode && inWorkSession(state)) {
    throw badRequest("Strict mode is on: finish your focus session first");
  }
  const next = await applyFocusAction(user, state, action);
  res.json({ focus: toFocusDTO(next), events, serverTime: Date.now() });
});

/** PATCH /api/settings — timer lengths, YouTube link, alarm, reminder lead time, custom breaks, Focus Guard. */
export const settingsRouter = Router();
settingsRouter.patch("/", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const { guard, rewardItems, ...rest } = settingsSchema.parse(req.body);
  if (rest.youtubeUrl && !youtubeId(rest.youtubeUrl)) throw badRequest("Paste a valid YouTube link");

  if (guard) {
    // Strict mode: the guard cannot be loosened while a work session is under way — running or merely paused.
    // (Reconciling first means a session that already ended no longer counts.)
    const current = normalizeGuard(user.guardConfig);
    const { state: f } = await reconcileFocus(user, requestTimeZone(req, user.timezone));
    if (current.strictMode && current.enabled && inWorkSession(f) && loosens(current, guard)) {
      throw badRequest("Strict mode is on: finish your focus session before changing the guard");
    }
  }
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      ...rest,
      ...(guard ? { guardConfig: guard } : {}),
      // Editing the reward list keeps what was already spent and the history.
      ...(rewardItems
        ? { rewards: { ...normalizeRewards(user.rewards), items: rewardItems } as unknown as Prisma.InputJsonValue }
        : {}),
    },
  });

  // Like the original: a paused timer picks up the new length for its current phase.
  let focus = await getFocusState(updated);
  const durationChanged =
    rest.pomoWork !== undefined || rest.pomoShortBreak !== undefined || rest.pomoLongBreak !== undefined;
  // A session paused partway keeps its progress (otherwise changing a length would wipe it, and in strict mode
  // it would end the session); the new length applies from the next phase.
  const midPhase = focus.secondsLeft < focus.totalSeconds;
  if (durationChanged && !focus.running && !midPhase) {
    const secs = phaseSeconds(focus.mode, updated);
    if (secs !== focus.totalSeconds) {
      focus = await prisma.focusState.update({
        where: { userId: user.id },
        data: { secondsLeft: secs, totalSeconds: secs, version: { increment: 1 } },
      });
    }
  }
  res.json({ user: toUserDTO(updated), focus: toFocusDTO(focus) });
});
