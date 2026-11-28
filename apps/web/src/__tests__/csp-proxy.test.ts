// The Report-Only CSP the proxy attaches to page responses, and the nonce it
// hands Next's renderer.
//
// The response header alone proves nothing about the page: if the nonce does
// not reach the render, Next stamps no `nonce=` on its scripts and every one
// of them is a violation. So this file rebuilds the request headers the
// render sees from the proxy's override instructions (the same
// `x-middleware-override-headers` / `x-middleware-request-*` pair Next's
// server applies) and runs Next's own nonce extractor over them. The built
// HTML carrying that nonce is checked end to end by scripts/acceptance-app.sh.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getScriptNonceFromHeaders } from "next/dist/server/app-render/get-script-nonce-from-header";

vi.mock("better-auth/cookies", () => ({ getSessionCookie: vi.fn(() => "session-token") }));

import { proxy } from "@/proxy";
import nextConfig from "../../next.config";

function run(pathname: string, headers: Record<string, string> = {}) {
  return proxy(new NextRequest(new URL(pathname, "https://ctf.example.org"), { headers }));
}

const reportOnly = (res: Response) => res.headers.get("content-security-policy-report-only");

function nonceOf(policy: string | null): string | undefined {
  return policy?.match(/'nonce-([^']+)'/)?.[1];
}

/** The request headers the page render receives, as Next rebuilds them. */
function forwardedHeaders(res: Response): Record<string, string> {
  const keys = (res.headers.get("x-middleware-override-headers") ?? "").split(",").filter(Boolean);
  return Object.fromEntries(keys.map((k) => [k, res.headers.get(`x-middleware-request-${k}`) ?? ""]));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the Report-Only CSP on pages", () => {
  it("sends the full policy with a nonce on a page response", () => {
    const policy = reportOnly(run("/flags"));
    const nonce = nonceOf(policy);
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{40,}={0,2}$/);
    expect(policy).toBe(
      [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://avatars.githubusercontent.com",
        "font-src 'self'",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
    );
  });

  it("uses a fresh nonce on every request", () => {
    const nonces = new Set(Array.from({ length: 5 }, () => nonceOf(reportOnly(run("/")))));
    expect(nonces.size).toBe(5);
  });

  it("is Report-Only: the proxy sets no enforced Content-Security-Policy", () => {
    expect(run("/").headers.get("content-security-policy")).toBeNull();
  });

  it("leaves the enforced frame-ancestors header in next.config exactly as it was", async () => {
    const rules = await nextConfig.headers!();
    const enforced = rules.flatMap((r) => r.headers).filter((h) => h.key.toLowerCase() === "content-security-policy");
    expect(enforced.map((h) => h.value)).toEqual(["frame-ancestors 'none'"]);
  });

  it("adds 'unsafe-eval' in development only", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(reportOnly(run("/"))).toContain("'strict-dynamic' 'unsafe-eval'");
    vi.stubEnv("NODE_ENV", "production");
    expect(reportOnly(run("/"))).not.toContain("unsafe-eval");
  });

  it("does not attach the page policy to API responses", () => {
    expect(reportOnly(run("/api/team/join"))).toBeNull();
  });
});

describe("the nonce Next's renderer reads", () => {
  it("is the nonce in the response header", () => {
    const res = run("/quiz");
    const forwarded = forwardedHeaders(res);
    expect(getScriptNonceFromHeaders(forwarded)).toBe(nonceOf(reportOnly(res)));
    expect(forwarded["x-nonce"]).toBe(nonceOf(reportOnly(res)));
  });

  it("cannot be chosen by the client through a Content-Security-Policy request header", () => {
    const res = run("/quiz", { "content-security-policy": "script-src 'nonce-attackerchosen'" });
    const forwarded = forwardedHeaders(res);
    expect(forwarded["content-security-policy"]).toBeUndefined();
    expect(getScriptNonceFromHeaders(forwarded)).toBe(nonceOf(reportOnly(res)));
  });

  it("cannot be chosen through a Report-Only request header either", () => {
    const res = run("/quiz", { "content-security-policy-report-only": "script-src 'nonce-attackerchosen'" });
    expect(getScriptNonceFromHeaders(forwardedHeaders(res))).toBe(nonceOf(reportOnly(res)));
  });
});

describe("the /profile redirect still runs alongside the CSP", () => {
  it("lets a signed-in visitor through with the policy attached", () => {
    const res = run("/profile");
    expect(res.headers.get("location")).toBeNull();
    expect(nonceOf(reportOnly(res))).toBeTruthy();
  });
});
