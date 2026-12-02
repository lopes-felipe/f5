import { createHash } from "node:crypto";
import { findMcpAppToolPolicy } from "@t3tools/shared/mcpApp";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .toSorted()
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key]));
    return "{" + entries.join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

export function hashMcpAppJson(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function inspectMcpAppTool(tools: ReadonlyArray<unknown>, name: string) {
  const policy = findMcpAppToolPolicy(tools, name);
  if (!policy) return undefined;
  const definition = tools.find(
    (value) =>
      typeof value === "object" && value !== null && "name" in value && value.name === name,
  );
  return { policy, definition };
}
