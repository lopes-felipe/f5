/**
 * Generates the Claude in Chrome certification record from the bundled Claude CLI.
 *
 *   bun apps/server/scripts/generate-claude-chrome-descriptor.ts [--check] [--binary <path>]
 *     [--evidence docs/computer-certification/<id>.json [--reinstate]]
 *     [--withdraw <id> --reason <note>]
 *
 * Static facts come from the shipped executable; `toolNames`, `evidenceId` and
 * `evidenceCommit` are stamped only from a live report (run outside F5, on a clean commit)
 * whose versions match. Records are floors: a CLI whose descriptor equals the newest
 * record's is covered by it and adds nothing, so a Claude bump needs no new live run
 * unless its Chrome setup changed. `--check` fails on drift without writing. Never
 * launches the CLI. Bytecode-only builds require a matching registration probe
 * from capture-claude-chrome-bytecode.ts.
 */
import { execFileSync } from "node:child_process";
import { open, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readCodeSignature } from "@t3tools/shared/codeSignature";
import {
  recordForVersion,
  type ClaudeChromeRecord,
  type IntegrationEvidenceReport,
} from "@t3tools/shared/providerIntegrationCertification";
import {
  CLAUDE_CHROME_BROWSER_BUNDLE_IDS,
  CHUNK_MARKER,
  DescriptorAnchorError,
  extractClaudeChromeDescriptor,
  type DescriptorSource,
  type ExtractedClaudeChromeDescriptor,
} from "../src/provider/claudeChromeDescriptorExtraction";
import { verifiedBytecodeDescriptor } from "../src/provider/claudeChromeBytecode";
import {
  claudeRecordWithFloors,
  coveringClaudeChromeRecord,
  mergeIntegrationRecords,
} from "../src/provider/integrationRecordMerge";
import { resolveBundledClaudeExecutable } from "../src/provider/claudeSdkExecutable";

