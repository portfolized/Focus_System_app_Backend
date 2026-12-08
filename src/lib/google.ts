// Google Calendar sync: OAuth 2.0 (authorization code + refresh token) and a thin
// Calendar v3 REST client. No SDK — fetch is enough for the handful of calls we make.
//
// Tasks with a date are mirrored to the connected calendar: timed tasks become timed
// events, tasks without a time become all-day events. Deleting / unscheduling a task
// removes its event. The event id is kept on the task (Task.googleEventId).

import type { GoogleAccount, Task, User } from "@prisma/client";
import { createHash } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../config.js";
import type { GoogleStatusDTO } from "../shared/types.js";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { prisma } from "./db.js";
import { ApiError } from "./http.js";

// GOOGLE_MOCK_BASE (tests only) points every Google endpoint at a local mock server.
const MOCK = config.google.mockBase;
const AUTH_URL = MOCK ? `${MOCK}/o/oauth2/v2/auth` : "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = MOCK ? `${MOCK}/token` : "https://oauth2.googleapis.com/token";
const REVOKE_URL = MOCK ? `${MOCK}/revoke` : "https://oauth2.googleapis.com/revoke";
const USERINFO_URL = MOCK ? `${MOCK}/v1/userinfo` : "https://openidconnect.googleapis.com/v1/userinfo";
const CALENDAR_API = MOCK ? `${MOCK}/calendar/v3` : "https://www.googleapis.com/calendar/v3";
const SCOPES = ["https://www.googleapis.com/auth/calendar.events", "openid", "email"];

/** The event is tagged so an import never turns our own events back into tasks. */
const SOURCE_TAG = "focus-system";

export const googleAvailable = () => !!(config.google.clientId && config.google.clientSecret);

export function redirectUri() {
  return config.google.redirectUri || `${config.publicUrl}/api/integrations/google/callback`;
}

/** A key of its own (derived from AUTH_SECRET) so OAuth state / tickets can never pass as session tokens. */
function secret() {
  return createHash("sha256").update(`focus-system:oauth:${process.env.AUTH_SECRET ?? ""}`).digest();
}

/** Where the browser goes after the callback: the website's settings or the app's return page. */
export type OAuthClient = "web" | "app";

export async function signState(userId: string, client: OAuthClient) {
  return new SignJWT({ client })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setAudience("google-oauth")
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(secret());
}

export async function verifyState(state: string): Promise<{ userId: string; client: OAuthClient } | null> {
  try {
    const { payload } = await jwtVerify(state, secret(), { algorithms: ["HS256"], audience: "google-oauth" });
    if (typeof payload.sub !== "string") return null;
    return { userId: payload.sub, client: payload.client === "app" ? "app" : "web" };
  } catch {
    return null;
  }
}

/**
 * The callback does not store anything: it exchanges the code and hands the result back to the browser
 * as a short-lived signed ticket. Only the signed-in user who started the flow can redeem it
 * (POST /google/complete), so a link started by someone else can never attach a calendar to their account.
 */
export interface Ticket {
  userId: string;
  client: OAuthClient;
  email: string;
  refreshToken: string; // encrypted
  accessToken: string; // encrypted
  expiresIn: number;
}

export async function signTicket(t: Ticket) {
  const { userId, ...rest } = t;
  return new SignJWT({ ...rest })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setAudience("google-ticket")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(secret());
}

export async function verifyTicket(ticket: string): Promise<Ticket | null> {
  try {
    const { payload } = await jwtVerify(ticket, secret(), { algorithms: ["HS256"], audience: "google-ticket" });
    if (
      typeof payload.sub !== "string" ||
      typeof payload.refreshToken !== "string" ||
      typeof payload.accessToken !== "string"
    ) {
      return null;
    }
    return {
      userId: payload.sub,
      client: payload.client === "app" ? "app" : "web",
      email: typeof payload.email === "string" ? payload.email : "",
      refreshToken: payload.refreshToken,
      accessToken: payload.accessToken,
      expiresIn: typeof payload.expiresIn === "number" ? payload.expiresIn : 3600,
    };
  } catch {
    return null;
  }
}

export function authUrl(state: string) {
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_id", config.google.clientId);
  u.searchParams.set("redirect_uri", redirectUri());
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", SCOPES.join(" "));
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent"); // always returns a refresh token
  u.searchParams.set("include_granted_scopes", "true");
  u.searchParams.set("state", state);
  return u.toString();
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

/** The token endpoint said no; `code` is Google's error code (e.g. invalid_grant = revoked / expired). */
class GoogleTokenError extends ApiError {
  constructor(
    public code: string,
    description?: string,
  ) {
    super(502, `Google sign-in failed: ${description ?? code}`);
  }
}

async function tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      ...params,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok) throw new GoogleTokenError(data.error ?? `http_${res.status}`, data.error_description);
  return data;
}

