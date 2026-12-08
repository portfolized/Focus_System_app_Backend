import type { Budget, FinanceAccount, Transaction } from "@prisma/client";
import { prisma } from "./db.js";
import { shiftDate } from "../shared/logic.js";
import {
  ACCOUNT_TYPES,
  type AccountType,
  type BudgetDTO,
  type FinanceAccountDTO,
  type FinanceSummaryDTO,
  type TransactionDTO,
} from "../shared/types.js";
import { moneyPlan, portfolio } from "./savings.js";

const n = (v: bigint | number | null | undefined) => Number(v ?? 0);

export function toTransactionDTO(t: Transaction): TransactionDTO {
  return {
    id: t.id,
    kind: t.kind === "income" || t.kind === "transfer" ? t.kind : "expense",
    amount: n(t.amount),
    category: t.category,
    note: t.note,
    date: t.date,
    accountId: t.accountId,
    toAccountId: t.toAccountId,
    createdAt: t.createdAt.toISOString(),
  };
}

export function toBudgetDTO(b: Budget): BudgetDTO {
  return { id: b.id, category: b.category, monthlyLimit: n(b.monthlyLimit) };
}

function accountType(t: string): AccountType {
  return (ACCOUNT_TYPES as readonly string[]).includes(t) ? (t as AccountType) : "cash";
}

