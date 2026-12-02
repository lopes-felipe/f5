import * as FS from "node:fs/promises";
import * as Path from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  isSettingsTransferKeyAllowed,
  type ProfileSettingsTransfer,
  ServerSettings,
} from "@t3tools/contracts";
import { Exit, Schema } from "effect";

interface ProfileListing {
  readonly profiles: ReadonlyArray<{
    readonly id: string;
    readonly stateDir: string;
    readonly isActive: boolean;
  }>;
}

const SERVER_SETTING_FIELDS: Readonly<Record<string, Schema.Top>> = ServerSettings.fields;

async function readSettingsFile(path: string): Promise<string | null> {
  try {
    return await FS.readFile(path, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw cause;
  }
}

/**
 * Another profile's server settings for "Copy from profile": only transferable keys (no
 * secrets, machine paths, provider instances or per-project data) whose value decodes and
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
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch {
    throw new Error("That profile's settings file could not be read.");
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return { server: {} };
  }
  const defaults = DEFAULT_SERVER_SETTINGS as unknown as Readonly<Record<string, unknown>>;
  const server: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(document)) {
    const field = SERVER_SETTING_FIELDS[key];
    if (!field || !isSettingsTransferKeyAllowed(key)) continue;
    if (Exit.isFailure(Schema.decodeUnknownExit(field as Schema.Codec<unknown>)(value))) continue;
    if (JSON.stringify(value) === JSON.stringify(defaults[key])) continue;
    server[key] = value;
  }
  return { server };
}