/** Step 1 of connecting (in the callback): exchanges the code; nothing is stored yet. */
export async function exchangeCode(userId: string, client: OAuthClient, code: string): Promise<string> {
  const tokens = await tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri() });
  if (!tokens.refresh_token) throw new ApiError(502, "Google did not return a refresh token. Please try again.");
  let email = "";
  try {
    const info = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    if (info.ok) email = ((await info.json()) as { email?: string }).email ?? "";
  } catch {
    // email is cosmetic
  }
  return signTicket({
    userId,
    client,
    email,
    refreshToken: encryptSecret(tokens.refresh_token),
    accessToken: encryptSecret(tokens.access_token),
    expiresIn: tokens.expires_in,
  });
}

/** Step 2 (signed in): redeems the ticket for the user who started the flow and stores the connection. */
export async function completeConnection(userId: string, ticket: string) {
  const t = await verifyTicket(ticket);
  if (!t) throw new ApiError(400, "The Google sign-in expired. Please try again.");
  if (t.userId !== userId) throw new ApiError(403, "That Google sign-in was started from a different account.");
  const expiresAt = new Date(Date.now() + (t.expiresIn - 60) * 1000);
  return prisma.googleAccount.upsert({
    where: { userId },
    create: {
      userId,
      email: t.email,
      refreshToken: t.refreshToken,
      accessToken: t.accessToken,
      accessTokenExpiresAt: expiresAt,
    },
    update: {
      email: t.email,
      refreshToken: t.refreshToken,
      accessToken: t.accessToken,
      accessTokenExpiresAt: expiresAt,
      syncEnabled: true,
    },
  });
}

/** Forgets the connection: the account row goes, mirrored tasks lose their event id, imported ones keep theirs. */
async function forget(userId: string) {
  await prisma.$transaction([
    prisma.googleAccount.deleteMany({ where: { userId } }),
    prisma.task.updateMany({
      where: { userId, googleEventId: { not: null }, googleImported: false },
      data: { googleEventId: null },
    }),
  ]);
}

/** Revokes the refresh token at Google and forgets the connection. */
export async function disconnect(userId: string) {
  const acc = await prisma.googleAccount.findUnique({ where: { userId } });
  if (!acc) return;
  try {
    await fetch(REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: decryptSecret(acc.refreshToken) }),
    });
  } catch {
    // best effort: the stored token is deleted either way
  }
  await forget(userId);
}

export function toGoogleStatus(acc: GoogleAccount | null): GoogleStatusDTO {
  return {
    available: googleAvailable(),
    connected: !!acc,
    email: acc?.email ?? "",
    calendarId: acc?.calendarId ?? "primary",
    syncEnabled: acc?.syncEnabled ?? false,
    lastSyncAt: acc?.lastSyncAt?.toISOString() ?? null,
  };
}

async function accessToken(acc: GoogleAccount) {
  if (acc.accessToken && acc.accessTokenExpiresAt && acc.accessTokenExpiresAt.getTime() > Date.now()) {
    return decryptSecret(acc.accessToken);
  }
  let tokens: TokenResponse;
  try {
    tokens = await tokenRequest({ refresh_token: decryptSecret(acc.refreshToken), grant_type: "refresh_token" });
  } catch (err) {
    // The user revoked access (or the token expired): drop the connection so Settings offers a reconnect
    // instead of every task change failing quietly forever.
    if (err instanceof GoogleTokenError && /invalid_grant|invalid_token|unauthorized_client/i.test(err.code)) {
      await forget(acc.userId);
      throw new ApiError(401, "Google Calendar access has expired. Please connect it again.");
    }
    throw err;
  }
  // Keep the in-memory row current too: a "Sync now" over many tasks must refresh once, not per task.
  acc.accessToken = encryptSecret(tokens.access_token);
  acc.accessTokenExpiresAt = new Date(Date.now() + (tokens.expires_in - 60) * 1000);
  await prisma.googleAccount.update({
    where: { userId: acc.userId },
    data: { accessToken: acc.accessToken, accessTokenExpiresAt: acc.accessTokenExpiresAt },
  });
  return tokens.access_token;
}

