import { basename } from "node:path";
import { SECRET_STORE_KEY_FILE } from "./auth/secretStoreKey.ts";
import { MOBILE_APNS_KEY_SECRET, MOBILE_ID_SECRET } from "./mobileAccess/apnsClient.ts";

export const BACKUP_EXCLUDED_SECRET_FILES = [
  SECRET_STORE_KEY_FILE,
  MOBILE_APNS_KEY_SECRET,
  MOBILE_ID_SECRET,
].map((name) => name + ".bin");

export function isExcludedBackupSecret(file: string): boolean {
  return BACKUP_EXCLUDED_SECRET_FILES.includes(basename(file).toLowerCase());
}
