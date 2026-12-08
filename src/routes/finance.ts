import { Router } from "express";
import { prisma } from "../lib/db.js";
import { currentUser, requireAuth } from "../lib/auth.js";
import { badRequest, notFound, requestToday } from "../lib/http.js";
import { financeSummary, monthRange, toBudgetDTO, toTransactionDTO, accountsWithBalances } from "../lib/finance.js";
import {
  accountCreateSchema,
  accountUpdateSchema,
  budgetSchema,
  monthSchema,
  txCreateSchema,
  txQuerySchema,
  txUpdateSchema,
} from "../lib/validation.js";

export const financeRouter = Router();
financeRouter.use(requireAuth);

/** Both accounts on a transaction must belong to the caller; a transfer needs two different ones. */
async function checkAccounts(userId: string, kind: string, accountId: string | null, toAccountId: string | null) {
  if (kind === "transfer") {
    if (!accountId || !toAccountId) throw badRequest("A transfer needs a from and a to account");
    if (accountId === toAccountId) throw badRequest("Pick two different accounts");
  }
  const ids = [accountId, kind === "transfer" ? toAccountId : null].filter((x): x is string => !!x);
  if (!ids.length) return;
  const owned = await prisma.financeAccount.count({ where: { userId, id: { in: ids } } });
  if (owned !== new Set(ids).size) throw notFound("Account not found");
}

/** GET /api/finance?month=YYYY-MM — the whole finance screen for one month. */
financeRouter.get("/", async (req, res) => {
  const user = currentUser(req);
  const today = requestToday(req, user.timezone);
  const month = req.query.month ? monthSchema.parse(req.query.month) : today.slice(0, 7);
  res.json(await financeSummary(user.id, user.currency, month, today));
});

/** GET /api/finance/transactions — search/filter across all months. */
financeRouter.get("/transactions", async (req, res) => {
  const user = currentUser(req);
  const q = txQuerySchema.parse(req.query);
  const range = q.month ? monthRange(q.month) : null;
  const rows = await prisma.transaction.findMany({
    where: {
      userId: user.id,
      ...(range ? { date: { gte: range.start, lt: range.end } } : {}),
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.category ? { category: q.category } : {}),
      ...(q.accountId ? { OR: [{ accountId: q.accountId }, { toAccountId: q.accountId }] } : {}),
      ...(q.q
        ? { AND: [{ OR: [{ note: { contains: q.q, mode: "insensitive" as const } }, { category: { contains: q.q, mode: "insensitive" as const } }] }] }
        : {}),
    },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: q.limit,
  });
  res.json({ transactions: rows.map(toTransactionDTO) });
});

/** GET /api/finance/export — every transaction as CSV. */
financeRouter.get("/export", async (req, res) => {
  const user = currentUser(req);
  const [rows, accounts] = await Promise.all([
    prisma.transaction.findMany({ where: { userId: user.id }, orderBy: [{ date: "asc" }, { createdAt: "asc" }] }),
    prisma.financeAccount.findMany({ where: { userId: user.id }, select: { id: true, name: true } }),
  ]);
  const name = new Map(accounts.map((a) => [a.id, a.name]));
  // Quote every cell; a leading = + - @ is neutralised so spreadsheets don't run it as a formula.
  const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
  const lines = [["Date", "Type", "Amount", "Currency", "Category", "Account", "To account", "Note"].map(cell).join(",")];
  for (const t of rows) {
    lines.push(
      [
        t.date,
        t.kind,
        (Number(t.amount) / 100).toFixed(2),
        user.currency,
        t.category,
        t.accountId ? (name.get(t.accountId) ?? "") : "",
        t.toAccountId ? (name.get(t.toAccountId) ?? "") : "",
        t.note,
      ]
        .map((v) => cell(String(v)))
        .join(","),
    );
  }
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="transactions.csv"');
  res.send(lines.join("\r\n"));
});

// ---------------------------------------------------------------- accounts

financeRouter.post("/accounts", async (req, res) => {
  const user = currentUser(req);
  const body = accountCreateSchema.parse(req.body);
  const count = await prisma.financeAccount.count({ where: { userId: user.id } });
  if (count >= 50) throw badRequest("You can have up to 50 accounts");
  const a = await prisma.financeAccount.create({
    data: { userId: user.id, name: body.name, type: body.type, openingBalance: BigInt(body.openingBalance), sortOrder: count },
  });
  const account = (await accountsWithBalances(user.id)).find((x) => x.id === a.id);
  res.status(201).json({ account });
});

