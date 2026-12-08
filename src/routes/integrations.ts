import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { currentUser, getUser, requireAuth } from "../lib/auth.js";
import { prisma } from "../lib/db.js";
import {
  authUrl,
  completeConnection,
  disconnect,
  exchangeCode,
  googleAvailable,
  importEvents,
  signState,
  syncAllTasks,
  toGoogleStatus,
  verifyState,
} from "../lib/google.js";
import { ApiError, badRequest, requestTimeZone, requestToday } from "../lib/http.js";

/**
 * Google Calendar connection.
 *   GET    /api/integrations/google            → status
 *   POST   /api/integrations/google/url        → { url } to open in a browser ({ client: "web" | "app" })
 *   GET    /api/integrations/google/callback   ← Google redirects here; then on to the website / app page
 *                                               with a short-lived ticket
 *   POST   /api/integrations/google/complete   { ticket } → stores the connection (signed-in user only)
 *   PATCH  /api/integrations/google            { syncEnabled?, calendarId? }
 *   DELETE /api/integrations/google            → disconnect
 *   POST   /api/integrations/google/sync       → push upcoming tasks
 *   POST   /api/integrations/google/import     → pull the next 7 days of events as tasks
 */
export const integrationsRouter = Router();

integrationsRouter.get("/google", requireAuth, async (req, res) => {
  const user = currentUser(req);
  res.json({ google: toGoogleStatus(await prisma.googleAccount.findUnique({ where: { userId: user.id } })) });
});

integrationsRouter.post("/google/url", requireAuth, async (req, res) => {
  const user = currentUser(req);
  if (!googleAvailable()) throw new ApiError(503, "Google Calendar sync is not configured on this server");
  const { client } = z.object({ client: z.enum(["web", "app"]).optional().default("web") }).parse(req.body ?? {});
  res.json({ url: authUrl(await signState(user.id, client)) });
});

/** Google lands here. No session is needed: the signed `state` says who started the flow. */
integrationsRouter.get("/google/callback", async (req, res) => {
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? await verifyState(req.query.state) : null;
  const error = typeof req.query.error === "string" ? req.query.error : "";
  const landing = (client: "web" | "app", result: string, ticket?: string) => {
    const qs = new URLSearchParams({ [client === "app" ? "result" : "google"]: result });
    if (ticket) qs.set("ticket", ticket);
    return client === "app"
      ? `${config.publicUrl}/api/integrations/google/done?${qs}`
      : `${config.websiteUrl}/settings?${qs}`;
  };

  if (!state) {
    res.redirect(landing("web", "expired"));
    return;
  }
  if (error || !code) {
    res.redirect(landing(state.client, "denied"));
    return;
  }
  // The signed-in browser user (website flow) must be the one who started the flow.
  const sessionUser = await getUser(req);
  if (sessionUser && sessionUser.id !== state.userId) {
    res.redirect(landing(state.client, "mismatch"));
    return;
  }
  try {
    // Nothing is stored here: the signed-in client redeems the ticket (POST /google/complete).
    const ticket = await exchangeCode(state.userId, state.client, code);
    res.redirect(landing(state.client, "pending", ticket));
  } catch (err) {
    console.error("[google] callback failed:", err instanceof Error ? err.message : err);
    res.redirect(landing(state.client, "failed"));
  }
});

/** Tiny page for the mobile flow: the browser shows this, the app picks the result up when it comes back. */
integrationsRouter.get("/google/done", (req, res) => {
  const result = typeof req.query.result === "string" ? req.query.result : "failed";
  const ticket = typeof req.query.ticket === "string" ? req.query.ticket : "";
  const ok = result === "pending" && !!ticket;
  const title = ok ? "Almost done" : "Could not connect Google Calendar";
  const text = ok
    ? "Tap the button to finish connecting Google Calendar in the Focus System app."
    : result === "denied"
      ? "Access was not granted. Go back to the app and try again."
      : "Something went wrong. Go back to the app and try again.";
  const link = new URLSearchParams({ result });
  if (ok) link.set("ticket", ticket);
  res
    .type("html")
    .send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0B1220;color:#F1F5F9;font-family:Inter,system-ui,sans-serif;text-align:center;padding:24px}
.card{max-width:360px;background:#151E2E;border:1px solid #2A3548;border-radius:18px;padding:28px}h1{font-size:20px;margin:0 0 10px}p{color:#94A3B8;margin:0 0 18px;line-height:1.5}
.dot{width:56px;height:56px;border-radius:50%;margin:0 auto 16px;display:grid;place-items:center;font-size:26px;background:${ok ? "#064E3B" : "#3b1d1d"}}
a{display:inline-block;background:#3B5BA9;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:700}</style></head>
<body><div class="card"><div class="dot">${ok ? "✓" : "!"}</div><h1>${title}</h1><p>${text}</p><a href="focussystem://google?${link.toString().replace(/&/g, "&amp;")}">Open Focus System</a></div></body></html>`);
});

integrationsRouter.post("/google/complete", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const { ticket } = z.object({ ticket: z.string().min(1).max(4000) }).parse(req.body ?? {});
  res.json({ google: toGoogleStatus(await completeConnection(user.id, ticket)) });
});

integrationsRouter.patch("/google", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const body = z
    .object({ syncEnabled: z.boolean().optional(), calendarId: z.string().trim().min(1).max(200).optional() })
    .parse(req.body ?? {});
  const acc = await prisma.googleAccount.findUnique({ where: { userId: user.id } });
  if (!acc) throw badRequest("Google Calendar is not connected");
  const updated = await prisma.googleAccount.update({ where: { userId: user.id }, data: body });
  res.json({ google: toGoogleStatus(updated) });
});

integrationsRouter.delete("/google", requireAuth, async (req, res) => {
  await disconnect(currentUser(req).id);
  res.json({ google: toGoogleStatus(null) });
});

integrationsRouter.post("/google/sync", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const tz = requestTimeZone(req, user.timezone);
  const result = await syncAllTasks(user, tz, requestToday(req, user.timezone));
  res.json({ ...result, google: toGoogleStatus(await prisma.googleAccount.findUnique({ where: { userId: user.id } })) });
});

integrationsRouter.post("/google/import", requireAuth, async (req, res) => {
  const user = currentUser(req);
  const tz = requestTimeZone(req, user.timezone);
  const { days } = z.object({ days: z.number().int().min(1).max(31).optional().default(7) }).parse(req.body ?? {});
  const result = await importEvents(user, tz, requestToday(req, user.timezone), days);
  res.json({ ...result, google: toGoogleStatus(await prisma.googleAccount.findUnique({ where: { userId: user.id } })) });
});