const root = resolve(import.meta.dirname, "../../..");
const outputPath = join(root, "packages/shared/src/certification/claude-chrome.generated.json");
const argument = (name: string) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};
const check = process.argv.includes("--check");
const platform = "darwin" as const;
const arch = argument("--arch") ?? "arm64";
const binary = await realpath(
  argument("--binary") ?? resolveBundledClaudeExecutable(platform, arch as NodeJS.Architecture),
);
const platformPackage = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
const sdkVersion = (
  JSON.parse(await readFile(join(dirname(binary), "package.json"), "utf8")) as { version: string }
).version;
const pinned = (
  JSON.parse(await readFile(join(root, "apps/server/package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  }
).dependencies["@anthropic-ai/claude-agent-sdk"];
if (sdkVersion !== pinned)
  throw new Error(
    `Bundled ${platformPackage} ${sdkVersion} does not match the pinned SDK ${pinned}.`,
  );

const existing = (
  JSON.parse(await readFile(outputPath, "utf8").catch(() => "[]")) as ClaudeChromeRecord[]
).map(claudeRecordWithFloors);
const handle = await open(binary, "r");
let descriptor: ExtractedClaudeChromeDescriptor & { observedToolNames?: ReadonlyArray<string> };
try {
  const size = (await handle.stat()).size;
  const source: DescriptorSource = {
    size,
    read: async (offset, length) => {
      const buffer = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      return buffer.subarray(0, bytesRead);
    },
  };
  descriptor = await extractClaudeChromeDescriptor(source).catch(async (error: unknown) => {
    if (
      !(error instanceof DescriptorAnchorError) ||
      error.problem !== "missing" ||
      error.anchor !== CHUNK_MARKER
    )
      throw error;
    const floor = recordForVersion(
      existing.filter((r) => r.platform === platform && r.arch === arch),
      sdkVersion,
    );
    if (!floor) throw error;
    const receipt = await readFile(
      join(
        import.meta.dirname,
        "fixtures",
        "claude-chrome",
        platform + "-" + arch + "-" + sdkVersion + ".json",
      ),
      "utf8",
    ).catch(() => {
      throw new Error(
        "Bytecode-only Claude build needs an isolated capture-claude-chrome-bytecode.ts run.",
        { cause: error },
      );
    });
    return verifiedBytecodeDescriptor(source, floor, sdkVersion, JSON.parse(receipt));
  });
} finally {
  await handle.close();
}
const signature = await readCodeSignature(binary);
const teamId = signature.ok ? signature.teamId : argument("--team");
if (!teamId) throw new Error("Could not read the Claude executable's signing team (pass --team).");

const browsers = descriptor.browsers.map((browser) => {
  const bundleId = CLAUDE_CHROME_BROWSER_BUNDLE_IDS[browser.id];
  if (!bundleId) throw new Error(`Unknown browser key ${browser.id}; add its bundle id.`);
  return { id: browser.id, bundleId, nativeMessagingPath: browser.nativeMessagingPath };
});
let record: ClaudeChromeRecord = {
  integration: "claude-chrome",
  id: `claude-chrome-${platform}-${arch}-${descriptor.cliVersion}`,
  platform,
  arch,
  versions: { sdkMin: sdkVersion, cliMin: descriptor.cliVersion },
  identity: {
    teamId,
    platformPackage,
    hostName: descriptor.hostName,
    hostDescription: descriptor.hostDescription,
    allowedOrigins: descriptor.allowedOrigins,
    wrapperPath: descriptor.wrapperPath,
    wrapperHeader: descriptor.wrapperHeader,
    nativeHostArgs: descriptor.nativeHostArgs,
    mcpServerName: descriptor.mcpServerName,
    mcpArgs: descriptor.mcpArgs,
  },
  browsers,
  profileIsolation: "isolated",
};

const evidencePath = argument("--evidence");
const evidence: IntegrationEvidenceReport | undefined = evidencePath
  ? JSON.parse(await readFile(resolve(evidencePath), "utf8"))
  : undefined;
if (
  evidence &&
  descriptor.observedToolNames &&
  JSON.stringify([...(evidence.toolNames ?? [])].sort()) !==
    JSON.stringify([...descriptor.observedToolNames].sort())
) {
  throw new Error("Live Claude Chrome tools differ from the isolated registration probe.");
}
// Retiring a record is explicit (`--withdraw <id> --reason <note>`), with its CHANGELOG note.
const withdrawId = argument("--withdraw");
const withdrawReason = argument("--reason");
if (withdrawId && !withdrawReason)
  throw new Error("--withdraw needs --reason, matching the CHANGELOG note.");
// Evidence always stamps the exercised floor; otherwise an unchanged descriptor is covered,
// judged after this run's withdrawal so the message names the record now in force.
const covering = evidencePath
  ? undefined
  : coveringClaudeChromeRecord(
      existing.map((entry) =>
        entry.id === withdrawId ? { ...entry, withdrawn: withdrawReason! } : entry,
      ),
      record,
      descriptor.observedToolNames,
    );
const next = mergeIntegrationRecords({
  existing,
  ...(covering ? {} : { record }),
  ...(evidence ? { report: evidence } : {}),
  reinstate: process.argv.includes("--reinstate"),
  ...(withdrawId ? { withdraw: { id: withdrawId, reason: withdrawReason! } } : {}),
});
record = next.find((entry) => entry.id === (covering ?? record).id)!;
const coverage = !covering
  ? undefined
  : record.withdrawn
    ? `CLI ${descriptor.cliVersion} falls under withdrawn ${record.id} (floor ${record.versions.sdkMin}): Claude in Chrome stays off for it until new evidence is stamped`
    : `CLI ${descriptor.cliVersion} is covered by ${record.id} (floor ${record.versions.sdkMin})`;
if (withdrawId) console.log(`Withdrew ${withdrawId}.`);
const current = await readFile(outputPath, "utf8").catch(() => "");
// Compared as data: the repository formatter owns the file's layout.
const canonical = (text: string) => {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return undefined;
  }
};
if (check) {
  if (canonical(current) !== JSON.stringify(next)) {
    console.error("Claude Chrome descriptor drifted from the bundled CLI. Regenerate it:");
    console.error("  bun apps/server/scripts/generate-claude-chrome-descriptor.ts");
    process.exitCode = 1;
  } else console.log(coverage ?? `Claude Chrome descriptor matches CLI ${descriptor.cliVersion}.`);
} else {
  await writeFile(outputPath, `${JSON.stringify(next, null, 2)}\n`);
  // Leave the file as `bun fmt` would, so `fmt:check` stays clean.
  execFileSync(process.execPath, [join(root, "node_modules/oxfmt/bin/oxfmt"), outputPath], {
    cwd: root,
    stdio: "ignore",
  });
  console.log(
    coverage ??
      `Wrote ${record.id}${record.evidenceId ? ` (evidence ${record.evidenceId})` : " (uncertified)"}.`,
  );
}