/** Every account with its balance: opening + income − expense − transfers out + transfers in. */
export async function accountsWithBalances(userId: string): Promise<FinanceAccountDTO[]> {
  const [accounts, byAccount, transfersIn] = await Promise.all([
    prisma.financeAccount.findMany({ where: { userId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }),
    prisma.transaction.groupBy({
      by: ["accountId", "kind"],
      where: { userId, accountId: { not: null } },
      _sum: { amount: true },
    }),
    prisma.transaction.groupBy({
      by: ["toAccountId"],
      where: { userId, kind: "transfer", toAccountId: { not: null } },
      _sum: { amount: true },
    }),
  ]);
  const delta = new Map<string, number>();
  const add = (id: string | null, v: number) => {
    if (id) delta.set(id, (delta.get(id) ?? 0) + v);
  };
  for (const g of byAccount) add(g.accountId, g.kind === "income" ? n(g._sum.amount) : -n(g._sum.amount));
  for (const g of transfersIn) add(g.toAccountId, n(g._sum.amount));
  return accounts.map((a: FinanceAccount) => ({
    id: a.id,
    name: a.name,
    type: accountType(a.type),
    openingBalance: n(a.openingBalance),
    balance: n(a.openingBalance) + (delta.get(a.id) ?? 0),
    archived: a.archived,
    sortOrder: a.sortOrder,
  }));
}

/** "2026-12" → { start: "2026-12-01", end: "2027-01-01" } (end exclusive). */
export function monthRange(month: string) {
  return { start: `${month}-01`, end: `${shiftMonth(month, 1)}-01` };
}

export function shiftMonth(month: string, by: number) {
  const [y, m] = month.split("-").map(Number);
  const i = y * 12 + (m - 1) + by;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}

/** Everything the finance screen shows for one month, computed on the server so web and app agree. */
export async function financeSummary(userId: string, currency: string, month: string, today: string): Promise<FinanceSummaryDTO> {
  const { start, end } = monthRange(month);
  const prev = monthRange(shiftMonth(month, -1));
  const trendStart = monthRange(shiftMonth(month, -11)).start;

  const [accounts, holdings, budgets, monthTx, dayTotals, prevByCat] = await Promise.all([
    accountsWithBalances(userId),
    portfolio(userId),
    prisma.budget.findMany({ where: { userId }, orderBy: { category: "asc" } }),
    prisma.transaction.findMany({
      where: { userId, date: { gte: start, lt: end } },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      take: 2000,
    }),
    prisma.transaction.groupBy({
      by: ["date", "kind"],
      where: { userId, date: { gte: trendStart, lt: end }, kind: { in: ["income", "expense"] } },
      _sum: { amount: true },
    }),
    prisma.transaction.groupBy({
      by: ["category"],
      where: { userId, kind: "expense", date: { gte: prev.start, lt: prev.end } },
      _sum: { amount: true },
    }),
  ]);

  // 12-month trend.
  const months = new Map<string, { income: number; expense: number }>();
  for (let i = 11; i >= 0; i--) months.set(shiftMonth(month, -i), { income: 0, expense: 0 });
  for (const g of dayTotals) {
    const m = months.get(g.date.slice(0, 7));
    if (!m) continue;
    if (g.kind === "income") m.income += n(g._sum.amount);
    else m.expense += n(g._sum.amount);
  }
  const trend = [...months].map(([m, v]) => ({ month: m, ...v, net: v.income - v.expense }));
  const prevStat = months.get(shiftMonth(month, -1)) ?? { income: 0, expense: 0 };
  const active = trend.filter((t) => t.expense > 0);
  const avgMonthlyExpense = active.length ? Math.round(active.reduce((s, t) => s + t.expense, 0) / active.length) : 0;

  // This month.
  let income = 0;
  let expense = 0;
  const cats = new Map<string, { amount: number; count: number }>();
  const incomeCats = new Map<string, number>();
  const daily = new Map<string, { income: number; expense: number }>();
  for (let d = start; d < end; d = shiftDate(d, 1)) daily.set(d, { income: 0, expense: 0 });
  for (const t of monthTx) {
    const amt = n(t.amount);
    const day = daily.get(t.date);
    const cat = t.category || "Other";
    if (t.kind === "income") {
      income += amt;
      incomeCats.set(cat, (incomeCats.get(cat) ?? 0) + amt);
      if (day) day.income += amt;
    } else if (t.kind === "expense") {
      expense += amt;
      const c = cats.get(cat) ?? { amount: 0, count: 0 };
      c.amount += amt;
      c.count++;
      cats.set(cat, c);
      if (day) day.expense += amt;
    }
  }

  const budgetFor = new Map(budgets.map((b) => [b.category, n(b.monthlyLimit)]));
  const prevCat = new Map(prevByCat.map((g) => [g.category || "Other", n(g._sum.amount)]));
  const byCategory = [...cats].map(([category, c]) => ({
    category,
    amount: c.amount,
    count: c.count,
    prevAmount: prevCat.get(category) ?? 0,
    budget: budgetFor.get(category) ?? null,
  }));
  // Budgets with nothing spent yet still show (at 0).
  for (const [category, limit] of budgetFor) {
    if (!cats.has(category)) byCategory.push({ category, amount: 0, count: 0, prevAmount: prevCat.get(category) ?? 0, budget: limit });
  }
  byCategory.sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category));

  const daysInMonth = daily.size;
  const elapsed = today < start ? 0 : today >= end ? daysInMonth : Number(today.slice(8, 10));
  const dailyAvgExpense = elapsed ? Math.round(expense / elapsed) : 0;
  const projectedExpense = elapsed ? Math.round((expense / elapsed) * daysInMonth) : expense;

  let assets = 0;
  let liabilities = 0;
  for (const a of accounts) {
    if (a.archived) continue;
    if (a.balance > 0) assets += a.balance;
    else if (a.balance < 0) liabilities += -a.balance;
  }
  // Investment holdings are assets too.
  assets += holdings.value;
  const plan = await moneyPlan(userId, accounts, today);
  const budgetTotal = budgets.reduce((s, b) => s + n(b.monthlyLimit), 0);
  const budgetSpent = byCategory.reduce((s, c) => s + (c.budget != null ? c.amount : 0), 0);

  return {
    currency,
    month,
    accounts,
    budgets: budgets.map(toBudgetDTO),
    transactions: monthTx.map(toTransactionDTO),
    totals: {
      netWorth: assets - liabilities,
      assets,
      liabilities,
      income,
      expense,
      net: income - expense,
      savingsRate: income > 0 ? (income - expense) / income : null,
      dailyAvgExpense,
      projectedExpense,
      prevIncome: prevStat.income,
      prevExpense: prevStat.expense,
      budgetTotal,
      budgetSpent,
      txCount: monthTx.length,
      avgMonthlyExpense,
    },
    byCategory,
    incomeByCategory: [...incomeCats].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount),
    trend,
    daily: [...daily].map(([date, v]) => ({ date, ...v })),
    topExpenses: monthTx
      .filter((t) => t.kind === "expense")
      .sort((a, b) => n(b.amount) - n(a.amount))
      .slice(0, 5)
      .map(toTransactionDTO),
    plan,
    portfolio: holdings,
  };
}

