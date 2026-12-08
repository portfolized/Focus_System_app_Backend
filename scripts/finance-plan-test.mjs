// Savings goals, "free to spend" and investments, end to end. Run against a dev server:
//   node scripts/finance-plan-test.mjs [http://localhost:4000]
// It registers its own throwaway user, so point it at a local database, not the live one.
const BASE = process.argv[2] ?? "http://localhost:4000";
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
let failures = 0;

function check(name, cond, extra = "") {
  console.log(`${cond ? "  ok " : "FAIL "} ${name}${!cond && extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}

let token = "";
async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Timezone": TZ, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const j = (x) => JSON.stringify(x);

const email = `plan+${Date.now()}@focussystem.test`;
const reg = await call("POST", "/api/auth/register", { name: "Plan Tester", email, password: "plan-tester-123", timezone: TZ });
token = reg.data.token;
check("registered", reg.status === 201 && !!token, j(reg.data));

// ---- empty state
let fin = (await call("GET", "/api/finance")).data;
check("empty plan", fin.plan && fin.plan.goals.length === 0 && fin.plan.spendable === 0 && fin.plan.hasMoneyAccounts === false, j(fin.plan));
check("empty portfolio", fin.portfolio && fin.portfolio.holdings.length === 0 && fin.portfolio.value === 0, j(fin.portfolio));

// ---- accounts: 100,000 bank + 20,000 cash, card owing 5,000, an investment account that must not count
await call("POST", "/api/finance/accounts", { name: "Bank", type: "bank", openingBalance: 10_000_000 });
await call("POST", "/api/finance/accounts", { name: "Cash", type: "cash", openingBalance: 2_000_000 });
await call("POST", "/api/finance/accounts", { name: "Card", type: "card", openingBalance: -500_000 });
await call("POST", "/api/finance/accounts", { name: "Broker", type: "investment", openingBalance: 3_000_000 });
fin = (await call("GET", "/api/finance")).data;
check("money = bank + cash only", fin.plan.money === 12_000_000, j(fin.plan));
check("card debt kept back", fin.plan.cardDebt === 500_000 && fin.plan.spendable === 11_500_000, j(fin.plan));

// ---- goals
check("goal needs a name", (await call("POST", "/api/finance/savings", { name: " " })).status === 400);
check("bad icon rejected", (await call("POST", "/api/finance/savings", { name: "X", icon: "rocket" })).status === 400);
const g1 = await call("POST", "/api/finance/savings", { name: "Emergency fund", icon: "shield", target: 6_000_000, monthlyPlan: 500_000, initial: 3_000_000 });
check("goal created with starting amount", g1.status === 201 && g1.data.plan.goals[0].saved === 3_000_000, j(g1.data));
const far = `${new Date().getFullYear() + 2}-06-30`;
const g2 = await call("POST", "/api/finance/savings", { name: "Laptop", icon: "laptop", target: 2_000_000, targetDate: far });
const g3 = await call("POST", "/api/finance/savings", { name: "Fun money" });
const [id1, id2, id3] = [g1.data.id, g2.data.id, g3.data.id];
check("three goals", g3.data.plan.goals.length === 3 && !!id1 && !!id2 && !!id3);
let plan = g3.data.plan;
check("set aside lowers free to spend", plan.setAside === 3_000_000 && plan.spendable === 8_500_000, j(plan));
check("per day = spendable / days left", plan.perDay === Math.floor(plan.spendable / plan.daysLeft) && plan.daysLeft >= 1);
const e = plan.goals.find((g) => g.id === id1);
check("progress numbers", e.remaining === 3_000_000 && e.pace === 500_000 && e.savedThisMonth === 0 && e.status === "none", j(e));
check("forecast month from the plan", /^\d{4}-\d{2}$/.test(e.projectedMonth ?? ""), j(e));
const l = plan.goals.find((g) => g.id === id2);
check("dated goal with nothing in it is not judged yet", l.status === "none" && l.neededPerMonth > 0 && l.projectedMonth === null, j(l));
check("open pot has no target", plan.goals.find((g) => g.id === id3).target === null);

// ---- moves
let mv = await call("POST", `/api/finance/savings/${id2}/move`, { amount: 400_000, note: "First bit" });
check("put money in", mv.status === 201 && mv.data.plan.goals.find((g) => g.id === id2).saved === 400_000, j(mv.data));
check("dated goal on track or behind once started", ["on_track", "behind"].includes(mv.data.plan.goals.find((g) => g.id === id2).status));
check("zero move rejected", (await call("POST", `/api/finance/savings/${id2}/move`, { amount: 0 })).status === 400);
check("can't take out more than is there", (await call("POST", `/api/finance/savings/${id2}/move`, { amount: -400_001 })).status === 400);
mv = await call("POST", `/api/finance/savings/${id2}/move`, { amount: -100_000 });
check("take money out", mv.status === 201 && mv.data.plan.goals.find((g) => g.id === id2).saved === 300_000);
check("moves listed newest first", mv.data.plan.recentMoves.length === 3 && mv.data.plan.recentMoves[0].amount === -100_000, j(mv.data.plan.recentMoves));
check("move on someone else's / missing goal -> 404", (await call("POST", "/api/finance/savings/nope/move", { amount: 100 })).status === 404);

// ---- distribute
check("distribute needs moves", (await call("POST", "/api/finance/savings/distribute", { moves: [] })).status === 400);
check("distribute rejects a goal listed twice", (await call("POST", "/api/finance/savings/distribute", { moves: [{ goalId: id1, amount: 1 }, { goalId: id1, amount: 2 }] })).status === 400);
check("distribute rejects unknown goal", (await call("POST", "/api/finance/savings/distribute", { moves: [{ goalId: id1, amount: 1 }, { goalId: "nope", amount: 2 }] })).status === 404);
const before = (await call("GET", "/api/finance")).data.plan;
const dist = await call("POST", "/api/finance/savings/distribute", {
  moves: [
    { goalId: id1, amount: 500_000 },
    { goalId: id2, amount: 1_700_000 },
    { goalId: id3, amount: 250_000 },
  ],
});
plan = dist.data.plan;
check("distribute moves it all at once", dist.status === 201 && plan.setAside === before.setAside + 2_450_000 && plan.spendable === before.spendable - 2_450_000, j(plan));
check("laptop goal reached", plan.goals.find((g) => g.id === id2).status === "done" && plan.goals.find((g) => g.id === id2).remaining === 0);
check("monthly plan total skips finished goals", plan.monthlyPlanTotal === 500_000, String(plan.monthlyPlanTotal));

// ---- undo a move, edit, archive, delete
const lastMove = plan.recentMoves.find((m) => m.goalId === id3);
const undo = await call("DELETE", `/api/finance/savings/moves/${lastMove.id}`);
check("undo a move", undo.status === 200 && undo.data.plan.goals.find((g) => g.id === id3).saved === 0);
const edit = await call("PATCH", `/api/finance/savings/${id1}`, { name: "Rainy day", target: null, monthlyPlan: 0 });
const r = edit.data.plan.goals.find((g) => g.id === id1);
check("edit goal (clear target and plan)", edit.status === 200 && r.name === "Rainy day" && r.target === null && r.monthlyPlan === 0, j(r));
const arch = await call("PATCH", `/api/finance/savings/${id2}`, { archived: true });
check("closing a goal frees its money", arch.data.plan.setAside === 3_500_000 && arch.data.plan.spendable === 8_000_000, j(arch.data.plan));
const del = await call("DELETE", `/api/finance/savings/${id3}`);
check("delete goal", del.status === 200 && del.data.plan.goals.length === 2);
check("delete missing goal -> 404", (await call("DELETE", `/api/finance/savings/${id3}`)).status === 404);

// ---- investments
check("investment needs a type", (await call("POST", "/api/finance/investments", { name: "X", invested: 100 })).status === 400);
const i1 = await call("POST", "/api/finance/investments", { name: "Index fund", type: "funds", invested: 5_000_000, value: 5_600_000 });
const i2 = await call("POST", "/api/finance/investments", { name: "Bitcoin", type: "crypto", symbol: "BTC", quantity: 0.05, invested: 1_000_000 });
let pf = i2.data.portfolio;
check("two holdings", i1.status === 201 && pf.holdings.length === 2);
check("value defaults to what was paid", pf.holdings[1].value === 1_000_000 && pf.holdings[1].gain === 0 && pf.holdings[1].quantity === 0.05);
check("portfolio totals", pf.invested === 6_000_000 && pf.value === 6_600_000 && pf.gain === 600_000 && Math.abs(pf.returnRate - 0.1) < 1e-9, j(pf));
check("split by type, largest first", pf.byType.length === 2 && pf.byType[0].type === "funds" && Math.abs(pf.byType[0].share - 5.6 / 6.6) < 1e-9);
const up = await call("PATCH", `/api/finance/investments/${i2.data.id}`, { value: 800_000 });
const btc = up.data.portfolio.holdings.find((h) => h.id === i2.data.id);
check("update value -> loss", btc.gain === -200_000 && Math.abs(btc.returnRate + 0.2) < 1e-9 && /^\d{4}-\d{2}-\d{2}$/.test(btc.valueDate), j(btc));
fin = (await call("GET", "/api/finance")).data;
// Accounts: 120,000 + 30,000 broker = 150,000 assets, 5,000 owed; holdings 64,000.
check("holdings count in net worth", fin.totals.assets === 15_000_000 + 6_400_000 && fin.totals.netWorth === 15_000_000 + 6_400_000 - 500_000, j(fin.totals));
check("holdings do not change free to spend", fin.plan.money === 12_000_000);
const sold = await call("PATCH", `/api/finance/investments/${i2.data.id}`, { sold: true });
check("sold holding counts for nothing", sold.data.portfolio.value === 5_600_000 && sold.data.portfolio.holdings.length === 2);
const gone = await call("DELETE", `/api/finance/investments/${i1.data.id}`);
check("delete holding", gone.status === 200 && gone.data.portfolio.holdings.length === 1 && gone.data.portfolio.value === 0);
check("patch missing holding -> 404", (await call("PATCH", "/api/finance/investments/nope", { value: 1 })).status === 404);

// ---- another user sees none of it
const other = await call("POST", "/api/auth/register", { name: "Other", email: `other+${Date.now()}@focussystem.test`, password: "plan-tester-123", timezone: TZ });
token = other.data.token;
check("other user: can't move into my goal", (await call("POST", `/api/finance/savings/${id1}/move`, { amount: 100 })).status === 404);
check("other user: can't edit my goal", (await call("PATCH", `/api/finance/savings/${id1}`, { name: "Mine now" })).status === 404);
check("other user: can't edit my holding", (await call("PATCH", `/api/finance/investments/${i2.data.id}`, { value: 1 })).status === 404);
check("other user: empty plan", (await call("GET", "/api/finance")).data.plan.goals.length === 0);

console.log(failures ? `\n${failures} check(s) failed` : "\nAll savings and investment checks passed");
process.exit(failures ? 1 : 0);
