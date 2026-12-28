import type { CodexAccountRateLimit } from "@t3tools/contracts";
import { asRecord, asNonNegativeInteger, resetDate } from "./accountUsageJson.ts";

const decimal = (value: unknown): value is string =>
  typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value);

/** Amounts stay decimal strings. An unlimited cap has no meaningful percentage. */
export function codexSpend(value: unknown, reached: unknown): CodexAccountRateLimit["spend"] {
  const limit = asRecord(value);
  if (!limit || !decimal(limit.used) || (!decimal(limit.limit) && limit.limit !== "unlimited"))
    return undefined;
  const unit = limit.unit ?? "credit";
  if (unit !== "credit" && unit !== "usd") return undefined;
  const cap = limit.limit === "unlimited" ? null : limit.limit;
  return {
    unit,
    used: limit.used,
    limit: cap,
    resetsAt: asNonNegativeInteger(limit.resetsAt),
    reached: cap !== null && (reached === true || /^0+(?:\.0+)?$/.test(cap)),
  };
}

/** Spark may echo the account limit. Keep distinct limits even on secondary buckets. */
export function codexSpendOwners(
  buckets: readonly { id: string; spend?: CodexAccountRateLimit["spend"] }[],
) {
  const groups = new Map<string, { owner: number; members: number[] }>();
  buckets.forEach(({ id, spend }, index) => {
    if (!spend) return;
    const key = JSON.stringify([spend.unit, spend.limit, spend.resetsAt]);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { owner: index, members: [index] });
    } else {
      group.members.push(index);
      if (id === "codex") group.owner = index;
    }
  });
  return new Map([...groups.values()].map(({ owner, members }) => [owner, members]));
}

export function codexSpendWindow({ id, spend }: CodexAccountRateLimit) {
  if (!spend) return undefined;
  const bucketIds = [id, ...(spend.bucketAliases ?? [])];
  const matchingIds = bucketIds.map((bucketId) => `${bucketId}:spend`);
  // Older stops identified the main bucket's monthly credit as a percentage.
  if (spend.unit === "credit" && bucketIds.includes("codex")) matchingIds.push("codex:individual");
  return {
    id: `${id}:spend`,
    matchingIds,
    label: spend.unit === "credit" ? "monthly credit" : "monthly spend",
    reached: spend.reached,
    resetsAt: resetDate(spend.resetsAt, "s"),
  };
}
