// A tiny stand-in for Google's OAuth + Calendar v3 endpoints, used by the API smoke test.
// Start the API with GOOGLE_MOCK_BASE=http://127.0.0.1:<port>, GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET set
// to anything, and the test drives the whole connect → sync → import → disconnect flow against it.
import http from "node:http";

export function startMockGoogle(port) {
  const state = {
    events: new Map(), // id -> event body (as stored)
    calls: [], // [method, path]
    revoked: [],
    tokenRequests: 0,
    nextId: 1,
    /** Events the "user" created in Google Calendar themselves (returned by list). */
    foreign: [],
    /** Simulates a revoked refresh token. */
    refreshFails: false,
  };

  const json = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) =>
    new Promise((resolve) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => resolve(raw));
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const path = url.pathname;
    const raw = await readBody(req);
    state.calls.push([req.method, path]);

    if (req.method === "POST" && path === "/token") {
      state.tokenRequests++;
      const form = new URLSearchParams(raw);
      if (form.get("grant_type") === "authorization_code") {
        if (form.get("code") !== "good-code") return json(res, 400, { error: "invalid_grant", error_description: "bad code" });
        return json(res, 200, { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, token_type: "Bearer" });
      }
      if (form.get("grant_type") === "refresh_token") {
        if (state.refreshFails || form.get("refresh_token") !== "rt-1") return json(res, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
        return json(res, 200, { access_token: "at-" + (state.tokenRequests + 1), expires_in: 3600, token_type: "Bearer" });
      }
      return json(res, 400, { error: "unsupported_grant_type" });
    }
    if (req.method === "POST" && path === "/revoke") {
      state.revoked.push(new URLSearchParams(raw).get("token"));
      res.writeHead(200);
      return res.end();
    }
    if (req.method === "GET" && path === "/v1/userinfo") {
      if (req.headers.authorization !== "Bearer at-1") return json(res, 401, { error: "invalid_token" });
      return json(res, 200, { sub: "123", email: "mock.user@gmail.com" });
    }

    const m = path.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    if (m) {
      if (!(req.headers.authorization ?? "").startsWith("Bearer at-")) return json(res, 401, { error: { message: "unauthorized" } });
      const [, cal, id] = m;
      if (cal !== "primary") return json(res, 404, { error: { message: "calendar not found" } });
      if (req.method === "POST" && !id) {
        const ev = { ...JSON.parse(raw), id: `ev${state.nextId++}`, status: "confirmed" };
        state.events.set(ev.id, ev);
        return json(res, 200, ev);
      }
      if (req.method === "PATCH" && id) {
        const cur = state.events.get(id);
        if (!cur) return json(res, 404, { error: { message: "Not Found" } });
        const ev = { ...cur, ...JSON.parse(raw) };
        state.events.set(id, ev);
        return json(res, 200, ev);
      }
      if (req.method === "DELETE" && id) {
        if (!state.events.delete(id)) return json(res, 404, { error: { message: "Not Found" } });
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "GET" && !id) {
        return json(res, 200, { items: [...state.events.values(), ...state.foreign] });
      }
    }
    json(res, 404, { error: { message: `mock: no route for ${req.method} ${path}` } });
  });

  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, state })));
}
