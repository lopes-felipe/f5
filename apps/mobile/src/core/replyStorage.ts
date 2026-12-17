import {
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  makeDirectoryAsync,
  readDirectoryAsync,
  readAsStringAsync,
  writeAsStringAsync,
} from "expo-file-system/legacy";
import { uuid } from "expo";
import { Schema } from "effect";
import { emptyDraft, ReplyDraft } from "./send";

const retired = new Set<string>();
let writes: Promise<unknown> = Promise.resolve();
const decodeDraft = Schema.decodeUnknownSync(ReplyDraft);
const decodeText = Schema.decodeUnknownOption(Schema.Struct({ text: Schema.String }));
const decodeVisits = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));
async function readVisits(deviceId: string): Promise<Record<string, string>> {
  const path = directory(deviceId) + "visits.json";
  if (retired.has(deviceId) || !(await getInfoAsync(path)).exists) return {};
  const contents = await readAsStringAsync(path);
  try {
    return decodeVisits(JSON.parse(contents));
  } catch {
    return {};
  }
}

export const readThreadVisits = (deviceId: string) => serialize(() => readVisits(deviceId));

export function recordThreadVisit(deviceId: string, threadId: string, at: string) {
  return serialize(async () => {
    if (retired.has(deviceId) || !(await getInfoAsync(root() + ".backup-excluded")).exists) return;
    const visits = await readVisits(deviceId);
    const next = Object.fromEntries(
      [[threadId, at], ...Object.entries(visits).filter(([id]) => id !== threadId)].slice(0, 501),
    );
    if (visits[""] !== undefined && threadId !== "") next[""] = visits[""];
    const folder = directory(deviceId);
    if (!(await getInfoAsync(folder)).exists)
      await makeDirectoryAsync(folder, { intermediates: true });
    await writeAsStringAsync(folder + "visits.json", JSON.stringify(next));
  });
}

function root() {
  if (!documentDirectory) throw new Error("Draft storage unavailable");
  return documentDirectory + "f5-replies/";
}

function directoryName(deviceId: string) {
  return uuid.v5(deviceId, uuid.namespace.oid);
}

function directory(deviceId: string) {
  return root() + directoryName(deviceId) + "/";
}

function file(deviceId: string, threadId: string) {
  return directory(deviceId) + uuid.v5(threadId, uuid.namespace.oid) + ".json";
}

function serialize<T>(operation: () => Promise<T>) {
  const next = writes.then(operation);
  writes = next.catch(() => {});
  return next;
}

async function read(path: string): Promise<ReplyDraft> {
  if (!(await getInfoAsync(path)).exists) return emptyDraft;
  const contents = await readAsStringAsync(path);
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
    return decodeDraft(raw);
  } catch {
    const recovered = decodeText(raw);
    return recovered._tag === "Some" ? recovered.value : emptyDraft;
  }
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
  expected: ReplyDraft,
) {
  return serialize(async () => {
    if (retired.has(deviceId)) throw new Error("Pairing ended");
    const path = file(deviceId, threadId);
    const current = await read(path);
    if (
      current.text !== expected.text ||
      current.newConversation?.submissionId !== expected.newConversation?.submissionId ||
      JSON.stringify(current.images ?? []) !== JSON.stringify(expected.images ?? []) ||
      current.pending?.submissionId !== expected.pending?.submissionId
    )
      throw new ReplyDraftChanged();
    if (!draft.text && !draft.pending && !draft.images?.length && !draft.newConversation) {
      await deleteAsync(path, { idempotent: true });
      return;
    }
    if (!(await getInfoAsync(root() + ".backup-excluded")).exists)
      throw new Error("Draft backup exclusion unavailable");
    const folder = directory(deviceId);
    if (!(await getInfoAsync(folder)).exists)
      await makeDirectoryAsync(folder, { intermediates: true });
    // The iOS filesystem module replaces the file atomically.
    await writeAsStringAsync(path, JSON.stringify(draft));
  });
}

export class ReplyDraftChanged extends Error {}

export function clearReplyDrafts(deviceId: string) {
  retired.add(deviceId);
  return serialize(() => deleteAsync(directory(deviceId), { idempotent: true }));
}

/** Deletes drafts that belong to none of the paired hosts' devices. */
export function pruneReplyDrafts(deviceIds: readonly string[]) {
  return serialize(async () => {
    const folder = root();
    if (!(await getInfoAsync(folder)).exists) return;
    const kept = new Set(deviceIds.map(directoryName));
    for (const entry of await readDirectoryAsync(folder)) {
      if (!kept.has(entry) && /^[a-f0-9-]{36}$/i.test(entry))
        await deleteAsync(folder + entry, { idempotent: true });
    }
  });
}
