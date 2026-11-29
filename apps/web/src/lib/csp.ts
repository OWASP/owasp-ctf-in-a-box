/**
 * The nonce-based Content Security Policy, sent as
 * `Content-Security-Policy-Report-Only` on every page response by `proxy.ts`.
 *
 * Report-Only means a browser logs each violation to the console and blocks
 * nothing. The ENFORCED policy is still the `frame-ancestors 'none'` header in
 * `next.config.ts`; this one is a separate header and must never replace it.
 * Moving to enforcement is a rename of the response header in `proxy.ts`,
 * once a real event shows a clean console (docs/hosting.md, "Content Security
 * Policy").
 *
 * Why each source is here:
 * - `script-src`: the per-request nonce plus `'strict-dynamic'`. Next reads the
 *   nonce back out of the forwarded request header and stamps it on its own
 *   bootstrap and chunk scripts; `'strict-dynamic'` then trusts the chunks
 *   those scripts load. `'self'` is ignored by CSP3 browsers under
 *   `'strict-dynamic'` and kept for older ones. `'unsafe-eval'` is dev-only:
 *   React's dev build reconstructs server error stacks with `eval`.
 * - `style-src 'unsafe-inline'`: React `style={{...}}` attributes cannot carry
 *   a nonce, and a nonce in `style-src` would switch `'unsafe-inline'` off.
 * - `img-src`: GitHub avatars are drawn straight from
 *   avatars.githubusercontent.com (unoptimized `<Image>` and plain `<img>`);
 *   `data:`/`blob:` cover the admin's local logo previews before upload.
 *   Sponsor and event images are served from this origin (ADR 57: no
 *   third-party image fetch from a contestant's browser).
 * - `connect-src 'self'`: every browser fetch is to this app's own `/api`.
 *   The Discord webhook and GitHub calls are server-side and need nothing.
 * - `form-action 'self'`: sign-in with GitHub starts with a `fetch` and a
 *   `window.location` navigation, not a form post, so no OAuth origin is
 *   needed here.
 * - No `upgrade-insecure-requests`: browsers ignore it in a Report-Only
 *   policy and warn that they did.
 */

export const CSP_REPORT_ONLY_HEADER = "Content-Security-Policy-Report-Only";

/** A fresh, unguessable nonce: 128 random bits, base64. Must be new on every
 *  request — a reused nonce is an allow-list an attacker can copy. */
export function newNonce(): string {
  return Buffer.from(crypto.randomUUID()).toString("base64");
}

export function buildCsp(nonce: string, { dev = false }: { dev?: boolean } = {}): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://avatars.githubusercontent.com",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
