// classicVisibility over the REAL classic-store, with Redis answering a
// per-command error for the challenge list. The page, its metadata and the
// attachment download route all read "not visible" from a throw (an error
// page, a 503); a failed read that came back as an empty board would instead
// answer "missing", the same as an id that does not exist.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/upstash", () => ({
  upstashPipeline: vi.fn(async (commands: unknown[][]) => commands.map(() => ({ error: "NOAUTH Authentication required" }))),
  upstashEval: vi.fn(),
}));
vi.mock("@/lib/enabled-modules", () => ({ isModuleLive: async () => true }));
vi.mock("@/lib/launch", () => ({ getLaunchAccess: async () => ({ allowed: true, preview: false }) }));
vi.mock("@/lib/admin-auth", () => ({ isAdminPlayer: async (id?: string) => id === "admin-id" }));
vi.mock("@/lib/team-store", () => ({ hasTeam: async () => true }));
vi.mock("@/lib/admin-store", () => ({ getAdminSettings: vi.fn() }));
vi.mock("@/lib/attachments-store", () => ({}));

import { adminSeesHidden, classicVisibility } from "@/lib/classic-visibility";

describe("classicVisibility when the challenge list cannot be read", () => {
  it("throws rather than calling the challenge missing", async () => {
    await expect(classicVisibility({ id: "alice-id" }, "c1")).rejects.toThrow(/classic challenge read failed: NOAUTH/);
  });

  // The normal path follows, where the grading and hint scripts refuse a
  // hidden challenge themselves.
  it("never answers an admin's dry-run question with yes", async () => {
    expect(await adminSeesHidden("admin-id", "c1")).toBe(false);
  });
});
