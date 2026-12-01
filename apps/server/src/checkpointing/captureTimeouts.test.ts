import { expect, it } from "vitest";
import { checkpointCaptureTimeouts, checkpointStagingTimeoutMs } from "./captureTimeouts.ts";

it.each(["darwin", "linux", "win32"] as const)(
  "leaves room for platform staging and the rest of the checkpoint on %s",
  (platform) => {
    const timeouts = checkpointCaptureTimeouts(platform);
    expect(timeouts.repositoryMs).toBeGreaterThan(checkpointStagingTimeoutMs(platform));
    expect(timeouts.workspaceMs).toBeGreaterThan(timeouts.repositoryMs);
  },
);
