// Setup file added by `ciTestReports()` in CI and burn-in runs. Gives quarantined tests
// extra attempts.
// Vitest reads each test's `retry` when the test starts, after the file's `beforeAll`
// hooks, so raising it here works in Node and browser runs alike (browser mode does
// not support a custom runner).
import { beforeAll, inject } from "vitest";
import {
  activeQuarantine,
  isQuarantined,
  raiseRetry,
  repoRelative,
  type TestRetry,
  utcDay,
} from "./ci-quarantine.ts";

declare module "vitest" {
  export interface ProvidedContext {
    f5Quarantine: unknown;
    f5RepoRoot: string;
  }
}

interface Task {
  type: string;
  name: string;
  retry?: TestRetry;
  tasks?: Task[];
}

const entries = activeQuarantine(inject("f5Quarantine"), utcDay(new Date()));
const root = inject("f5RepoRoot");

if (entries.length)
  // Vitest 4 passes fixtures first (they must be destructured) and the file suite last.
  // oxlint-disable-next-line no-empty-pattern
  beforeAll(({}, file) => {
    const filepath = repoRelative((file as unknown as { filepath: string }).filepath, root);
    const visit = (tasks: readonly Task[], prefix: string) => {
      for (const task of tasks) {
        const fullName = prefix ? `${prefix} > ${task.name}` : task.name;
        if (task.tasks) visit(task.tasks, fullName);
        else if (task.type === "test" && isQuarantined(entries, filepath, fullName))
          task.retry = raiseRetry(task.retry);
      }
    };
    visit((file as unknown as { tasks: Task[] }).tasks, "");
  });
