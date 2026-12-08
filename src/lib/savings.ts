import type { Investment, SavingsGoal, SavingsMove } from "@prisma/client";
import { prisma } from "./db.js";
import {
  INVESTMENT_TYPES,
  MONEY_TYPES,
  SAVINGS_ICONS,
  type FinanceAccountDTO,
  type InvestmentDTO,
  type InvestmentType,
  type MoneyPlanDTO,
  type PortfolioDTO,
  type SavingsGoalDTO,
  type SavingsIcon,
  type SavingsMoveDTO,
  type SavingsStatus,
} from "../shared/types.js";

const n = (v: bigint | number | null | undefined) => Number(v ?? 0);

const monthIndex = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const monthFromIndex = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
const dayNumber = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86_400_000;

/** The note on the move that carries what was already saved when a goal is created. */
export const STARTING_NOTE = "Starting amount";

/** Days left in today's month, today included. */
export function daysLeftInMonth(today: string) {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Math.max(1, days - Number(today.slice(8, 10)) + 1);
}

export function toMoveDTO(m: SavingsMove): SavingsMoveDTO {
  return { id: m.id, goalId: m.goalId, amount: n(m.amount), date: m.date, note: m.note, createdAt: m.createdAt.toISOString() };
}

/**
 * Progress and forecast for one savings goal.
 * `recent` is what went in (net) over the current month and the two before it.
 */
export function goalStats(
  g: SavingsGoal,
  sums: { saved: number; thisMonth: number; recent: number },
  today: string,
): SavingsGoalDTO {
  const saved = Math.max(0, sums.saved);
  const target = g.target == null ? null : n(g.target);
  const monthlyPlan = n(g.monthlyPlan);
  const remaining = target == null ? 0 : Math.max(0, target - saved);
  const nowIdx = monthIndex(today);

  // Pace: the plan when there is one, else the average of the months it has existed (up to 3).
  const monthsActive = Math.min(3, Math.max(1, nowIdx - monthIndex(g.createdAt.toISOString().slice(0, 7)) + 1));
  const pace = monthlyPlan > 0 ? monthlyPlan : Math.max(0, Math.round(sums.recent / monthsActive));

  let neededPerMonth: number | null = null;
  if (target != null && g.targetDate && remaining > 0) {
    const daysLeft = dayNumber(g.targetDate) - dayNumber(today);
    neededPerMonth = daysLeft <= 0 ? remaining : Math.ceil(remaining / Math.max(1, Math.ceil(daysLeft / 30.44)));
  }

  let projectedMonth: string | null = null;
  if (target != null && remaining > 0 && pace > 0) {
    const months = Math.min(1200, Math.ceil(remaining / pace));
    // This month still counts unless its share already went in.
    projectedMonth = monthFromIndex(nowIdx + (sums.thisMonth >= pace ? months : months - 1));
  }

  let status: SavingsStatus = "none";
  if (target != null) {
    if (saved >= target) status = "done";
    else if (g.targetDate && (pace > 0 || saved > 0)) {
      status = g.targetDate >= today && neededPerMonth != null && pace >= neededPerMonth ? "on_track" : "behind";
    }
  }

  return {
    id: g.id,
    name: g.name,
    icon: (SAVINGS_ICONS as readonly string[]).includes(g.icon) ? (g.icon as SavingsIcon) : "piggy",
    target,
    targetDate: g.targetDate,
    monthlyPlan,
    saved,
    savedThisMonth: sums.thisMonth,
    remaining,
    neededPerMonth,
    pace,
    projectedMonth,
    status,
    archived: g.archived,
    sortOrder: g.sortOrder,
  };
}

/** What is in one goal right now. */
export async function goalSaved(userId: string, goalId: string) {
  const a = await prisma.savingsMove.aggregate({ where: { userId, goalId }, _sum: { amount: true } });
  return n(a._sum.amount);
}

/**
 * The money plan: every savings goal with its progress, and what is left to spend once card bills
 * and the money set aside are taken off the cash, bank and savings accounts.
 */
