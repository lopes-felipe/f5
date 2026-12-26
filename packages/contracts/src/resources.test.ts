import { Schema } from "effect";
import { expect, it } from "vitest";
import { CaptureCpuProfileInput, ResourceUsageInput } from "./resources";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsPatch } from "./settings";

it("decodes versioned resource views and rejects unsupported profile durations", () => {
  expect(Schema.decodeUnknownSync(ResourceUsageInput)({ view: "summary" })).toEqual({
    view: "summary",
  });
  expect(() => Schema.decodeUnknownSync(CaptureCpuProfileInput)({ durationSeconds: 11 })).toThrow();
});

it("defaults to lower launch priority and leaves memory stopping off", () => {
  expect(DEFAULT_SERVER_SETTINGS).toMatchObject({
    agentProcessPriority: "below-normal",
    agentIdleStopMinutes: 30,
    agentMemoryStopGiB: null,
    resourceHistoryLogging: false,
  });
  const decode = Schema.decodeUnknownSync(ServerSettingsPatch);
  expect(decode({ agentIdleStopMinutes: null, agentMemoryStopGiB: 16 })).toEqual({
    agentIdleStopMinutes: null,
    agentMemoryStopGiB: 16,
  });
  expect(() => decode({ agentIdleStopMinutes: 4 })).toThrow();
  expect(() => decode({ agentMemoryStopGiB: 257 })).toThrow();
});
