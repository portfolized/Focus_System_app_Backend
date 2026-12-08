import type { Prisma } from "@prisma/client";
import { Router } from "express";
import { z } from "zod";
import { currentUser, requireAuth } from "../lib/auth.js";
import { prisma } from "../lib/db.js";
import { badRequest, notFound } from "../lib/http.js";
import { toUserDTO } from "../lib/serialize.js";
import { normalizeRewards } from "../shared/types.js";

/**
 * Personal rewards bought with finished focus sessions.
 *   POST /api/rewards/redeem { id } → { user, balance }
 * The list itself is edited with PATCH /api/settings { rewardItems }.
 * Balance = all finished sessions (sum of PomoLog.sessions) - rewards.spent.
 */
export const rewardsRouter = Router();
rewardsRouter.use(requireAuth);

const redeemSchema = z.object({ id: z.string().min(1).max(40) });

rewardsRouter.post("/redeem", async (req, res) => {
  const user = currentUser(req);
  const { id } = redeemSchema.parse(req.body);
  const result = await prisma.$transaction(async (tx) => {
    // Lock the user row so two redeems at once can't both spend the same sessions.
    await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${user.id} FOR UPDATE`;
    const fresh = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
    const state = normalizeRewards(fresh.rewards);
    const item = state.items.find((r) => r.id === id);
    if (!item) throw notFound("Reward not found");
    const earned = await tx.pomoLog.aggregate({ where: { userId: user.id }, _sum: { sessions: true } });
    const balance = (earned._sum.sessions ?? 0) - state.spent;
    if (balance < item.cost) throw badRequest(`You need ${item.cost - balance} more focus session${item.cost - balance === 1 ? "" : "s"}`);
    const next = {
      ...state,
      spent: state.spent + item.cost,
      history: [{ rewardId: item.id, title: item.title, cost: item.cost, at: new Date().toISOString() }, ...state.history].slice(0, 30),
    };
    const updated = await tx.user.update({ where: { id: user.id }, data: { rewards: next as unknown as Prisma.InputJsonValue } });
    return { user: updated, balance: balance - item.cost };
  });
  res.json({ user: toUserDTO(result.user), balance: result.balance });
});