export async function moneyPlan(userId: string, accounts: FinanceAccountDTO[], today: string): Promise<MoneyPlanDTO> {
  const monthStart = `${today.slice(0, 7)}-01`;
  const recentStart = `${monthFromIndex(monthIndex(today) - 2)}-01`;
  const byGoal = (where: object) => prisma.savingsMove.groupBy({ by: ["goalId"], where: { userId, ...where }, _sum: { amount: true } });

  const [goals, all, thisMonth, recent, moves] = await Promise.all([
    prisma.savingsGoal.findMany({ where: { userId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }),
    byGoal({}),
    // Money that was already there when the goal was made says nothing about this month or the pace.
    byGoal({ date: { gte: monthStart }, note: { not: STARTING_NOTE } }),
    byGoal({ date: { gte: recentStart }, note: { not: STARTING_NOTE } }),
    prisma.savingsMove.findMany({ where: { userId }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 40 }),
  ]);
  const sum = (rows: { goalId: string; _sum: { amount: bigint | null } }[]) => new Map(rows.map((r) => [r.goalId, n(r._sum.amount)]));
  const allBy = sum(all);
  const monthBy = sum(thisMonth);
  const recentBy = sum(recent);

  const dtos = goals.map((g) =>
    goalStats(g, { saved: allBy.get(g.id) ?? 0, thisMonth: monthBy.get(g.id) ?? 0, recent: recentBy.get(g.id) ?? 0 }, today),
  );
  const open = dtos.filter((g) => !g.archived);

  let money = 0;
  let cardDebt = 0;
  let hasMoneyAccounts = false;
  for (const a of accounts) {
    if (a.archived) continue;
    if (MONEY_TYPES.includes(a.type)) {
      money += a.balance;
      hasMoneyAccounts = true;
    } else if (a.type === "card" && a.balance < 0) cardDebt += -a.balance;
  }
  const setAside = open.reduce((s, g) => s + g.saved, 0);
  const spendable = money - cardDebt - setAside;
  const daysLeft = daysLeftInMonth(today);

  return {
    money,
    cardDebt,
    setAside,
    spendable,
    daysLeft,
    perDay: spendable > 0 ? Math.floor(spendable / daysLeft) : 0,
    monthlyPlanTotal: open.filter((g) => g.status !== "done").reduce((s, g) => s + g.monthlyPlan, 0),
    savedThisMonth: open.reduce((s, g) => s + g.savedThisMonth, 0),
    hasMoneyAccounts,
    goals: dtos,
    recentMoves: moves.map(toMoveDTO),
  };
}

// ---------------------------------------------------------------- investments

export function toInvestmentDTO(i: Investment): InvestmentDTO {
  const invested = n(i.invested);
  const value = n(i.value);
  return {
    id: i.id,
    name: i.name,
    type: (INVESTMENT_TYPES as readonly string[]).includes(i.type) ? (i.type as InvestmentType) : "other",
    symbol: i.symbol,
    quantity: i.quantity,
    invested,
    value,
    valueDate: i.valueDate,
    gain: value - invested,
    returnRate: invested > 0 ? (value - invested) / invested : null,
    note: i.note,
    sold: i.sold,
    sortOrder: i.sortOrder,
  };
}

/** Every holding plus the totals of the ones still held. */
export async function portfolio(userId: string): Promise<PortfolioDTO> {
  const rows = await prisma.investment.findMany({ where: { userId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
  const holdings = rows.map(toInvestmentDTO);
  let invested = 0;
  let value = 0;
  const types = new Map<InvestmentType, { value: number; invested: number; count: number }>();
  for (const h of holdings) {
    if (h.sold) continue;
    invested += h.invested;
    value += h.value;
    const t = types.get(h.type) ?? { value: 0, invested: 0, count: 0 };
    t.value += h.value;
    t.invested += h.invested;
    t.count++;
    types.set(h.type, t);
  }
  return {
    invested,
    value,
    gain: value - invested,
    returnRate: invested > 0 ? (value - invested) / invested : null,
    byType: [...types]
      .map(([type, t]) => ({ type, ...t, share: value > 0 ? t.value / value : 0 }))
      .sort((a, b) => b.value - a.value || a.type.localeCompare(b.type)),
    holdings,
  };
}
