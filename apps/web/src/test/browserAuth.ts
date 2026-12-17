import { HttpResponse, http } from "msw";

/** Match the auth status response from an unauthenticated development server. */
export const noAuthStatusHandler = http.get("/auth/status", () =>
  HttpResponse.json({ authenticated: true, required: false }),
);
