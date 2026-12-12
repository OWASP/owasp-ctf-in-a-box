import { NextResponse, type NextRequest } from "next/server";
import { getSessionCookie } from "better-auth/cookies";
import { MUTATING_METHODS, originAllowed } from "@/lib/origin";
import { CSP_REPORT_ONLY_HEADER, buildCsp, newNonce } from "@/lib/csp";

/** better-auth's own endpoints, which run their own origin check against
 *  their own `trustedOrigins` config. Left alone deliberately: the OAuth flow
 *  involves requests this proxy has no business adjudicating, and two
 *  independent origin policies on one route is how a sign-in breaks in a way
 *  nobody can find. */
const AUTH_PREFIX = "/api/auth";

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // CSRF assertion for the app's own mutating API routes. Enforced HERE, in
  // one place, rather than as a call at the top of each route handler: there
  // are eighteen of them, and the failure mode of the per-route version is a
  // new route that simply forgets. The matcher below carries every `/api/*`
  // path so this cannot be reached by adding a file — with two named,
  // test-pinned exemptions that run the same check themselves (see `config`).
  if (
    pathname.startsWith("/api/") &&
    !pathname.startsWith(AUTH_PREFIX) &&
    MUTATING_METHODS.has(request.method)
  ) {
    if (!originAllowed({ origin: request.headers.get("origin"), configuredUrl: process.env.BETTER_AUTH_URL })) {
      return NextResponse.json({ error: "cross-origin request refused" }, { status: 403 });
    }
  }

  // /profile: optimistic redirect only — the cookie's presence is checked,
  // not its validity. The real check is auth.api.getSession() inside the page.
  if (pathname === "/profile") {
    if (!getSessionCookie(request)) {
      return NextResponse.redirect(new URL("/", request.url));
    }
  }
  if (pathname.startsWith("/api/")) return NextResponse.next();
  return withReportOnlyCsp(request);
}

/**
 * Hands the page render a per-request nonce and sends the matching policy.
 *
 * Next finds the nonce by parsing the REQUEST's `content-security-policy`
 * header first and its `content-security-policy-report-only` second
 * (next/dist/server/app-render/get-script-nonce-from-header.js), then stamps
 * it on its own scripts. So the policy rides on the forwarded request as well
 * as the response, and any `content-security-policy` the client sent is
 * dropped: left in place it would win, and the client would choose the nonce.
 * The enforced `frame-ancestors` response header comes from next.config.ts
 * and is untouched here.
 */
function withReportOnlyCsp(request: NextRequest) {
  const nonce = newNonce();
  const policy = buildCsp(nonce, { dev: process.env.NODE_ENV === "development" });
  const forwarded = new Headers(request.headers);
  forwarded.delete("content-security-policy");
  forwarded.set("content-security-policy-report-only", policy);
  forwarded.set("x-nonce", nonce);
  const response = NextResponse.next({ request: { headers: forwarded } });
  response.headers.set(CSP_REPORT_ONLY_HEADER, policy);
  return response;
}

// Static literal, and it has to be: "matcher values need to be constants so
// they can be statically analyzed at build-time" (the vendored proxy docs).
// The page entry runs on every page (and `/profile` with them) to attach the
// Report-Only CSP nonce; it skips `/api`, which has its own entry, and Next's
// static and image-optimizer files, which render no HTML. It guards no module
// page: the pre-launch lock (#464) needs a Redis read, which this file never
// makes, so it lives in each page and route (lib/launch.ts).
// The API entry carries the origin assertion above on every `/api/*` path
// but TWO: `/api/admin/event`, the event-archive import (audit S2), and
// `/api/admin/classic/bundle`, the classic bundle import that carries files.
//
// Why those routes are out. Whenever the proxy runs on a request, Next buffers a
// clone of its body, and past `experimental.proxyClientMaxBodySize` (10 MB by
// default) it silently ENDS the body: the handler gets the first 10 MB and the
// server log a warning, nothing else (next/dist/server/body-streams.js). An
// archive carries every attachment as base64 and is capped at ~75 MB
// (`EVENT_IMPORT_MAX_BYTES`), so through the proxy any archive past 10 MB
// reached the route truncated and failed JSON.parse with a generic 400.
// A classic bundle with files carries the same bytes, so the same holds.
// Raising the knob instead would raise it for every `/api` route, pre-auth
// ones included — it is one global number, not a per-route one.
//
// What replaces the proxy there. Each route runs the same `originAllowed`
// check itself, first thing in POST (its only mutating method), and reads the
// body through its own bounded reader, which answers a 413 naming the cap.
// `proxy-matcher.test.ts` compiles this matcher with Next's own code and pins
// that exactly those two paths are exempt; each route's test pins its origin
// check.
export const config = {
  matcher: [
    "/((?!api(?:/|$)|_next/static/|_next/image|favicon\\.ico$).*)",
    "/api/((?!admin/event/?$|admin/classic/bundle/?$).*)",
  ],
};
