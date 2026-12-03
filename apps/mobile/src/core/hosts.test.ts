import { expect, it } from "vitest";
import { hostsFull, MAX_HOSTS, withActiveHost, withoutHost } from "./hosts";
import type { PairedServer } from "./pairing";

const host = (serverId: string, deviceId = serverId + "-phone") =>
  ({ serverId, deviceId }) as PairedServer;

it("puts the active host first and replaces an older pairing of the same host", () => {
  const a = host("a");
  const b = host("b");
  expect(withActiveHost([a, b], b)).toEqual([b, a]);
  const repaired = host("a", "new-phone");
  expect(withActiveHost([b, a], repaired)).toEqual([repaired, b]);
  expect(withoutHost([a, b], "a")).toEqual([b]);
});

it("keeps at most five hosts and reports when a new one has no slot", () => {
  const hosts = Array.from({ length: MAX_HOSTS }, (_, index) => host("h" + index));
  expect(hostsFull(hosts, "new")).toBe(true);
  expect(hostsFull(hosts, "h2")).toBe(false);
  expect(withActiveHost(hosts, host("new"))).toHaveLength(MAX_HOSTS);
});
