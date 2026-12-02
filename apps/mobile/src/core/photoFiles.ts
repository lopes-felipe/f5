import {
  copyAsync,
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  makeDirectoryAsync,
  moveAsync,
  readDirectoryAsync,
} from "expo-file-system/legacy";
import { uuid } from "expo";

/**
 * Photo files the app keeps between screens: composer thumbnails and photos shared from other
 * apps. They live under `f5-replies`, which is excluded from backups and protected while the phone
 * is locked, and are deleted once used or after a week.
 */
const root = () => (documentDirectory ?? "") + "f5-replies/photos/";
export const PHOTO_FILE_MAX_AGE_MS = 7 * 86_400_000;

async function folder() {
  const path = root();
  if (!(await getInfoAsync(path)).exists) await makeDirectoryAsync(path, { intermediates: true });
  return path;
}

function destination(directory: string, source: string) {
  const extension = /\.(jpe?g|png|heic|gif|webp)$/i.exec(source)?.[0] ?? ".jpg";
  return directory + uuid.v4() + extension.toLowerCase();
}

/** Moves a file the app made (a thumbnail) into protected storage. */
export async function keepPhotoFile(uri: string) {
  const to = destination(await folder(), uri);
  await moveAsync({ from: uri, to });
  return to;
}

/** Copies a file the app doesn't own (a shared photo) into protected storage. */
export async function copyPhotoFile(uri: string) {
  const to = destination(await folder(), uri);
  await copyAsync({ from: uri, to });
  return to;
}

/** Deletes a kept photo. Files outside protected storage are left alone. */
export async function deletePhotoFile(uri: string | undefined) {
  if (!uri?.startsWith(root())) return;
  await deleteAsync(uri, { idempotent: true }).catch(() => {});
}

/** Removes kept photos older than a week; drafts that still show them fall back to an icon. */
export async function prunePhotoFiles(now = Date.now()) {
  try {
    const path = root();
    if (!(await getInfoAsync(path)).exists) return;
    for (const name of await readDirectoryAsync(path)) {
      const info = await getInfoAsync(path + name);
      if (info.exists && now - info.modificationTime * 1000 > PHOTO_FILE_MAX_AGE_MS)
        await deleteAsync(path + name, { idempotent: true });
    }
  } catch {
    // The next launch tries again.
  }
}
