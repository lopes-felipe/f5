export function checkpointStagingTimeoutMs(platform: NodeJS.Platform) {
  return platform === "win32" ? 120_000 : 30_000;
}

export function checkpointCaptureTimeouts(platform: NodeJS.Platform) {
  const repositoryMs = checkpointStagingTimeoutMs(platform) + 15_000;
  return { repositoryMs, workspaceMs: Math.max(90_000, repositoryMs + 30_000) };
}
