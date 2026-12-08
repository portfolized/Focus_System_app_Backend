// End-to-end API check. Run against a dev server:
//   npm run test:api            (defaults to http://localhost:4000)
import { PrismaClient } from "@prisma/client";
import { startMockGoogle } from "./mock-google.mjs";

const BASE = process.argv[2] ?? "http://localhost:4000";
// With GOOGLE_MOCK_PORT set (and the API started with GOOGLE_MOCK_BASE pointing at it) the Google
// Calendar flow is exercised end to end against scripts/mock-google.mjs.
const MOCK_PORT = Number(process.env.GOOGLE_MOCK_PORT ?? 0);
const mock = MOCK_PORT ? await startMockGoogle(MOCK_PORT) : null;
const prisma = new PrismaClient();
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
let failures = 0;

function check(name, cond, extra = "") {
  console.log(`${cond ? "  ok " : "FAIL "} ${name}${!cond && extra ? " — " + extra : ""}`);
  if (!cond) failures++;
}

async function call(method, path, body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Timezone": TZ,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, headers: res.headers };
}

const localDate = (offsetDays = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

const email = `smoke_${Date.now()}@example.com`;
const password = "correct-horse-1";

console.log(`Testing ${BASE}`);

// ---- auth ----
check("health", (await call("GET", "/api/health")).data.app === "focus-system");
check("unauthenticated bootstrap -> 401", (await call("GET", "/api/bootstrap")).status === 401);
check("short password rejected", (await call("POST", "/api/auth/register", { name: "A", email, password: "123" })).status === 400);
const reg = await call("POST", "/api/auth/register", { name: "Smoke Tester", email, password, timezone: TZ });
check("register 201 + token + cookie", reg.status === 201 && !!reg.data.token && (reg.headers.get("set-cookie") ?? "").includes("fs_session="), JSON.stringify(reg.data));
check("duplicate email -> 409", (await call("POST", "/api/auth/register", { name: "B", email, password })).status === 409);
check("wrong password -> 401", (await call("POST", "/api/auth/login", { email, password: "nope-nope" })).status === 401);
const login = await call("POST", "/api/auth/login", { email: email.toUpperCase(), password });
check("login (case-insensitive email)", login.status === 200 && !!login.data.token);
const T = login.data.token;

const boot = await call("GET", "/api/bootstrap", undefined, T);
check("bootstrap via Bearer token", boot.status === 200 && boot.data.user.email === email);
check("default goals created", boot.data.goals?.length === 2);
check("bootstrap today matches local date", boot.data.today === localDate(), `${boot.data.today} vs ${localDate()}`);
const goalId = boot.data.goals[0].id;

// ---- tasks ----
check("past date rejected", (await call("POST", "/api/tasks", { title: "x", dueDate: localDate(-1) }, T)).status === 400);
const a = await call("POST", "/api/tasks", { title: "Task A", goalId, isPriority: true, subtasks: [{ title: "sub 1" }] }, T);
check("create task", a.status === 201 && a.data.task.isPriority && a.data.task.subtasks.length === 1, JSON.stringify(a.data));
const b = await call("POST", "/api/tasks", { title: "Task B", dueDate: localDate(1), startTime: "09:00", eisenhower: "schedule" }, T);
check("create future task", b.status === 201 && b.data.task.dueDate === localDate(1));
const c = await call("POST", "/api/tasks", { title: "Task C", isPriority: true }, T);
const afterC = await call("GET", `/api/tasks/${a.data.task.id}`, undefined, T);
check("only one priority task", c.data.task.isPriority && afterC.data.task.isPriority === false);

const done = await call("PATCH", `/api/tasks/${c.data.task.id}`, { completed: true }, T);
check("complete priority task -> +50 XP", done.data.events?.[0]?.amount === 50 && done.data.task.isPriority === false, JSON.stringify(done.data.events));
const undo = await call("PATCH", `/api/tasks/${c.data.task.id}`, { completed: false }, T);
check("un-complete refunds XP", undo.data.events?.[0]?.amount === -50 && undo.data.events[0].total === 0, JSON.stringify(undo.data.events));
const doneB = await call("PATCH", `/api/tasks/${b.data.task.id}`, { completed: true }, T);
check("complete normal task -> +20 XP", doneB.data.events?.[0]?.amount === 20);

const subId = a.data.task.subtasks[0].id;
const subDone = await call("PATCH", `/api/tasks/${a.data.task.id}/subtasks/${subId}`, { completed: true }, T);
check("subtask complete -> +5 XP", subDone.data.events?.[0]?.amount === 5 && subDone.data.task.subtasks[0].completed);
const addSub = await call("POST", `/api/tasks/${a.data.task.id}/subtasks`, { title: "sub 2" }, T);
check("add subtask", addSub.status === 201 && addSub.data.task.subtasks.length === 2);
const delSub = await call("DELETE", `/api/tasks/${a.data.task.id}/subtasks/${subId}`, undefined, T);
check("delete subtask", delSub.data.task.subtasks.length === 1);

const q = await call("POST", "/api/tasks", { title: "Queued idea", goalId, dueDate: null }, T);
check("create queued task (no date)", q.status === 201 && q.data.task.dueDate === null, JSON.stringify(q.data));
const qs = await call("PATCH", `/api/tasks/${q.data.task.id}`, { dueDate: localDate(2) }, T);
check("schedule queued task", qs.data.task.dueDate === localDate(2));
const qb = await call("PATCH", `/api/tasks/${q.data.task.id}`, { dueDate: null }, T);
check("move task back to queue", qb.status === 200 && qb.data.task.dueDate === null);
check("queued task not in date range", !(await call("GET", `/api/tasks?from=${localDate()}&to=${localDate(5)}`, undefined, T)).data.tasks.some((t) => t.id === q.data.task.id));
const qd = await call("PATCH", `/api/tasks/${q.data.task.id}`, { completed: true }, T);
check("complete queued task", qd.data.task.completed && !!qd.data.task.completedAt && qd.data.events?.[0]?.amount === 20);
await call("PATCH", `/api/tasks/${q.data.task.id}`, { completed: false }, T);

const edit = await call("PATCH", `/api/tasks/${a.data.task.id}`, { title: "Task A (edited)", description: "notes", eisenhower: "do-first" }, T);
check("edit task", edit.data.task.title === "Task A (edited)" && edit.data.task.eisenhower === "do-first");
const range = await call("GET", `/api/tasks?from=${localDate(1)}&to=${localDate(1)}`, undefined, T);
check("tasks date range filter", range.data.tasks.length === 1 && range.data.tasks[0].title === "Task B");
await call("DELETE", `/api/tasks/${q.data.task.id}`, undefined, T);

// ---- ownership isolation ----
const other = await call("POST", "/api/auth/register", { name: "Other", email: "o_" + email, password });
const steal = await call("PATCH", `/api/tasks/${a.data.task.id}`, { title: "hacked" }, other.data.token);
check("other user cannot edit my task", steal.status === 404);
check("other user cannot attach my task to timer", (await call("POST", "/api/focus", { action: "attach", taskId: a.data.task.id }, other.data.token)).status === 404);

// ---- goals ----
const g = await call("POST", "/api/goals", { title: "Health", color: "#DB2777" }, T);
check("create goal", g.status === 201 && g.data.goal.color === "#DB2777");
const g2 = await call("PATCH", `/api/goals/${g.data.goal.id}`, { title: "Fitness" }, T);
check("rename goal", g2.data.goal.title === "Fitness");
await call("PATCH", `/api/tasks/${b.data.task.id}`, { goalId: g.data.goal.id }, T);
check("delete goal", (await call("DELETE", `/api/goals/${g.data.goal.id}`, undefined, T)).status === 200);
const bAfter = await call("GET", `/api/tasks/${b.data.task.id}`, undefined, T);
check("deleting goal uncategorizes its tasks", bAfter.data.task.goalId === null);

// ---- focus timer ----
check("start without a task is refused", (await call("POST", "/api/focus", { action: "start" }, T)).status === 400);
check("break locked while focusing", (await call("POST", "/api/focus", { action: "break", mode: "shortBreak", activity: "x" }, T)).status === 400);
check("cannot jump to a break", (await call("POST", "/api/focus", { action: "mode", mode: "longBreak" }, T)).status === 400);
check("cannot skip focus", (await call("POST", "/api/focus", { action: "skip" }, T)).status === 400);
let f = await call("POST", "/api/focus", { action: "start", taskId: a.data.task.id }, T);
check("start with a task attaches it", f.data.focus.running && f.data.focus.attachedTaskId === a.data.task.id && f.data.focus.endsAt > Date.now() + 24 * 60 * 1000);
f = await call("POST", "/api/focus", { action: "pause" }, T);
check("pause timer keeps remaining", !f.data.focus.running && f.data.focus.secondsLeft > 1490);
f = await call("POST", "/api/focus", { action: "start" }, T);
check("resume uses the attached task", f.data.focus.running);
// Simulate the work phase having ended 3 seconds ago (as if the device was closed).
const userId = boot.data.user.id;
await prisma.focusState.update({ where: { userId }, data: { endsAt: new Date(Date.now() - 3000) } });
const [r1, r2] = await Promise.all([call("GET", "/api/focus", undefined, T), call("GET", "/api/focus", undefined, T)]);
const xpEvents = [...(r1.data.events ?? []), ...(r2.data.events ?? [])];
check("finished session unlocks a short break that waits", r1.data.focus.mode === "shortBreak" && !r1.data.focus.running && r1.data.focus.secondsLeft === 300 && r1.data.focus.sessionCount === 1, JSON.stringify(r1.data.focus));
check("concurrent reconcile awards XP exactly once", xpEvents.length === 1 && xpEvents[0].amount === 25, JSON.stringify(xpEvents));
const boot2 = await call("GET", "/api/bootstrap", undefined, T);
const log = boot2.data.pomoLogs.find((l) => l.taskId === a.data.task.id);
check("session logged against task", log?.sessions === 1 && log.minutes === 25);
check("task pomodoroCount incremented", boot2.data.tasks.find((t) => t.id === a.data.task.id).pomodoroCount === 1);
check("streak recorded today", boot2.data.streakDays.includes(localDate()));
f = await call("POST", "/api/focus", { action: "mode", mode: "longBreak" }, T);
check("swap to long break once unlocked", f.data.focus.mode === "longBreak" && !f.data.focus.running && f.data.focus.secondsLeft === 900);
f = await call("POST", "/api/focus", { action: "break", mode: "shortBreak", activity: "💃 One-song dance party" }, T);
check("start break with a reward", f.data.focus.mode === "shortBreak" && f.data.focus.running && f.data.focus.breakActivity === "💃 One-song dance party" && f.data.focus.totalSeconds === 300);
f = await call("POST", "/api/focus", { action: "break", mode: "shortBreak", activity: "🐶 Pet time" }, T);
check("change reward keeps the running break", f.data.focus.running && f.data.focus.breakActivity === "🐶 Pet time");
await prisma.focusState.update({ where: { userId }, data: { endsAt: new Date(Date.now() - 1000) } });
f = await call("GET", "/api/focus", undefined, T);
check("finished break waits at focus", f.data.focus.mode === "work" && !f.data.focus.running && f.data.focus.breakActivity === null && (f.data.events ?? []).length === 0);
f = await call("POST", "/api/focus", { action: "start" }, T);
f = await call("POST", "/api/focus", { action: "reset" }, T);
await prisma.focusState.update({ where: { userId }, data: { mode: "shortBreak", secondsLeft: 300, totalSeconds: 300 } });
f = await call("POST", "/api/focus", { action: "skip" }, T);
check("skip break -> paused focus", f.data.focus.mode === "work" && !f.data.focus.running);
check("invalid mode rejected", (await call("POST", "/api/focus", { action: "mode", mode: "nap" }, T)).status === 400);
f = await call("POST", "/api/focus", { action: "reset" }, T);
check("reset timer", f.data.focus.mode === "work" && !f.data.focus.running && f.data.focus.sessionCount === 0);

// ---- settings ----
const s = await call("PATCH", "/api/settings", { pomoWork: 50, alarmEnabled: false, reminderMinutes: 15 }, T);
check("update settings", s.data.user.settings.pomoWork === 50 && s.data.user.settings.alarmEnabled === false);
check("paused timer adopts new work length", s.data.focus.secondsLeft === 3000 && s.data.focus.totalSeconds === 3000);
check("new users get a 1-minute task alarm", boot.data.user.settings.reminderMinutes === 1 && Array.isArray(boot.data.user.settings.customBreaks));
const cb = await call("PATCH", "/api/settings", { customBreaks: [{ id: "a1", title: "Mango lassi", emoji: "🥭", length: "short" }] }, T);
check("save custom breaks", cb.data.user.settings.customBreaks?.[0]?.title === "Mango lassi", JSON.stringify(cb.data));
check("invalid custom break rejected", (await call("PATCH", "/api/settings", { customBreaks: [{ id: "a", title: "", length: "short" }] }, T)).status === 400);
check("invalid youtube link rejected", (await call("PATCH", "/api/settings", { youtubeUrl: "https://example.com" }, T)).status === 400);
check("valid youtube link saved", (await call("PATCH", "/api/settings", { youtubeUrl: "https://youtu.be/jfKfPfyJRdk" }, T)).status === 200);

// ---- Focus Guard settings ----
const guardDefault = (await call("GET", "/api/bootstrap", undefined, T)).data.user.settings.guard;
check("guard defaults in bootstrap", guardDefault && guardDefault.enabled === false && guardDefault.blockDuringFocus === true && guardDefault.reels?.instagram?.blockReels === false, JSON.stringify(guardDefault));
const guard = {
  ...guardDefault,
  enabled: true,
  blockedApps: [{ packageName: "com.instagram.android", label: "Instagram" }],
  reels: { ...guardDefault.reels, instagram: { blockReels: true, friendsOnly: true }, youtube: { blockReels: true, friendsOnly: false } },
  dailyReelBudget: 30,
  strictMode: true,
};
const gs = await call("PATCH", "/api/settings", { guard }, T);
check("save guard config", gs.status === 200 && gs.data.user.settings.guard.dailyReelBudget === 30 && gs.data.user.settings.guard.blockedApps.length === 1, JSON.stringify(gs.data));
check("invalid guard rejected", (await call("PATCH", "/api/settings", { guard: { ...guard, dailyReelBudget: -1 } }, T)).status === 400);
// strict mode while focusing: loosening is refused, tightening is fine
await call("POST", "/api/focus", { action: "start", taskId: a.data.task.id }, T);
check("strict mode blocks loosening during focus", (await call("PATCH", "/api/settings", { guard: { ...guard, enabled: false } }, T)).status === 400);
check("strict mode blocks removing an app", (await call("PATCH", "/api/settings", { guard: { ...guard, blockedApps: [] } }, T)).status === 400);
check("strict mode allows tightening", (await call("PATCH", "/api/settings", { guard: { ...guard, dailyReelBudget: 20 } }, T)).status === 200);
await new Promise((r) => setTimeout(r, 1500));
await call("POST", "/api/focus", { action: "pause" }, T);
check("strict mode still holds while paused mid-session", (await call("PATCH", "/api/settings", { guard: { ...guard, enabled: false } }, T)).status === 400);
await call("POST", "/api/focus", { action: "reset" }, T);
check("loosening allowed when not focusing", (await call("PATCH", "/api/settings", { guard: { ...guard, strictMode: false, enabled: false } }, T)).status === 200);

// ---- wellbeing reports (screen time + Reel Score) ----
const st = await call("POST", "/api/wellbeing/screen-time", {
  days: [
    { date: localDate(), apps: [{ packageName: "com.instagram.android", label: "Instagram", category: "social", minutes: 42, opens: 9 }, { packageName: "com.android.chrome", label: "Chrome", category: "browser", minutes: 15, opens: 3 }] },
    { date: localDate(-1), apps: [{ packageName: "com.instagram.android", label: "Instagram", category: "social", minutes: 70, opens: 12 }] },
  ],
}, T);
check("post screen time", st.status === 200 && st.data.rows === 3, JSON.stringify(st.data));
const st2 = await call("POST", "/api/wellbeing/screen-time", { days: [{ date: localDate(), apps: [{ packageName: "com.instagram.android", label: "Instagram", category: "social", minutes: 50, opens: 10 }] }] }, T);
check("screen time day replaced", st2.status === 200);
const rl = await call("POST", "/api/wellbeing/reels", { days: [{ date: localDate(), platforms: [{ platform: "instagram", watched: 25, blocked: 3, minutes: 12 }, { platform: "youtube", watched: 5 }] }] }, T);
check("post reel stats", rl.status === 200 && rl.data.rows === 2, JSON.stringify(rl.data));
check("invalid platform rejected", (await call("POST", "/api/wellbeing/reels", { days: [{ date: localDate(), platforms: [{ platform: "vine", watched: 1 }] }] }, T)).status === 400);
const wb = await call("GET", "/api/wellbeing", undefined, T);
const todayScreen = wb.data.wellbeing.screenTime.filter((r) => r.date === localDate());
check("wellbeing: today's apps replaced (chrome gone, instagram 50)", todayScreen.length === 1 && todayScreen[0].minutes === 50, JSON.stringify(todayScreen));
check("wellbeing: yesterday kept", wb.data.wellbeing.screenTime.some((r) => r.date === localDate(-1) && r.minutes === 70));
check("wellbeing: reels stored", wb.data.wellbeing.reels.find((r) => r.platform === "instagram")?.watched === 25 && wb.data.wellbeing.reels.find((r) => r.platform === "youtube")?.blocked === 0);
const manyApps = Array.from({ length: 20 }, (_, i) => ({ packageName: `com.app${i}`, label: `App ${i}`, category: "other", minutes: 20 - i, opens: 1 }));
await call("POST", "/api/wellbeing/screen-time", { days: [{ date: localDate(-2), apps: manyApps }] }, T);
const twoAgo = (await call("GET", "/api/wellbeing", undefined, T)).data.wellbeing.screenTime.filter((r) => r.date === localDate(-2));
const otherRow = twoAgo.find((r) => r.packageName === "other");
check("bootstrap lists the top 15 apps + one 'Other apps' row with the rest", twoAgo.length === 16 && otherRow?.minutes === 5 + 4 + 3 + 2 + 1 && twoAgo.reduce((a, r) => a + r.minutes, 0) === manyApps.reduce((a, r) => a + r.minutes, 0), JSON.stringify(twoAgo.map((r) => [r.packageName, r.minutes])));
const bootW = await call("GET", "/api/bootstrap", undefined, T);
check("bootstrap carries wellbeing + google", Array.isArray(bootW.data.wellbeing?.screenTime) && bootW.data.wellbeing.reels.length === 2 && typeof bootW.data.google?.connected === "boolean");
check("wellbeing lastReportAt is a real timestamp", typeof bootW.data.wellbeing.lastReportAt === "string" && Date.now() - Date.parse(bootW.data.wellbeing.lastReportAt) < 60_000, String(bootW.data.wellbeing.lastReportAt));
check("other user sees no wellbeing", (await call("GET", "/api/wellbeing", undefined, other.data.token)).data.wellbeing.screenTime.length === 0);

// ---- Google Calendar ----
const gstat = await call("GET", "/api/integrations/google", undefined, T);
check("google status", gstat.status === 200 && gstat.data.google.connected === false && typeof gstat.data.google.available === "boolean", JSON.stringify(gstat.data));
check("google sync without connection -> 400", (await call("POST", "/api/integrations/google/sync", {}, T)).status === 400);
check("google callback without state redirects", (await call("GET", "/api/integrations/google/callback?code=x", undefined)).status === 302);
check("google done page renders", (await fetch(BASE + "/api/integrations/google/done?result=connected")).status === 200);
check("task has googleEventId field", (await call("GET", `/api/tasks/${a.data.task.id}`, undefined, T)).data.task.googleEventId === null);

if (!gstat.data.google.available) {
  check("google url unavailable -> 503", (await call("POST", "/api/integrations/google/url", { client: "app" }, T)).status === 503);
  console.log("  (Google Calendar not configured on this server: set GOOGLE_MOCK_PORT + GOOGLE_MOCK_BASE to test the flow)");
} else if (!mock) {
  console.log("  (Google Calendar configured but GOOGLE_MOCK_PORT not set: skipping the OAuth flow)");
} else {
  // -- connect (website flow): the signed state carries the user, the callback stores the tokens
  const urlRes = await call("POST", "/api/integrations/google/url", { client: "web" }, T);
  const authUrl = urlRes.status === 200 ? new URL(urlRes.data.url) : null;
  check("google auth url", !!authUrl && authUrl.searchParams.get("access_type") === "offline" && !!authUrl.searchParams.get("state"), JSON.stringify(urlRes.data));
  const stateParam = authUrl?.searchParams.get("state") ?? "";
  const redirectUri = authUrl?.searchParams.get("redirect_uri") ?? "";
  check("redirect uri points at this api", redirectUri.endsWith("/api/integrations/google/callback"), redirectUri);
  const denied = await call("GET", `/api/integrations/google/callback?error=access_denied&state=${encodeURIComponent(stateParam)}`);
  check("denied consent -> settings?google=denied", denied.status === 302 && (denied.headers.get("location") ?? "").includes("google=denied"), denied.headers.get("location") ?? "");
  const badCode = await call("GET", `/api/integrations/google/callback?code=wrong&state=${encodeURIComponent(stateParam)}`);
  check("bad code -> settings?google=failed", badCode.status === 302 && (badCode.headers.get("location") ?? "").includes("google=failed"));
  const cb = await call("GET", `/api/integrations/google/callback?code=good-code&state=${encodeURIComponent(stateParam)}`);
  const cbUrl = new URL(cb.headers.get("location") ?? "http://x/");
  const ticket = cbUrl.searchParams.get("ticket") ?? "";
  check("callback -> settings?google=pending&ticket=…", cb.status === 302 && cbUrl.pathname === "/settings" && cbUrl.searchParams.get("google") === "pending" && ticket.length > 50, cb.headers.get("location") ?? "");
  check("nothing stored by the callback itself", (await call("GET", "/api/integrations/google", undefined, T)).data.google.connected === false);
  check("ticket is not a session token", (await call("GET", "/api/auth/me", undefined, ticket)).status === 401);
  check("state is not a session token", (await call("GET", "/api/auth/me", undefined, stateParam)).status === 401);
  // Only the user who started the flow can redeem the ticket (a link started by someone else is useless).
  check("another user cannot redeem the ticket", (await call("POST", "/api/integrations/google/complete", { ticket }, other.data.token)).status === 403);
  check("garbage ticket rejected", (await call("POST", "/api/integrations/google/complete", { ticket: "nope" }, T)).status === 400);
  const done = await call("POST", "/api/integrations/google/complete", { ticket }, T);
  check("complete stores the connection", done.status === 200 && done.data.google.connected === true, JSON.stringify(done.data));
  const connected = await call("GET", "/api/integrations/google", undefined, T);
  check("google connected with email", connected.data.google.connected === true && connected.data.google.email === "mock.user@gmail.com" && connected.data.google.syncEnabled === true, JSON.stringify(connected.data));
  const stored = await prisma.googleAccount.findUnique({ where: { userId } });
  check("refresh token stored encrypted", !!stored && stored.refreshToken !== "rt-1" && stored.refreshToken.startsWith("v1."));
  const appUrl = await call("POST", "/api/integrations/google/url", { client: "app" }, T);
  const appState = new URL(appUrl.data.url).searchParams.get("state") ?? "";
  const appCb = await call("GET", `/api/integrations/google/callback?code=good-code&state=${encodeURIComponent(appState)}`);
  const appLoc = appCb.headers.get("location") ?? "";
  check("app flow lands on the done page with the ticket", appCb.status === 302 && appLoc.includes("/api/integrations/google/done?result=pending&ticket="), appLoc);
  const donePage = await (await fetch(appLoc)).text();
  check("done page links back into the app with the ticket", donePage.includes('href="focussystem://google?result=pending&amp;ticket='), donePage.slice(0, 200));

  // -- task changes are mirrored as events
  const evBefore = mock.state.events.size;
  const gt = await call("POST", "/api/tasks", { title: "Dentist", dueDate: localDate(2), startTime: "14:00", endTime: "15:00" }, T);
  check("dated task gets a google event id", gt.status === 201 && typeof gt.data.task.googleEventId === "string", JSON.stringify(gt.data.task));
  const ev = mock.state.events.get(gt.data.task.googleEventId);
  check("event is timed in the user's zone", ev?.start?.dateTime === `${localDate(2)}T14:00:00` && ev?.end?.dateTime === `${localDate(2)}T15:00:00` && ev?.start?.timeZone === TZ, JSON.stringify(ev));
  check("event tagged as ours", ev?.extendedProperties?.private?.source === "focus-system" && ev?.extendedProperties?.private?.taskId === gt.data.task.id);
  const noEnd = await call("POST", "/api/tasks", { title: "Call", dueDate: localDate(2), startTime: "23:50" }, T);
  const ev2 = mock.state.events.get(noEnd.data.task.googleEventId);
  check("no end time -> 30 min, clamped to the day", ev2?.end?.dateTime === `${localDate(2)}T23:59:00`, JSON.stringify(ev2));
  const allDay = await call("POST", "/api/tasks", { title: "Pay rent", dueDate: localDate(3) }, T);
  const ev3 = mock.state.events.get(allDay.data.task.googleEventId);
  check("task without time -> all-day event with exclusive end", ev3?.start?.date === localDate(3) && ev3?.end?.date === localDate(4), JSON.stringify(ev3));
  const queued = await call("POST", "/api/tasks", { title: "Someday", dueDate: null }, T);
  check("task without date -> no event", queued.data.task.googleEventId === null && mock.state.events.size === evBefore + 3, JSON.stringify({ size: mock.state.events.size, evBefore, ids: [...mock.state.events.keys()], queued: queued.data.task.googleEventId }));

  const moved = await call("PATCH", `/api/tasks/${gt.data.task.id}`, { startTime: "16:00", endTime: "16:30", title: "Dentist (moved)" }, T);
  const evMoved = mock.state.events.get(gt.data.task.googleEventId);
  check("edit patches the same event", moved.data.task.googleEventId === gt.data.task.googleEventId && evMoved?.start?.dateTime === `${localDate(2)}T16:00:00` && evMoved?.summary === "Dentist (moved)", JSON.stringify(evMoved));
  await call("PATCH", `/api/tasks/${gt.data.task.id}`, { completed: true }, T);
  check("completion marks the event", mock.state.events.get(gt.data.task.googleEventId)?.summary === "✓ Dentist (moved)");
  mock.state.events.delete(gt.data.task.googleEventId); // user deleted it in Google Calendar
  const recreated = await call("PATCH", `/api/tasks/${gt.data.task.id}`, { completed: false }, T);
  check("event deleted on google's side is recreated", typeof recreated.data.task.googleEventId === "string" && recreated.data.task.googleEventId !== gt.data.task.googleEventId && mock.state.events.has(recreated.data.task.googleEventId), JSON.stringify(recreated.data.task));
  const unscheduled = await call("PATCH", `/api/tasks/${allDay.data.task.id}`, { dueDate: null }, T);
  check("unscheduling removes the event", unscheduled.data.task.googleEventId === null && !mock.state.events.has(allDay.data.task.googleEventId), JSON.stringify(unscheduled.data.task));
  await call("DELETE", `/api/tasks/${noEnd.data.task.id}`, undefined, T);
  check("deleting the task deletes the event", !mock.state.events.has(noEnd.data.task.googleEventId));

  // -- sync off: no new events; sync now: pushes upcoming tasks
  const off = await call("PATCH", "/api/integrations/google", { syncEnabled: false }, T);
  check("sync can be paused", off.data.google.syncEnabled === false);
  const paused = await call("POST", "/api/tasks", { title: "While paused", dueDate: localDate(5) }, T);
  check("no event while paused", paused.data.task.googleEventId === null);
  await call("PATCH", "/api/integrations/google", { syncEnabled: true }, T);
  const sync = await call("POST", "/api/integrations/google/sync", {}, T);
  check("sync now pushes upcoming tasks", sync.status === 200 && sync.data.synced >= 2 && sync.data.failed === 0 && !!sync.data.google.lastSyncAt, JSON.stringify(sync.data));
  check("paused task now has an event", typeof (await call("GET", `/api/tasks/${paused.data.task.id}`, undefined, T)).data.task.googleEventId === "string");
  check("access token refreshed on demand", mock.state.tokenRequests >= 2);

  // -- import: foreign events become tasks once, our own are skipped
  mock.state.foreign = [
    { id: "ext1", status: "confirmed", summary: "Team standup", description: "daily", start: { dateTime: `${localDate(1)}T09:30:00`, timeZone: TZ }, end: { dateTime: `${localDate(1)}T09:45:00`, timeZone: TZ } },
    { id: "ext2", status: "confirmed", summary: "Holiday", start: { date: localDate(4) }, end: { date: localDate(5) } },
    { id: "ext3", status: "cancelled", summary: "Cancelled thing", start: { date: localDate(2) }, end: { date: localDate(3) } },
    { id: "ext4", status: "confirmed", summary: "Yesterday", start: { date: localDate(-1) }, end: { date: localDate() } },
  ];
  const imp1 = await call("POST", "/api/integrations/google/import", { days: 7 }, T);
  check("import creates tasks for foreign events only", imp1.status === 200 && imp1.data.imported === 2, JSON.stringify(imp1.data));
  const importedTasks = (await call("GET", `/api/tasks?from=${localDate(1)}&to=${localDate(5)}`, undefined, T)).data.tasks;
  const standup = importedTasks.find((t) => t.googleEventId === "ext1");
  check("imported timed event keeps its local time", standup?.dueDate === localDate(1) && standup?.startTime === "09:30" && standup?.endTime === "09:45", JSON.stringify(standup));
  check("imported all-day event has no time", importedTasks.find((t) => t.googleEventId === "ext2")?.startTime === null);
  const imp2 = await call("POST", "/api/integrations/google/import", {}, T);
  check("import again does not duplicate", imp2.data.imported === 0, JSON.stringify(imp2.data));
  const callsBefore = mock.state.calls.length;
  await call("PATCH", `/api/tasks/${standup.id}`, { completed: true, title: "Standup (done)" }, T);
  await call("DELETE", `/api/tasks/${standup.id}`, undefined, T);
  const touchedForeign = mock.state.calls.slice(callsBefore).some(([m, p]) => p.endsWith("/events/ext1") && (m === "PATCH" || m === "DELETE"));
  check("imported event is never edited or deleted by us", !touchedForeign, JSON.stringify(mock.state.calls.slice(callsBefore)));
  const syncAfter = await call("POST", "/api/integrations/google/sync", {}, T);
  check("sync now skips imported tasks", syncAfter.status === 200 && !mock.state.calls.some(([m, p]) => m === "PATCH" && p.endsWith("/events/ext2")));
  // switching a timed event to all-day clears the time fields explicitly (PATCH merges otherwise)
  const sw = await call("PATCH", `/api/tasks/${recreated.data.task.id}`, { startTime: null, endTime: null }, T);
  const swEv = mock.state.events.get(sw.data.task.googleEventId);
  check("timed -> all-day sends explicit nulls", swEv?.start?.date === localDate(2) && swEv?.start?.dateTime === null && swEv?.status === "confirmed", JSON.stringify(swEv));
  check("other user cannot see the connection", (await call("GET", "/api/integrations/google", undefined, other.data.token)).data.google.connected === false);

  // -- disconnect revokes and forgets
  const dis = await call("DELETE", "/api/integrations/google", undefined, T);
  check("disconnect", dis.status === 200 && dis.data.google.connected === false && mock.state.revoked.includes("rt-1"), JSON.stringify(mock.state.revoked));
  check("event ids cleared after disconnect (imported links kept)", (await prisma.task.count({ where: { userId, googleEventId: { not: null }, googleImported: false } })) === 0 && (await prisma.task.count({ where: { userId, googleImported: true } })) >= 1);
  check("task changes no longer touch google", (await call("POST", "/api/tasks", { title: "After", dueDate: localDate(6) }, T)).data.task.googleEventId === null);

  // -- the user revoked access in their Google account: the next refresh fails and the connection is dropped
  const again = new URL((await call("POST", "/api/integrations/google/url", { client: "web" }, T)).data.url).searchParams.get("state") ?? "";
  const cb2 = new URL((await call("GET", `/api/integrations/google/callback?code=good-code&state=${encodeURIComponent(again)}`)).headers.get("location") ?? "http://x/");
  await call("POST", "/api/integrations/google/complete", { ticket: cb2.searchParams.get("ticket") }, T);
  await prisma.googleAccount.update({ where: { userId }, data: { accessTokenExpiresAt: new Date(Date.now() - 1000) } });
  mock.state.refreshFails = true;
  const dead = await call("POST", "/api/integrations/google/sync", {}, T);
  check("revoked refresh token -> 401 and the connection is forgotten", dead.status === 401 && (await call("GET", "/api/integrations/google", undefined, T)).data.google.connected === false, JSON.stringify(dead.data));
  mock.state.refreshFails = false;
}

// ---- legacy import (original localStorage format) ----
const imp = await call("POST", "/api/import", {
  tasks: [
    { id: "old1", title: "Old task", goalId: "g_1", completed: true, dueDate: "2025-01-02", eatTheFrog: false, subtasks: [{ id: "s", title: "old sub", completed: true }] },
    { id: "old2", title: "Old priority", goalId: null, completed: false, dueDate: localDate(), eatTheFrog: true, subtasks: [] },
  ],
  goals: [{ id: "g_1", title: "Personal Growth", color: "#6366F1" }, { id: "g_x", title: "Side project", color: "#D97706" }],
  xp: 340,
  pomoLog: [{ date: "2025-01-02", sessions: 3, taskId: "old1" }],
  streaks: ["2025-01-01", "2025-01-02"],
}, T);
check("import legacy data", imp.status === 200 && imp.data.imported.tasks === 2 && imp.data.imported.goals === 2, JSON.stringify(imp.data));
const boot3 = await call("GET", "/api/bootstrap", undefined, T);
check("import merged goals by name (3 total)", boot3.data.goals.length === 3, boot3.data.goals.map((x) => x.title).join());
check("import added XP", boot3.data.user.xp >= 340);
check("import kept single priority", boot3.data.tasks.filter((t) => t.isPriority).length === 1);

// ---- account ----
const pw = await call("PATCH", "/api/auth/me", { currentPassword: password, newPassword: "new-password-2" }, T);
check("change password returns new token", pw.status === 200 && !!pw.data.token);
check("old token revoked after password change", (await call("GET", "/api/auth/me", undefined, T)).status === 401);
const T2 = pw.data.token;
check("new token works", (await call("GET", "/api/auth/me", undefined, T2)).status === 200);
check("delete account needs right password", (await call("DELETE", "/api/auth/me", { password: "wrong" }, T2)).status === 403);
check("delete account", (await call("DELETE", "/api/auth/me", { password: "new-password-2" }, T2)).status === 200);
check("data removed with account", (await prisma.task.count({ where: { userId } })) === 0);
await call("DELETE", "/api/auth/me", { password }, other.data.token);

await prisma.$disconnect();
mock?.server.close();
console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
