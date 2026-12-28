import { createHash } from "node:crypto";
import type { ClaudeChromeRecord } from "@t3tools/shared/providerIntegrationCertification";
import type {
  DescriptorSource,
  ExtractedClaudeChromeDescriptor,
} from "./claudeChromeDescriptorExtraction";

// Bytecode-only releases have no source anchors. Bind the isolated registration
// probe to the executable and the identity and tool inventory it checked.
export async function chromeProbeBinding(source: DescriptorSource, record: ClaudeChromeRecord) {
  const hash = createHash("sha256");
  for (let offset = 0; offset < source.size; ) {
    const bytes = await source.read(offset, Math.min(4 * 1024 * 1024, source.size - offset));
    if (!bytes.length) throw new Error("Short read while checking the Claude executable.");
    hash.update(bytes);
    offset += bytes.length;
  }
  return {
    binarySha256: hash.digest("hex"),
    descriptorSha256: createHash("sha256")
      .update(
        JSON.stringify([
          record.platform,
          record.arch,
          record.identity,
          record.browsers,
          record.profileIsolation,
          record.toolNames,
        ]),
      )
      .digest("hex"),
  };
}

export async function verifiedBytecodeDescriptor(
  source: DescriptorSource,
  record: ClaudeChromeRecord,
  sdkVersion: string,
  receipt: {
    sdkVersion: string;
    cliVersion: string;
    binarySha256: string;
    descriptorSha256: string;
    toolNames?: ReadonlyArray<string>;
  },
): Promise<ExtractedClaudeChromeDescriptor & { observedToolNames?: ReadonlyArray<string> }> {
  if (
    !receipt ||
    typeof receipt !== "object" ||
    receipt.sdkVersion !== sdkVersion ||
    !/^\d+\.\d+\.\d+$/.test(receipt.cliVersion) ||
    (receipt.toolNames !== undefined &&
      (!Array.isArray(receipt.toolNames) ||
        receipt.toolNames.length === 0 ||
        !receipt.toolNames.every((name) => typeof name === "string" && name.length > 0) ||
        new Set(receipt.toolNames).size !== receipt.toolNames.length))
  )
    throw new Error("Claude Chrome registration probe does not match this build and descriptor.");
  const binding = await chromeProbeBinding(
    source,
    receipt.toolNames ? { ...record, toolNames: receipt.toolNames } : record,
  );
  if (
    receipt.binarySha256 !== binding.binarySha256 ||
    receipt.descriptorSha256 !== binding.descriptorSha256
  )
    throw new Error("Claude Chrome registration probe does not match this build and descriptor.");
  return {
    ...record.identity,
    cliVersion: receipt.cliVersion,
    browsers: record.browsers.map((browser) => ({ ...browser, name: browser.id })),
    ...(receipt.toolNames ? { observedToolNames: receipt.toolNames } : {}),
  };
}
