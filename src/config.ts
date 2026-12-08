// Local development: load .env if present. On Vercel, env vars come from the project settings.
try {
  process.loadEnvFile();
} catch {
  // no .env file — fine in production
}

/**
 * Missing / invalid settings. We don't throw at import time: on Vercel that kills every request with an
 * opaque FUNCTION_INVOCATION_FAILED. Instead the app answers 500 with this list (see create-app.ts).
 */
export const configProblems: string[] = [];

for (const name of ["DATABASE_URL", "DIRECT_URL", "AUTH_SECRET"]) {
  if (!process.env[name]) configProblems.push(`Missing environment variable ${name} (see .env.example)`);
}
if (process.env.AUTH_SECRET && process.env.AUTH_SECRET.length < 32) {
  configProblems.push("AUTH_SECRET must be at least 32 characters");
}

const trim = (v: string | undefined) => (v ?? "").trim().replace(/\/+$/, "");

export const config = {
  port: Number(process.env.PORT ?? 4000),
  host: process.env.HOST ?? "0.0.0.0",
  isProd: process.env.NODE_ENV === "production",
  /** Public address of this API (Google OAuth redirect). On Vercel the production URL is detected. */
  publicUrl:
    trim(process.env.PUBLIC_API_URL) ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "") ||
    `http://localhost:${process.env.PORT ?? 4000}`,
  /** The website, where the browser lands after connecting Google Calendar. */
  websiteUrl: trim(process.env.WEBSITE_URL) || "http://localhost:3000",
  /** Google Calendar sync. Optional: without these the feature shows as unavailable. */
  google: {
    clientId: (process.env.GOOGLE_CLIENT_ID ?? "").trim(),
    clientSecret: (process.env.GOOGLE_CLIENT_SECRET ?? "").trim(),
    /** Defaults to <publicUrl>/api/integrations/google/callback. Must match the OAuth client in Google Cloud. */
    redirectUri: trim(process.env.GOOGLE_REDIRECT_URI),
    /** Tests only: a mock server that stands in for accounts.google.com / googleapis.com. */
    mockBase: trim(process.env.GOOGLE_MOCK_BASE),
  },
  /** Claude-powered suggestions. Optional: without a key the AI buttons are hidden. */
  ai: {
    apiKey: (process.env.ANTHROPIC_API_KEY ?? "").trim(),
    /** A small, fast model keeps suggestions quick and cheap. */
    model: (process.env.ANTHROPIC_MODEL ?? "").trim() || "claude-haiku-5-5",
    /** Requests per user per hour (best effort, per server instance). */
    hourlyLimit: Number(process.env.AI_HOURLY_LIMIT ?? 60) || 60,
  },
  /** Browser origins allowed to call the API with cookies (the website). Comma separated. */
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:3000")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean),
};

if (configProblems.length) console.error(`[config] ${configProblems.join("; ")}`);