interface GEventTime {
  date?: string | null;
  dateTime?: string | null;
  timeZone?: string | null;
}
export interface GEvent {
  id?: string;
  status?: string;
  summary?: string;
  description?: string;
  start?: GEventTime;
  end?: GEventTime;
  extendedProperties?: { private?: Record<string, string> };
}

async function calendarCall<T>(acc: GoogleAccount, method: string, path: string, body?: unknown): Promise<T | null> {
  const token = await accessToken(acc);
  const res = await fetch(`${CALENDAR_API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 404 || res.status === 410) return null; // event gone on Google's side
  if (res.status === 204) return {} as T;
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!res.ok) {
    throw new ApiError(502, `Google Calendar: ${data.error?.message ?? `request failed (${res.status})`}`);
  }
  return data;
}

function addMinutes(time: string, minutes: number) {
  const [h, m] = time.split(":").map(Number);
  const total = Math.min(23 * 60 + 59, h * 60 + m + minutes);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function nextDay(date: string) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The calendar event a task should look like (null = the task has no date, so no event). */
export function eventForTask(task: Task, timeZone: string): GEvent | null {
  if (!task.dueDate) return null;
  const base: GEvent = {
    // "confirmed" un-trashes an event the user deleted in Google Calendar; PATCH merges nested objects, so the
    // unused time field is sent as null to switch between timed and all-day.
    status: "confirmed",
    summary: task.completed ? `✓ ${task.title}` : task.title,
    description: [task.description, "", "Planned in Focus System"].join("\n").trim(),
    extendedProperties: { private: { source: SOURCE_TAG, taskId: task.id } },
  };
  if (task.startTime) {
    const end = task.endTime && task.endTime > task.startTime ? task.endTime : addMinutes(task.startTime, 30);
    return {
      ...base,
      start: { dateTime: `${task.dueDate}T${task.startTime}:00`, timeZone, date: null },
      end: { dateTime: `${task.dueDate}T${end}:00`, timeZone, date: null },
    };
  }
  return {
    ...base,
    start: { date: task.dueDate, dateTime: null, timeZone: null },
    end: { date: nextDay(task.dueDate), dateTime: null, timeZone: null },
  };
}

/**
 * Mirrors one task to Google Calendar: creates / updates / deletes the event as needed.
 * Returns the (possibly changed) event id. Never throws — the task change itself must not fail
 * because Google is unreachable; the error is logged and picked up by the next "Sync now".
 */
export async function syncTaskToGoogle(user: User, task: Task, timeZone: string): Promise<string | null> {
  if (task.googleImported) return task.googleEventId; // the user's own event: we only link to it
  const acc = await prisma.googleAccount.findUnique({ where: { userId: user.id } });
  if (!acc || !acc.syncEnabled || !googleAvailable()) return task.googleEventId;
  try {
    const eventId = await pushTask(acc, task, timeZone);
    if (eventId !== task.googleEventId) {
      await prisma.task.updateMany({ where: { id: task.id }, data: { googleEventId: eventId } });
    }
    return eventId;
  } catch (err) {
    console.error(`[google] sync of task ${task.id} failed:`, err instanceof Error ? err.message : err);
    // Access was revoked: forget() already cleared the event ids, so don't hand back a dead Calendar link.
    if (err instanceof ApiError && err.status === 401) return null;
    return task.googleEventId;
  }
}

async function pushTask(acc: GoogleAccount, task: Task, timeZone: string): Promise<string | null> {
  const cal = encodeURIComponent(acc.calendarId);
  const body = eventForTask(task, timeZone);
  if (!body) {
    if (task.googleEventId) await calendarCall(acc, "DELETE", `/calendars/${cal}/events/${task.googleEventId}`);
    return null;
  }
  if (task.googleEventId) {
    const updated = await calendarCall<GEvent>(acc, "PATCH", `/calendars/${cal}/events/${task.googleEventId}`, body);
    if (updated?.id) return updated.id;
    // The event was deleted in Google Calendar: recreate it.
  }
  const created = await calendarCall<GEvent>(acc, "POST", `/calendars/${cal}/events`, body);
  return created?.id ?? null;
}

/** Deletes the task's event (used when the task itself is deleted). Imported events are left alone. */
export async function removeTaskFromGoogle(userId: string, task: Pick<Task, "googleEventId" | "googleImported">) {
  const eventId = task.googleEventId;
  if (!eventId || task.googleImported) return;
  const acc = await prisma.googleAccount.findUnique({ where: { userId } });
  if (!acc || !googleAvailable()) return;
  try {
    await calendarCall(acc, "DELETE", `/calendars/${encodeURIComponent(acc.calendarId)}/events/${eventId}`);
  } catch (err) {
    console.error(`[google] delete of event ${eventId} failed:`, err instanceof Error ? err.message : err);
  }
}

/** Pushes every dated task from today onwards (plus any task that already has an event). */
export async function syncAllTasks(user: User, timeZone: string, today: string) {
  const acc = await prisma.googleAccount.findUnique({ where: { userId: user.id } });
  if (!acc) throw new ApiError(400, "Google Calendar is not connected");
  if (!googleAvailable()) throw new ApiError(503, "Google Calendar sync is not configured on this server");
  const tasks = await prisma.task.findMany({
    where: { userId: user.id, googleImported: false, OR: [{ dueDate: { gte: today } }, { googleEventId: { not: null } }] },
  });
  let synced = 0;
  let failed = 0;
  for (const t of tasks) {
    try {
      const id = await pushTask(acc, t, timeZone);
      if (id !== t.googleEventId) await prisma.task.update({ where: { id: t.id }, data: { googleEventId: id } });
      synced++;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) throw err; // access revoked: the connection is gone
      failed++;
      console.error(`[google] sync of task ${t.id} failed:`, err instanceof Error ? err.message : err);
    }
  }
  await prisma.googleAccount.update({ where: { userId: user.id }, data: { lastSyncAt: new Date() } });
  return { synced, failed };
}

/**
 * Imports upcoming calendar events (next `days` days) as tasks. Events we created ourselves and
 * events already imported are skipped, so running it again is safe.
 */
export async function importEvents(user: User, timeZone: string, today: string, days = 7) {
  const acc = await prisma.googleAccount.findUnique({ where: { userId: user.id } });
  if (!acc) throw new ApiError(400, "Google Calendar is not connected");
  if (!googleAvailable()) throw new ApiError(503, "Google Calendar sync is not configured on this server");

  const timeMin = new Date(`${today}T00:00:00Z`);
  timeMin.setUTCDate(timeMin.getUTCDate() - 1); // generous: the zone may be ahead of UTC
  const timeMax = new Date(timeMin);
  timeMax.setUTCDate(timeMax.getUTCDate() + days + 2);
  const q = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "250",
    timeMin: timeMin.toISOString(),
    timeMax: timeMax.toISOString(),
    timeZone,
  });
  const items: GEvent[] = [];
  for (let page = 0; page < 8; page++) {
    const list = await calendarCall<{ items?: GEvent[]; nextPageToken?: string }>(
      acc,
      "GET",
      `/calendars/${encodeURIComponent(acc.calendarId)}/events?${q}`,
    );
    items.push(...(list?.items ?? []));
    if (!list?.nextPageToken) break;
    q.set("pageToken", list.nextPageToken);
  }
  const existing = new Set(
    (
      await prisma.task.findMany({
        where: { userId: user.id, googleEventId: { not: null } },
        select: { googleEventId: true },
      })
    ).map((t) => t.googleEventId),
  );

  let imported = 0;
  for (const ev of items) {
    if (!ev.id || ev.status === "cancelled" || !ev.summary) continue;
    if (ev.extendedProperties?.private?.source === SOURCE_TAG) continue; // our own
    if (existing.has(ev.id)) continue;
    const { date, start, end } = eventTimes(ev, timeZone);
    if (!date || date < today) continue;
    await prisma.task.create({
      data: {
        userId: user.id,
        title: ev.summary.slice(0, 300),
        description: (ev.description ?? "").slice(0, 5000),
        dueDate: date,
        startTime: start,
        endTime: end,
        googleEventId: ev.id,
        googleImported: true,
      },
    });
    imported++;
  }
  await prisma.googleAccount.update({ where: { userId: user.id }, data: { lastSyncAt: new Date() } });
  return { imported, seen: items.length };
}

/** Local date + HH:mm of an event's start/end in the user's time zone. */
function eventTimes(ev: GEvent, timeZone: string) {
  if (ev.start?.date) return { date: ev.start.date, start: null, end: null };
  const start = ev.start?.dateTime ? new Date(ev.start.dateTime) : null;
  const end = ev.end?.dateTime ? new Date(ev.end.dateTime) : null;
  if (!start) return { date: null, start: null, end: null };
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = (d: Date) => {
    const p = fmt.formatToParts(d);
    const get = (t: string) => p.find((x) => x.type === t)?.value ?? "00";
    return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
  };
  const s = parts(start);
  const e = end ? parts(end) : null;
  return { date: s.date, start: s.time, end: e && e.date === s.date ? e.time : null };
}
