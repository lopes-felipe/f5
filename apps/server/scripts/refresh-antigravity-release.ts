// Emit reviewable release tuples only after every target passes. Changing the pin
// also requires the live checks in docs/reviews/antigravity-1.6.0.md.
import { createHash } from "node:crypto";
import {
  ANTIGRAVITY_CLI_MANIFEST_BASE,
  antigravityCliTarget,
  parseAntigravityCliRelease,
} from "../src/provider/antigravityCliRelease.ts";
import type { AntigravityReleaseAsset } from "../src/provider/antigravityRelease.ts";

const version = process.argv[2] ?? "1.5.32";
if (process.argv.length > 3 || !["1.5.32", "1.6.0"].includes(version))
  throw new Error("Expected the frozen 1.5.32 release or the separately reviewed 1.6.0 candidate.");
const candidates: Array<[string, AntigravityReleaseAsset]> = [];
for (const platform of ["darwin", "linux", "win32"] as const) {
  for (const arch of ["arm64", "x64"] as const) {
    const target = antigravityCliTarget(platform, arch);
    const response = await fetch(`${ANTIGRAVITY_CLI_MANIFEST_BASE}/${target}.json`, {
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`${target} manifest returned HTTP ${response.status}`);
    const body = await response.text();
    if (body.length > 65536) throw new Error(`Oversized manifest for ${target}`);
    const asset = parseAntigravityCliRelease(JSON.parse(body), platform, arch);
    if (!asset || asset.version !== version)
      throw new Error(
        `Expected ${target} ${version}, got ${asset?.version ?? "an invalid manifest"}`,
      );
    candidates.push([`${platform}-${arch}`, asset]);
  }
}

const verified: Array<[string, AntigravityReleaseAsset]> = [];
for (const [target, asset] of candidates) {
  const response = await fetch(asset.url, {
    redirect: "error",
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok || !response.body) throw new Error(`Download failed for ${target}`);
  const hash = createHash("sha512");
  let archiveBytes = 0;
  const reader = response.body.getReader();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    archiveBytes += chunk.value.byteLength;
    if (archiveBytes > asset.archiveBytes) {
      await reader.cancel();
      throw new Error(`Oversized archive for ${target}`);
    }
    hash.update(chunk.value);
  }
  const length = response.headers.get("content-length");
  if (
    !archiveBytes ||
    (length !== null && Number(length) !== archiveBytes) ||
    hash.digest("hex") !== asset.sha512
  )
    throw new Error(`Size or SHA-512 mismatch for ${target}`);
  verified.push([
    target,
    {
      version,
      url: asset.url,
      sha512: asset.sha512,
      archiveBytes,
      format: asset.format,
      executable:
        asset.format === "executable"
          ? { name: asset.executable.name, bytes: archiveBytes }
          : asset.executable,
    },
  ]);
}
console.log(JSON.stringify(verified, null, 2));