financeRouter.patch("/accounts/:id", async (req, res) => {
  const user = currentUser(req);
  const body = accountUpdateSchema.parse(req.body);
  const { count } = await prisma.financeAccount.updateMany({
    where: { id: req.params.id, userId: user.id },
    data: {
      ...body,
      ...(body.openingBalance !== undefined ? { openingBalance: BigInt(body.openingBalance) } : {}),
    },
  });
  if (!count) throw notFound("Account not found");
  const account = (await accountsWithBalances(user.id)).find((x) => x.id === req.params.id);
  res.json({ account });
});

/** Deleting an account keeps its transactions (they just lose the account). */
financeRouter.delete("/accounts/:id", async (req, res) => {
  const user = currentUser(req);
  const { count } = await prisma.financeAccount.deleteMany({ where: { id: req.params.id, userId: user.id } });
  if (!count) throw notFound("Account not found");
  res.json({ ok: true });
});

// ---------------------------------------------------------------- transactions

financeRouter.post("/transactions", async (req, res) => {
  const user = currentUser(req);
  const body = txCreateSchema.parse(req.body);
  const toAccountId = body.kind === "transfer" ? body.toAccountId : null;
  await checkAccounts(user.id, body.kind, body.accountId, toAccountId);
  const t = await prisma.transaction.create({
    data: {
      userId: user.id,
      kind: body.kind,
      amount: BigInt(body.amount),
      category: body.kind === "transfer" ? "" : body.category || "Other",
      note: body.note,
      date: body.date,
      accountId: body.accountId,
      toAccountId,
    },
  });
  res.status(201).json({ transaction: toTransactionDTO(t) });
});

financeRouter.patch("/transactions/:id", async (req, res) => {
  const user = currentUser(req);
  const body = txUpdateSchema.parse(req.body);
  const existing = await prisma.transaction.findFirst({ where: { id: req.params.id, userId: user.id } });
  if (!existing) throw notFound("Transaction not found");
  const kind = body.kind ?? existing.kind;
  const accountId = body.accountId !== undefined ? body.accountId : existing.accountId;
  const toAccountId = kind === "transfer" ? (body.toAccountId !== undefined ? body.toAccountId : existing.toAccountId) : null;
  await checkAccounts(user.id, kind, accountId, toAccountId);
  const t = await prisma.transaction.update({
    where: { id: existing.id },
    data: {
      kind,
      accountId,
      toAccountId,
      ...(body.amount !== undefined ? { amount: BigInt(body.amount) } : {}),
      ...(body.note !== undefined ? { note: body.note } : {}),
      ...(body.date !== undefined ? { date: body.date } : {}),
      category: kind === "transfer" ? "" : (body.category ?? existing.category) || "Other",
    },
  });
  res.json({ transaction: toTransactionDTO(t) });
});

financeRouter.delete("/transactions/:id", async (req, res) => {
  const user = currentUser(req);
  const { count } = await prisma.transaction.deleteMany({ where: { id: req.params.id, userId: user.id } });
  if (!count) throw notFound("Transaction not found");
  res.json({ ok: true });
});

// ---------------------------------------------------------------- budgets

/** PUT /api/finance/budgets — create or change the monthly limit for a category. */
financeRouter.put("/budgets", async (req, res) => {
  const user = currentUser(req);
  const body = budgetSchema.parse(req.body);
  const limit = BigInt(body.monthlyLimit);
  const b = await prisma.budget.upsert({
    where: { userId_category: { userId: user.id, category: body.category } },
    create: { userId: user.id, category: body.category, monthlyLimit: limit },
    update: { monthlyLimit: limit },
  });
  res.json({ budget: toBudgetDTO(b) });
});

financeRouter.delete("/budgets/:id", async (req, res) => {
  const user = currentUser(req);
  const { count } = await prisma.budget.deleteMany({ where: { id: req.params.id, userId: user.id } });
  if (!count) throw notFound("Budget not found");
  res.json({ ok: true });
});
