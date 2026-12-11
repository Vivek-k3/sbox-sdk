import posthog from "posthog-js";

posthog.init(process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN ?? "", {
  api_host: "/ingest",
  capture_exceptions: true,
  debug: process.env.NODE_ENV === "development",
  defaults: "2026-01-30",
  // No session replay: the privacy policy (/privacy) says we don't record sessions.
  disable_session_recording: true,
  // Cookieless: ids live in memory only, so no cookies or browser storage and
  // no consent banner. Each page load is a new anonymous visitor.
  persistence: "memory",
  // The privacy policy promises Do Not Track turns analytics off.
  respect_dnt: true,
  ui_host: "https://us.posthog.com",
});
