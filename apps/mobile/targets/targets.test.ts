import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const config = {
  ios: { entitlements: { "com.apple.security.application-groups": ["group.test"] } },
};

const swift = (file: string) => readFileSync(path.join(__dirname, "..", file), "utf8");

/** The stored properties of a Swift struct, by name, ignoring nested types and computed ones. */
function swiftFields(source: string, struct: string) {
  const start = source.indexOf(`struct ${struct}:`);
  expect(start, struct).toBeGreaterThanOrEqual(0);
  let depth = 0;
  const fields: string[] = [];
  for (const line of source.slice(source.indexOf("{", start)).split("\n")) {
    const match = /^\s*(?:public\s+)?(?:let|var)\s+(\w+)\s*:\s*[^{]+$/.exec(line);
    if (depth === 1 && match) fields.push(match[1]!);
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    if (depth === 0) break;
  }
  return fields.toSorted();
}

it("keeps both F5ActivityAttributes copies identical, as ActivityKit requires", () => {
  const shared = swift("targets/_shared/F5Shared.swift");
  const module = swift("modules/f5-native/ios/F5NativeCore.swift");
  expect(swiftFields(module, "F5ActivityAttributes")).toEqual(
    swiftFields(shared, "F5ActivityAttributes"),
  );
  expect(swiftFields(module, "ContentState")).toEqual(swiftFields(shared, "ContentState"));
  expect(swiftFields(shared, "ContentState")).toEqual(
    ["startedAt", "state", "summary", "toolCount"].toSorted(),
  );
});

it("writes the widget snapshot the Swift side decodes", async () => {
  const { widgetSnapshot } = await import("../src/native/widgetSnapshot");
  const snapshot = widgetSnapshot({
    shell: { snapshotSequence: 1, backendIncarnation: "i", projects: [], threads: [] } as never,
    serverId: "server",
    visits: new Map() as never,
    previews: false,
    now: 0,
  });
  const shared = swift("targets/_shared/F5Shared.swift");
  expect(Object.keys(snapshot).toSorted()).toEqual(swiftFields(shared, "WidgetSnapshot"));
});

// @bacons/apple-targets reads `{ light, dark }`; other shapes silently produce empty colorsets.
it.each(["widgets", "share"])(
  "%s colors are complete in the config and the committed colorsets",
  (target) => {
    const directory = path.join(__dirname, target);
    const { colors } = require(path.join(directory, "expo-target.config.js"))(config) as {
      colors: Record<string, { light: string; dark: string }>;
    };
    expect(Object.keys(colors).length).toBeGreaterThan(0);
    for (const [name, color] of Object.entries(colors)) {
      expect(color, name).toEqual({
        light: expect.stringMatching(/^#[0-9a-f]{6}$/i),
        dark: expect.stringMatching(/^#[0-9a-f]{6}$/i),
      });
      const contents = path.join(directory, "Assets.xcassets", `${name}.colorset`, "Contents.json");
      expect(existsSync(contents), contents).toBe(true);
      expect(JSON.parse(readFileSync(contents, "utf8")).colors, name).toHaveLength(2);
    }
  },
);
