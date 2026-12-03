import { expect, it } from "vitest";
import fixtures from "../../../../../packages/contracts/src/mobile/fixtures/v1/wire.json";
import type { Thread } from "../threads/status";
import { groupConversations, matchesFilter, matchesQuery } from "./browse";

const base = fixtures.methods.getThreadShells.response.threads[0] as Thread;
const now = Date.parse("2026-12-01T12:00:00Z");
const make = (id: string, change: Partial<Thread> = {}) =>
  ({ ...base, id, title: id, ...change }) as Thread;

it("filters by lifecycle", () => {
  expect(matchesFilter(make("a"), "active", now)).toBe(true);
  expect(matchesFilter(make("a", { settledAt: "x" }), "settled", now)).toBe(true);
  expect(matchesFilter(make("a", { snoozedUntil: "2026-12-02T00:00:00Z" }), "snoozed", now)).toBe(
    true,
  );
  expect(matchesFilter(make("a", { snoozedUntil: "2026-11-01T00:00:00Z" }), "active", now)).toBe(
    true,
  );
  expect(matchesFilter(make("a", { archivedAt: "x" }), "active", now)).toBe(false);
  expect(matchesFilter(make("a", { isSideChat: true }), "active", now)).toBe(false);
});

it("searches title, project and branch without case or accents", () => {
  const thread = make("Résumé parser", { branch: "f5/fix/parse" });
  expect(matchesQuery(thread, "Docs", "resume")).toBe(true);
  expect(matchesQuery(thread, "Docs", "docs PARSE")).toBe(true);
  expect(matchesQuery(thread, "Docs", "missing")).toBe(false);
});

it("groups by project with unassigned threads last and keeps collapsed counts", () => {
  const shell = {
    snapshotSequence: 1,
    backendIncarnation: "i",
    projects: [
      { id: "p1", name: "Web" },
      { id: "p2", name: "Server" },
    ],
    threads: [],
  };
  const threads = [
    make("loose", { projectId: null, latestActivityAt: "2026-12-01T11:59:00Z" }),
    make("web-old", { projectId: "p1", latestActivityAt: "2026-11-01T00:00:00Z" }),
    make("server", { projectId: "p2", latestActivityAt: "2026-12-01T11:00:00Z" }),
    make("web-new", { projectId: "p1", latestActivityAt: "2026-12-01T10:00:00Z" }),
  ];
  const groups = groupConversations(shell, threads, {
    filter: "active",
    query: "",
    visits: null,
    now,
    collapsed: new Set(["p1"]),
  });
  expect(groups.map((group) => [group.title, group.total, group.data.length])).toEqual([
    ["Server", 1, 1],
    ["Web", 2, 0],
    ["No project", 1, 1],
  ]);
});
