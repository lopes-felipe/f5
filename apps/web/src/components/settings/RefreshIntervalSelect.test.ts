import { describe, expect, it } from "vitest";

import { formatRefreshInterval } from "./RefreshIntervalSelect";

describe("formatRefreshInterval", () => {
  it("names off, seconds, minutes and mixed intervals", () => {
    expect(formatRefreshInterval(0)).toBe("Off");
    expect(formatRefreshInterval(15)).toBe("15 seconds");
    expect(formatRefreshInterval(60)).toBe("1 minute");
    expect(formatRefreshInterval(180)).toBe("3 minutes");
    expect(formatRefreshInterval(90)).toBe("1 minute 30 seconds");
    expect(formatRefreshInterval(61)).toBe("1 minute 1 second");
  });
});
