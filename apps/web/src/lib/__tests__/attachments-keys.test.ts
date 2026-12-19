import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_ID_RE,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENTS_EVENT_MAX_BYTES,
  contentDisposition,
  formatBytes,
  newAttachmentId,
  sanitizeFilename,
  splitChunks,
} from "@/lib/attachments-keys";

describe("sanitizeFilename (#186)", () => {
  it("keeps only the last path segment and drops control characters", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("C:\\temp\\cap.pcap")).toBe("cap.pcap");
    expect(sanitizeFilename("a\r\nSet-Cookie: x.txt")).toBe("aSet-Cookie: x.txt");
  });
  // Review I1: a UTF-16 slice can split an emoji; a lone surrogate then
  // breaks cjson in the commit script and encodeURIComponent in the header.
  it("caps by code point and never leaves a lone surrogate", () => {
    const name = sanitizeFilename("x".repeat(199) + "😀😀");
    expect(Array.from(name)).toHaveLength(200);
    expect(name.endsWith("😀")).toBe(true);
    expect(() => encodeURIComponent(sanitizeFilename("bad\ud800name"))).not.toThrow();
    expect(() => encodeURIComponent(sanitizeFilename("x".repeat(199) + "😀"))).not.toThrow();
  });

  // Review M4: a bidi override shows "‮fdp.exe" as "exe.pdf"; a leading dot
  // makes a hidden or special file.
  it("drops format characters and leading dots", () => {
    expect(sanitizeFilename("\u202Efdp.exe")).toBe("fdp.exe");
    expect(sanitizeFilename(".htaccess")).toBe("htaccess");
    expect(sanitizeFilename("..")).toBe("file");
  });

  it("falls back to 'file' for an empty result and caps the length", () => {
    expect(sanitizeFilename("../")).toBe("file");
    expect(sanitizeFilename("   ")).toBe("file");
    expect(Array.from(sanitizeFilename("x".repeat(300) + ".bin"))).toHaveLength(200);
  });
});

describe("contentDisposition", () => {
  it("is always an attachment, with an ASCII fallback and an RFC 5987 name", () => {
    const h = contentDisposition('ré"su;mé.pdf');
    expect(h.startsWith("attachment; ")).toBe(true);
    expect(h).toContain(`filename="r__su_m_.pdf"`);
    expect(h).toContain("filename*=UTF-8''r%C3%A9%22su%3Bm%C3%A9.pdf");
    expect(h).not.toMatch(/[\r\n]/);
  });
});

describe("newAttachmentId", () => {
  it("is random and matches the id grammar", () => {
    const a = newAttachmentId();
    expect(a).toMatch(ATTACHMENT_ID_RE);
    expect(newAttachmentId()).not.toBe(a);
  });
});

describe("splitChunks", () => {
  it("splits at the chunk size and loses nothing", () => {
    const bytes = new Uint8Array(2 * 1024 * 1024 + 5).map((_, i) => i % 251);
    const chunks = splitChunks(bytes);
    expect(chunks.map((c) => c.length)).toEqual([1024 * 1024, 1024 * 1024, 5]);
    expect(Buffer.concat(chunks).equals(Buffer.from(bytes))).toBe(true);
    expect(splitChunks(new Uint8Array(0))).toEqual([]);
  });
});

describe("formatBytes", () => {
  it("keeps whole bytes under a kilobyte and exact tenths as they are", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(ATTACHMENT_MAX_BYTES)).toBe("5.0 MB");
    expect(formatBytes(ATTACHMENTS_EVENT_MAX_BYTES)).toBe("50.0 MB");
  });

  // The cap errors print the cap and the size side by side: a size over the
  // cap must never read as the cap's own figure.
  it("reads any size over a cap above the cap", () => {
    for (const cap of [ATTACHMENT_MAX_BYTES, ATTACHMENTS_EVENT_MAX_BYTES]) {
      for (const over of [1, 1024, 50_000, 52_428]) {
        expect(formatBytes(cap + over)).not.toBe(formatBytes(cap));
      }
    }
    expect(formatBytes(ATTACHMENT_MAX_BYTES + 1)).toBe("5.1 MB");
  });

  it("picks the unit after rounding, so just under a megabyte reads 1.0 MB", () => {
    expect(formatBytes(1024 * 1024 - 1)).toBe("1.0 MB");
    expect(formatBytes(1024 * 1024 - 103)).toBe("1023.9 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
  });

  it("never reads a size below what it is", () => {
    for (const n of [1025, 1500, 3482, 999_999, 1_048_577, 7_654_321]) {
      const [value, unit] = formatBytes(n).split(" ");
      expect(Number(value) * (unit === "MB" ? 1024 * 1024 : 1024)).toBeGreaterThanOrEqual(n);
    }
  });
});
