/** Run from Terminal. The candidate and the OAuth copy live only for this run. */
import { spawn } from "node:child_process";
import { chmod, constants, copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AntigravityInstallation } from "../src/provider/AntigravityInstallation.ts";
import { parseAntigravityCliRelease } from "../src/provider/antigravityCliRelease.ts";
import {
  antigravityProfileDirectory,
  prepareAntigravityProfile,
} from "../src/provider/acp/AntigravityAcpSupport.ts";
import candidates from "./fixtures/antigravity/1.6.0.json" with { type: "json" };

const [source, instanceId, option] = process.argv.slice(2);
if (!source || !instanceId || (option && option !== "--prepare-only") || process.argv.length > 5)
  throw new Error("Expected <F5 state directory> <personal instance id> [--prepare-only]");
if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("This gate requires Apple Silicon macOS.");
if (process.env.F5_AGENT_PROCESS === "1" && !option)
  throw new Error("Run both live workflow checks in Terminal outside F5.");
const tuple = candidates.find(([target]) => target === "darwin-arm64")?.[1];
const manifest = parseAntigravityCliRelease(tuple, process.platform, process.arch);
if (
  typeof tuple !== "object" ||
  manifest?.version !== "1.6.0" ||
  !Number.isSafeInteger(tuple.archiveBytes) ||
  tuple.archiveBytes <= 0
)
  throw new Error("Missing verified darwin-arm64 candidate.");
const candidate = { ...manifest, archiveSizeUnknown: false, archiveBytes: tuple.archiveBytes };
const root = await realpath(await mkdtemp(join(tmpdir(), "f5-agy-certification-")));
const controller = new AbortController();
const stop = () => controller.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
  const environment = { HOME: root, PATH: process.env.PATH, TMPDIR: root };
  const relative = "antigravity-acp/antigravity-oauth-token";
  const original = join(antigravityProfileDirectory(resolve(source), instanceId), relative);
  if (!(await lstat(original)).isFile()) throw new Error("Expected a personal F5 sign-in file.");
  await new AntigravityInstallation(root, candidate, async () => candidate).install();
  const profile = antigravityProfileDirectory(root, instanceId);
  await mkdir(join(profile, "antigravity-acp"), { recursive: true, mode: 0o700 });
  const copy = join(profile, relative);
  controller.signal.throwIfAborted();
  await copyFile(original, copy, constants.COPYFILE_EXCL);
  await chmod(copy, 0o600);
  const prepared = await prepareAntigravityProfile({
    stateDir: root,
    instanceId,
    environment,
    useAiCredits: false,
  });
  if (prepared.executable.version !== candidate.version)
    throw new Error("Candidate was not selected through managed resolution.");
  console.info("Prepared isolated Antigravity", candidate.version);
  if (!option) {
    for (const mode of ["sandbox", "policy-only"]) {
      console.info("Running read-only workflow gate in", mode, "mode");
      controller.signal.throwIfAborted();
      const child = spawn(
        "node",
        [
          "node_modules/vitest/vitest.mjs",
          "run",
          "integration/antigravityReadOnlyWorkflow.live.test.ts",
          "--no-file-parallelism",
        ],
        {
          cwd: resolve(import.meta.dirname, ".."),
          stdio: "inherit",
          env: {
            ...environment,
            F5_ANTIGRAVITY_READ_ONLY_LIVE: "1",
            F5_ANTIGRAVITY_LIVE_STATE_DIR: root,
            F5_ANTIGRAVITY_LIVE_INSTANCE: instanceId,
            F5_ANTIGRAVITY_EXPECTED_VERSION: candidate.version,
            F5_ANTIGRAVITY_POLICY_ONLY: mode === "policy-only" ? "1" : "0",
          },
        },
      );
      const terminate = () => child.kill("SIGTERM");
      controller.signal.addEventListener("abort", terminate, { once: true });
      try {
        const status = await new Promise<number | null>((accept, reject) => {
          child.once("error", reject);
          child.once("close", accept);
        });
        if (status !== 0) process.exitCode = 1;
        if (status === null || controller.signal.aborted) break;
      } finally {
        controller.signal.removeEventListener("abort", terminate);
      }
    }
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (controller.signal.aborted) process.exitCode = 1;
}
