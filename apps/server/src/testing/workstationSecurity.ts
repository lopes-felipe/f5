/**
 * True on a developer's macOS workstation (outside CI). Gate tests with it when they create
 * executables and archive or run them, such as runtime-archive fixtures with a `#!/bin/sh`
 * launcher or a fake `node`. Endpoint security on managed Macs treats that as malware staging
 * and can terminate the whole app that started the test run. CI's macOS and Linux runners
 * still run these tests.
 */
export const SKIP_ON_MANAGED_WORKSTATION =
  process.platform === "darwin" && process.env.CI !== "true";