/** A short plain-text money snapshot for the AI assistant. */
export function financeFacts(s: FinanceSummaryDTO) {
  const fmt = (c: number) => `${(c / 100).toFixed(2)} ${s.currency}`;
  const t = s.totals;
  const goals = s.plan.goals.filter((g) => !g.archived);
  const held = s.portfolio.holdings.filter((h) => !h.sold);
  if (!s.accounts.length && !t.txCount && !t.prevExpense && !goals.length && !held.length) return "No money tracked yet.";
  const lines = [
    `Net worth ${fmt(t.netWorth)} (assets ${fmt(t.assets)}, owed ${fmt(t.liabilities)}).`,
    `This month: income ${fmt(t.income)}, spent ${fmt(t.expense)}, saved ${fmt(t.net)}${t.savingsRate != null ? ` (${Math.round(t.savingsRate * 100)}%)` : ""}.`,
    `Last month: income ${fmt(t.prevIncome)}, spent ${fmt(t.prevExpense)}.`,
  ];
  if (s.byCategory.length) {
    lines.push(
      "Spending by category this month: " +
        s.byCategory
          .slice(0, 8)
          .map((c) => `${c.category} ${fmt(c.amount)}${c.budget != null ? ` of ${fmt(c.budget)} budget` : ""}`)
          .join("; ") +
        ".",
    );
  }
  const p = s.plan;
  if (p.hasMoneyAccounts || goals.length) {
    lines.push(
      `Free to spend now ${fmt(p.spendable)} (cash, bank and savings accounts ${fmt(p.money)}` +
        `${p.cardDebt ? `, minus card bills ${fmt(p.cardDebt)}` : ""}, minus ${fmt(p.setAside)} set aside in savings goals)` +
        `${p.perDay > 0 ? `; about ${fmt(p.perDay)} a day for the ${p.daysLeft} days left this month` : ""}.`,
    );
  }
  if (goals.length) {
    lines.push(
      "Savings goals: " +
        goals
          .slice(0, 12)
          .map(
            (g) =>
              `[${g.id}] ${g.name} ${fmt(g.saved)}${g.target != null ? ` of ${fmt(g.target)}` : ""}` +
              `${g.targetDate ? ` by ${g.targetDate}` : ""}${g.monthlyPlan ? `, plan ${fmt(g.monthlyPlan)}/month` : ""}` +
              `${g.status !== "none" ? ` (${g.status.replace("_", " ")})` : ""}`,
          )
          .join("; ") +
        ".",
    );
  }
  if (held.length) {
    const f = s.portfolio;
    lines.push(
      `Investments worth ${fmt(f.value)} (paid in ${fmt(f.invested)}, ${f.gain >= 0 ? "gain" : "loss"} ${fmt(Math.abs(f.gain))}` +
        `${f.returnRate != null ? `, ${(f.returnRate * 100).toFixed(1)}%` : ""}): ` +
        held
          .slice(0, 12)
          .map((h) => `${h.name} (${h.type}) ${fmt(h.value)}`)
          .join("; ") +
        ".",
    );
  }
  return lines.join("\n");
}
