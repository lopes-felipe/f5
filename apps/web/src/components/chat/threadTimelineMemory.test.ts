import { describe, expect, it } from "vitest";
import type { TimelineEntry } from "../../session-logic";
import { createThreadTimelineMemory } from "./threadTimelineMemory";

const timeline: readonly TimelineEntry[] = [
  {
    kind: "message",
    id: "message",
    createdAt: "",
    message: { role: "assistant" } as Extract<TimelineEntry, { kind: "message" }>["message"],
  },
];

describe("thread timeline memory", () => {
  it("enforces its byte budget and drops deleted or reset timelines", () => {
    const memory = createThreadTimelineMemory(JSON.stringify(timeline[0]).length * 2);
    memory.remember("evicted", timeline);
    memory.remember("current", timeline);
    expect(memory.resolve("evicted", true, [])).toEqual([]);
    expect(memory.resolve("current", true, [])).toBe(timeline);
    memory.prune((key) => key !== "current");
    expect(memory.resolve("current", true, [])).toEqual([]);
    memory.remember("current", timeline);
    memory.clear();
    expect(memory.resolve("current", true, [])).toEqual([]);
  });
  it("uses the destination's last timeline until its new entries arrive", () => {
    const memory = createThreadTimelineMemory();
    memory.remember("first", timeline);
    expect(memory.resolve("first", true, [])).toBe(timeline);
    expect(memory.resolve("second", true, [])).toEqual([]);
    expect(memory.resolve("first", false, [])).toEqual([]);
    const freshTimeline = [...timeline];
    expect(memory.resolve("first", true, freshTimeline)).toBe(freshTimeline);
  });

  it("remembers at most sixteen timelines and evicts the least recently painted", () => {
    const memory = createThreadTimelineMemory();
    memory.remember("revisited", timeline);
    memory.remember("oldest", timeline);
    for (let i = 0; i < 14; i++) memory.remember(String(i), timeline);
    memory.remember("revisited", timeline);
    memory.remember("new", timeline);
    expect(memory.resolve("oldest", true, [])).toEqual([]);
    expect(memory.resolve("revisited", true, [])).toBe(timeline);
  });

  it("keeps the last durable timeline while an image uses a temporary preview", () => {
    const memory = createThreadTimelineMemory();
    const message = {
      role: "user",
      attachments: [{ type: "image", previewUrl: "blob:upload" }],
    } as Extract<TimelineEntry, { kind: "message" }>["message"];
    memory.remember("thread", timeline);
    memory.remember("thread", [{ kind: "message", id: "upload", createdAt: "", message }]);
    expect(memory.resolve("thread", true, [])).toBe(timeline);
    memory.remember("thread", []);
    expect(memory.resolve("thread", true, [])).toEqual([]);
  });
});
