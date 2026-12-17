import {
  documentDirectory,
  getInfoAsync,
  makeDirectoryAsync,
  readAsStringAsync,
  writeAsStringAsync,
} from "expo-file-system/legacy";
import { create } from "zustand";

/**
 * A local record of a JavaScript crash: where it happened and the stack, never conversation text.
 * Reports stay on the phone unless shared from Diagnostics.
 */
export interface CrashReport {
  readonly id: string;
  readonly at: string;
  readonly fatal: boolean;
  readonly route: string;
  readonly name: string;
  readonly message: string;
  readonly stack: string;
  readonly appVersion: string;
  readonly hostVersion: string | null;
  /** The host connected when it happened; only that host may receive it. */
  readonly serverId?: string | null;
}

export const MAX_CRASH_REPORTS = 20;
const MESSAGE_LIMIT = 300;
const STACK_LIMIT = 4000;

/**
 * Error messages can quote what failed to parse or render, including conversation text. Quoted
 * spans and long runs are replaced, leaving the shape of the error.
 */
export function redactMessage(message: string) {
  return message
    .replace(/(["'`“‘])(?:(?!\1).){1,}?\1/gs, "$1…$1")
    .replace(/\S{60,}/g, "…")
    .slice(0, MESSAGE_LIMIT);
}

export function crashReportFrom(
  error: unknown,
  context: {
    fatal: boolean;
    route: string;
    appVersion: string;
    hostVersion: string | null;
    serverId?: string | null;
    now?: Date;
  },
): CrashReport {
  const failure = error instanceof Error ? error : new Error(String(error));
  const at = (context.now ?? new Date()).toISOString();
  return {
    id: at + ":" + Math.random().toString(36).slice(2, 8),
    at,
    fatal: context.fatal,
    route: context.route.slice(0, 200),
    name: failure.name.slice(0, 80),
    message: redactMessage(failure.message),
    stack: (failure.stack ?? "").slice(0, STACK_LIMIT),
    appVersion: context.appVersion,
    hostVersion: context.hostVersion,
    serverId: context.serverId ?? null,
  };
}

/** Newest first, capped. */
export function appendCrashReport(reports: readonly CrashReport[], report: CrashReport) {
  return [report, ...reports.filter((entry) => entry.id !== report.id)].slice(0, MAX_CRASH_REPORTS);
}

export function formatCrashReport(report: CrashReport) {
  return [
    `${report.fatal ? "Fatal" : "Caught"} ${report.name} at ${report.at}`,
    `Route ${report.route}`,
    `App ${report.appVersion}${report.hostVersion ? ` · Host ${report.hostVersion}` : ""}`,
    report.message,
    report.stack,
  ].join("\n");
}

const directory = () => (documentDirectory ?? "") + "f5-app/";
const file = () => directory() + "crashes.json";

export const useCrashReports = create<{ reports: readonly CrashReport[]; loaded: boolean }>(() => ({
  reports: [],
  loaded: false,
}));

let writes: Promise<unknown> = Promise.resolve();

export async function loadCrashReports() {
  try {
    if ((await getInfoAsync(file())).exists) {
      const raw = JSON.parse(await readAsStringAsync(file())) as unknown;
      if (Array.isArray(raw)) {
        const reports = raw.filter(
          (entry): entry is CrashReport =>
            typeof entry === "object" &&
            entry !== null &&
            typeof (entry as CrashReport).id === "string" &&
            typeof (entry as CrashReport).stack === "string",
        );
        useCrashReports.setState({ reports: reports.slice(0, MAX_CRASH_REPORTS), loaded: true });
        return;
      }
    }
  } catch {
    // An unreadable file starts a fresh list.
  }
  useCrashReports.setState({ loaded: true });
}

function persist(reports: readonly CrashReport[]) {
  const write = writes.then(async () => {
    if (!(await getInfoAsync(directory())).exists)
      await makeDirectoryAsync(directory(), { intermediates: true });
    await writeAsStringAsync(file(), JSON.stringify(reports));
  });
  writes = write.catch(() => {});
  return write;
}

export function recordCrash(report: CrashReport) {
  const reports = appendCrashReport(useCrashReports.getState().reports, report);
  useCrashReports.setState({ reports });
  return persist(reports);
}

export function clearCrashReports() {
  useCrashReports.setState({ reports: [] });
  return persist([]);
}
