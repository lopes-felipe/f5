import * as FS from "node:fs/promises";
import * as Path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  DEFAULT_SERVER_SETTINGS,
  isSettingsTransferKeyAllowed,
  type ProfileSettingsTransfer,
  ServerSettings,
  SETTINGS_TRANSFER_SERVER_KEYS,
} from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { Exit, Schema } from "effect";

interface ProfileListing {
  readonly profiles: ReadonlyArray<{
    readonly id: string;
    readonly stateDir: string;
    readonly isActive: boolean;
  }>;
}

const SERVER_SETTING_FIELDS: Readonly<Record<string, Schema.Top>> = ServerSettings.fields;
// The same lenient parser the settings service uses: comments and trailing commas are fine.
const decodeSettingsDocument = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));

async function readSettingsFile(path: string): Promise<string | null> {
  try {
    return await FS.readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/**
 * Another profile's server settings for "Copy from profile": only the explicitly
 * transferable keys (never secrets, machine paths, provider instances or per-project data) whose value decodes and
 * differs from the default. Refuses the active profile and unknown ids.
 */
export async function readProfileSettingsTransfer(input: {
  readonly list: (activeProfileId: string) => Promise<ProfileListing>;
  readonly activeProfileId: string;
  readonly profileId: string;
}): Promise<ProfileSettingsTransfer> {
  const { profiles } = await input.list(input.activeProfileId);
  const profile = profiles.find((candidate) => candidate.id === input.profileId);
  if (!profile) throw new Error("That profile no longer exists.");
  if (profile.isActive || profile.id === input.activeProfileId) {
    throw new Error("Choose another profile: this is the profile you are using.");
  }
  const raw = await readSettingsFile(Path.join(profile.stateDir, "settings.json"));
  if (raw === null) return { server: {} };
  const parsed = decodeSettingsDocument(raw);
  if (Exit.isFailure(parsed)) throw new Error("That profile's settings file could not be read.");
  const document = parsed.value;
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return { server: {} };
  }
  const defaults = DEFAULT_SERVER_SETTINGS as unknown as Readonly<Record<string, unknown>>;
  const server: Record<string, unknown> = {};
  for (const key of SETTINGS_TRANSFER_SERVER_KEYS) {
    // The allowlist is the boundary; the deny list and name pattern are a second check.
    if (!Object.hasOwn(document, key) || !isSettingsTransferKeyAllowed(key)) continue;
    const field = Object.hasOwn(SERVER_SETTING_FIELDS, key)
      ? SERVER_SETTING_FIELDS[key]
      : undefined;
    if (!field) continue;
    const decoded = Schema.decodeUnknownExit(field as Schema.Codec<unknown>)(
      (document as Record<string, unknown>)[key],
    );
    // Send the decoded value, so fields the schema does not know never leave this profile.
    if (Exit.isFailure(decoded) || isDeepStrictEqual(decoded.value, defaults[key])) continue;
    server[key] = decoded.value;
  }
  return { server };
}
