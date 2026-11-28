import {
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  makeDirectoryAsync,
  readAsStringAsync,
  writeAsStringAsync,
} from "expo-file-system/legacy";
import { uuid } from "expo";
import { Schema } from "effect";
import { emptyDraft, ReplyDraft } from "./send";

const retired = new Set<string>();
let writes: Promise<unknown> = Promise.resolve();
const decodeDraft = Schema.decodeUnknownSync(ReplyDraft);

function directory(deviceId: string) {
  if (!documentDirectory) throw new Error("Draft storage unavailable");
  return documentDirectory + "f5-replies/" + uuid.v5(deviceId, uuid.namespace.oid) + "/";
}

function file(deviceId: string, threadId: string) {
  return directory(deviceId) + uuid.v5(threadId, uuid.namespace.oid) + ".json";
}

function serialize<T>(operation: () => Promise<T>) {
  const next = writes.then(operation);
  writes = next.catch(() => {});
  return next;
}

async function read(path: string) {
  if (!(await getInfoAsync(path)).exists) return emptyDraft;
  return decodeDraft(JSON.parse(await readAsStringAsync(path)));
}

export function readReplyDraft(deviceId: string, threadId: string) {
  return serialize(async () => {
    if (retired.has(deviceId)) return emptyDraft;
    return read(file(deviceId, threadId));
  });
}

export function writeReplyDraft(
  deviceId: string,
  threadId: string,
  draft: ReplyDraft,
  expectedSubmissionId: string | null,
) {
  return serialize(async () => {
    if (retired.has(deviceId)) throw new Error("Pairing ended");
    const path = file(deviceId, threadId);
    const current = await read(path);
    if ((current.pending?.submissionId ?? null) !== expectedSubmissionId)
      throw new Error("The saved reply changed");
    if (!draft.text && !draft.pending) {
      await deleteAsync(path, { idempotent: true });
      return;
    }
    const folder = directory(deviceId);
    if (!(await getInfoAsync(folder)).exists)
      await makeDirectoryAsync(folder, { intermediates: true });
    // The iOS filesystem module replaces the file atomically.
    await writeAsStringAsync(path, JSON.stringify(draft));
  });
}

export function clearReplyDrafts(deviceId: string) {
  retired.add(deviceId);
  return serialize(() => deleteAsync(directory(deviceId), { idempotent: true }));
}
