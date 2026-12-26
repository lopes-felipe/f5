import { describe, expect, it } from "vitest";

import { createPatchCollector, truncatePatchAtFileBoundary } from "./patchTruncation.ts";

describe("truncatePatchAtFileBoundary", () => {
  const section = (name: string, size: number) => {
    const prefix = "diff --git a/" + name + " b/" + name + "\n+";
    return prefix + "x".repeat(size - prefix.length - 1) + "\n";
  };
  it.each([0, 1, 2])(
    "keeps small sections around oversized file %i with split headers",
    (position) => {
      const small = [section("one", 32), section("two", 32)];
      const files = [...small];
      files.splice(position, 0, section("huge", 2_100_000));
      const collector = createPatchCollector(64);
      const input = files.join("");
      for (let i = 0; i < input.length; i += 317) collector.write(input.slice(i, i + 317));
      const result = collector.finish();
      expect(result.patch).toBe(small.join(""));
      expect(result.reason).toContain("huge");
      expect(result.reason).toContain("2100000 omitted bytes");
    },
  );
  it("evicts the largest fitting section and preserves earlier equal-size ties", () => {
    const small = Array.from({ length: 20 }, (_, i) => section(String(i), 2048)).join("");
    expect(truncatePatchAtFileBoundary(section("big", 102400) + small, false).patch).toBe(small);
    const collector = createPatchCollector(64);
    for (const char of section("a", 32) + section("b", 32) + section("c", 32))
      collector.write(char);
    expect(collector.finish().patch).toBe(section("a", 32) + section("b", 32));
  });
  it("bounds notices, unquotes paths and counts omitted sections in source order", () => {
    const quoted =
      'diff --git "a/caf\\303\\251" "b/caf\\303\\251"\nold mode 100644\nnew mode 100755\n';
    const patch =
      quoted +
      Array.from({ length: 80 }, (_, i) => section("long-" + i + "é".repeat(130), 1024)).join("");
    const result = truncatePatchAtFileBoundary(patch, true, 16);
    expect(result.reason).toContain("café");
    expect(result.reason).toContain("at least");
    expect(result.reason).toContain("80 omitted sections, 1 excerpted");
    expect(Buffer.byteLength(result.reason!)).toBeLessThanOrEqual(1024);
  });
  it.each([0, 1, 5, 43, 44, 45])(
    "bounds the omission marker within a %i-byte allowance",
    (limit) => {
      const result = truncatePatchAtFileBoundary(
        `diff --git a/a b/a\n${"+😀\n".repeat(100)}`,
        false,
        limit,
      );
      expect(Buffer.byteLength(result.patch)).toBeLessThanOrEqual(limit);
      expect(result.patch).not.toContain("\uFFFD");
      expect(result.truncated).toBe(true);
    },
  );
  it("retains evidence when the first file alone exceeds the limit", () => {
    const patch = `diff --git a/large.txt b/large.txt\n${"+payload\n".repeat(2_000)}`;
    const result = truncatePatchAtFileBoundary(patch, false, 1_024);
    expect(result.truncated).toBe(true);
    expect(result.patch).toContain("diff --git a/large.txt b/large.txt");
    expect(result.patch).toContain("oversized file patch middle omitted");
    expect(Buffer.byteLength(result.patch)).toBeLessThanOrEqual(1_024);
    expect(result.reason).toMatch(/original bytes.*retained bytes.*omitted bytes/);
  });

  it("bounds a headerless patch instead of returning an empty artifact", () => {
    const result = truncatePatchAtFileBoundary("é".repeat(2_000), false, 512);
    expect(result.patch.length).toBeGreaterThan(0);
    expect(result.patch).not.toContain("�");
    expect(Buffer.byteLength(result.patch)).toBeLessThanOrEqual(512);
  });

  it.each([
    ["diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n", "new"],
    [
      "diff --git a/image.png b/image.png\nBinary files a/image.png and b/image.png differ\n",
      "image.png",
    ],
    ["diff --git a/gone b/gone\ndeleted file mode 100644\n--- a/gone\n+++ /dev/null\n", "gone"],
  ])("names omitted metadata-only sections from their Git headers", (omitted, name) => {
    const small = section("keep", 32);
    const result = truncatePatchAtFileBoundary(omitted + small, false, 32);
    expect(result.patch).toBe(small);
    expect(result.reason).toContain(JSON.stringify(name));
  });

  it.each(["data b/image.png", "dir/".repeat(140) + "name.txt"])(
    "names omitted complete paths in mode-only metadata",
    (name) => {
      const patch = "diff --git a/" + name + " b/" + name + "\nold mode 100644\nnew mode 100755\n";
      const bounded = truncatePatchAtFileBoundary(patch + section("keep", 32), false, 32);
      expect(bounded.reason).toContain(JSON.stringify(name));
    },
  );

  it("omits only the incomplete final section of a clipped prefix", () => {
    const small = section("keep", 32);
    const result = truncatePatchAtFileBoundary(small + section("partial", 64), true, 128);
    expect(result.patch).toBe(small);
    expect(result.reason).toContain("at least 64 omitted bytes");
    expect(result.reason).toContain('"partial"');
  });

  it("reports source truncation even when the supplied text fits", () => {
    const result = truncatePatchAtFileBoundary("diff --git a/a b/a\n+partial\n", true, 1_024);
    expect(result.truncated).toBe(true);
    expect(result.patch).toContain("diff --git");
  });
});
