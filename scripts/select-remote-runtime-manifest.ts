import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  parseRelease,
  REMOTE_RUNTIME_PINS_FILE,
  selectArtifact,
  versionToken,
} from "@t3tools/shared/cliRelease";

const [directory, releaseVersion] = process.argv.slice(2);
const version = versionToken(releaseVersion);
if (!directory || !process.env.GITHUB_ENV)
  throw new Error("Missing remote runtime manifest directory.");
const attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const entries = readdirSync(directory);
const artifacts = (["linux-arm64", "linux-x64"] as const).map((target) => {
  const prefix = "remote-runtime-" + target + "-attempt-";
  const choices = entries
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length))
    .filter((suffix) => /^[1-9]\d*$/u.test(suffix))
    .map(Number)
    .filter((number) => Number.isInteger(number) && number > 0 && number <= attempt);
  if (!choices.length) throw new Error("Missing runtime manifest for " + target);
  const file = join(
    directory,
    prefix + Math.max(...choices),
    "f5-" + version + "-" + target + ".json",
  );
  const manifest = parseRelease(JSON.parse(readFileSync(file, "utf8")));
  if (manifest.version !== version) throw new Error("The runtime manifest version differs.");
  return selectArtifact(manifest, target);
});
const output = resolve(directory, REMOTE_RUNTIME_PINS_FILE);
writeFileSync(output, JSON.stringify({ schemaVersion: 1, version, artifacts }) + "\n");
appendFileSync(process.env.GITHUB_ENV, "F5_REMOTE_RUNTIME_MANIFEST=" + output + "\n");
