// @effect-diagnostics nodeBuiltinImport:off
// Checks for an existing upload (--check-upload) or distributes an uploaded build to the
// internal TestFlight group and writes the distribution receipt. Node built-ins only.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { APP_BUNDLE_ID } from "../packages/shared/src/appIdentity.ts";
import {
  createAscClient,
  distributeBuild,
  findAppId,
  findBuild,
  REJECTED_BUILD_HELP,
  REJECTED_PROCESSING_STATES,
  type BuildRef,
} from "./lib/app-store-connect.ts";

const required = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};
const output = (lines: Record<string, string>) => {
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(lines)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
};
const summary = (markdown: string) => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
};
const table = (rows: [string, string][]) =>
  [
    "| | |",
    "|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${v.replaceAll("|", "\\|")} |`),
    "",
  ].join("\n");

const bundleId = `${APP_BUNDLE_ID}.mobile`;
const client = createAscClient({
  keyId: required("ASC_KEY_ID"),
  issuerId: required("ASC_ISSUER_ID"),
  privateKey: required("ASC_KEY_P8"),
});
const buildNumber = Number(required("BUILD_NUMBER"));
if (!Number.isSafeInteger(buildNumber) || buildNumber < 1) throw new Error("Invalid BUILD_NUMBER");
const version = required("VERSION");

async function checkUpload(): Promise<void> {
  const ref: BuildRef = { appId: await findAppId(client, bundleId), version, buildNumber };
  const build = await findBuild(client, ref);
  // A rejected build keeps its number; reusing it would fail, and rebuilding with it is refused.
  if (build && REJECTED_PROCESSING_STATES.has(build.processingState))
    throw new Error(
      `Build ${version} (${buildNumber}) was rejected by Apple (${build.processingState}); ${REJECTED_BUILD_HELP}`,
    );
  console.log(
    build
      ? `Build ${version} (${buildNumber}) already exists as ${build.id} (${build.processingState}); skipping the upload`
      : `Build ${version} (${buildNumber}) is not in App Store Connect yet`,
  );
  output({ exists: build ? "true" : "false" });
}

async function distribute(): Promise<void> {
  const tag = required("TAG");
  const sha = required("SHA");
  const groupId = required("ASC_BETA_GROUP_ID");
  const rows: [string, string][] = [
    ["Host beta", `${tag} (\`${sha.slice(0, 12)}\`)`],
    ["iOS version", `${version} (${buildNumber})`],
  ];
  try {
    const appId = await findAppId(client, bundleId);
    const result = await distributeBuild(client, {
      appId,
      version,
      buildNumber,
      groupId,
      whatsNew: `Host ${tag} (${sha.slice(0, 7)})`,
    });
    rows.push(
      ["App Store Connect build", result.build.id],
      ["Processing", result.build.processingState],
      ["Group", `${result.group.name} (${result.group.id})`],
      ["Distribution", `**${result.assignment}**, membership verified`],
      ["Internal state", result.internalBuildState],
      ["What to Test", result.whatToTest],
    );
    summary(["## TestFlight distribution", "", table(rows)].join("\n"));
    const receiptPath = process.env.RECEIPT_PATH || "testflight-receipt/receipt.json";
    mkdirSync(dirname(receiptPath), { recursive: true });
    writeFileSync(
      receiptPath,
      JSON.stringify(
        {
          tag,
          sha,
          version,
          buildNumber,
          runId: Number(process.env.GITHUB_RUN_ID) || null,
          buildId: result.build.id,
          groupId: result.group.id,
          assignment: result.assignment,
          internalBuildState: result.internalBuildState,
          whatToTest: result.whatToTest,
          distributedAt: new Date(client.runtime.now()).toISOString(),
        },
        null,
        2,
      ) + "\n",
    );
    output({ build_id: result.build.id });
    console.log(
      `Build ${version} (${buildNumber}) is in ${result.group.name} (${result.assignment})`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    rows.push(["Distribution", `**failed**: ${message}`]);
    summary(
      [
        "## TestFlight distribution",
        "",
        table(rows),
        "Rerun the failed `distribute` job; it reuses the uploaded build.",
        "",
      ].join("\n"),
    );
    throw error;
  }
}

await (process.argv.includes("--check-upload") ? checkUpload() : distribute());
