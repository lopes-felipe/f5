import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

// Mirrors apps/web/src/designTokens.test.ts: screens use the palette and type scale from
// src/design instead of raw values, so light, dark and host themes recolour everything.
const root = join(import.meta.dirname, "..", "..");
const designDirectory = join(root, "src", "design");

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

const files = [...sources(join(root, "app")), ...sources(join(root, "src"))];

const rules: { name: string; pattern: RegExp; designAllowed: boolean }[] = [
  { name: "raw hex colour", pattern: /["'`]#[0-9a-fA-F]{3,8}["'`]/, designAllowed: true },
  { name: "numeric fontSize", pattern: /fontSize:\s*\d/, designAllowed: true },
  {
    name: "bold weight",
    pattern: /fontWeight:\s*["'](?:700|800|900|bold)["']/,
    designAllowed: false,
  },
  { name: "whole-store subscription", pattern: /useMobileModel\(\s*\)/, designAllowed: false },
  { name: "retired ui module", pattern: /from\s+["'][./]*(?:src\/)?ui["']/, designAllowed: false },
];

it("keeps raw design values inside src/design", () => {
  const violations: string[] = [];
  for (const file of files) {
    const inDesign = file.startsWith(designDirectory);
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      for (const rule of rules) {
        if (inDesign && rule.designAllowed) continue;
        if (rule.pattern.test(line))
          violations.push(`${relative(root, file)}:${index + 1} ${rule.name}: ${line.trim()}`);
      }
    });
  }
  expect(violations).toEqual([]);
});

// The app's Hermes build lacks the ES2023 change-array-by-copy methods, and the TypeScript lib
// can't catch them because @types/node brings in newer lib types. Calling one throws "undefined
// is not a function" on the phone.
it("avoids array methods Hermes doesn't implement", () => {
  const violations: string[] = [];
  for (const file of files) {
    readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, index) => {
        if (/\.(?:toSorted|toReversed|toSpliced)\(/.test(line))
          violations.push(`${relative(root, file)}:${index + 1}: ${line.trim()}`);
      });
  }
  expect(violations).toEqual([]);
});
