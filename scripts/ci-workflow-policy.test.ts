import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { inventories } from "./ci-test-summary.ts";
import { TEST_STEPS } from "./rerun-unassigned-ci.ts";

interface Job {
  name?: string;
  env?: Record<string, string>;
  environment?: string;
  needs?: string[];
  if?: string;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
  concurrency?: unknown;
  permissions?: Record<string, string>;
  strategy?: { matrix?: unknown; "fail-fast"?: boolean };
  steps?: {
    id?: string;
    uses?: string;
    if?: string;
    name?: string;
    run?: string;
    env?: Record<string, string>;
    with?: Record<string, string>;
  }[];
}
const workflow = parse(
  readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
) as { jobs: Record<string, Job>; permissions: Record<string, string> };

export function assertWorkflowPolicy(jobs: Record<string, Job>) {
  const gated = Object.keys(jobs).filter((id) => !["ci-result", "main-status"].includes(id));
  expect([...(jobs["ci-result"]?.needs ?? [])].sort()).toEqual(gated.sort());
  expect(jobs["ci-result"]?.if).toBe("always()");
  for (const id of gated) expect(jobs[id]?.["continue-on-error"], id).toBeUndefined();
  for (const [id, job] of Object.entries(jobs)) {
    expect(job["timeout-minutes"], id).toBeGreaterThan(0);
    if (job.strategy?.matrix) expect(job.strategy["fail-fast"], id).toBe(false);
  }
}

describe("CI workflow policy", () => {
  it("runs browser CI with bundled browsers matching the installed Playwright version", () => {
    const job = workflow.jobs.browser!;
    const requireWeb = createRequire(new URL("../apps/web/package.json", import.meta.url));
    const version = requireWeb("playwright/package.json").version;
    expect(job.env?.PLAYWRIGHT_IMAGE).toMatch(
      new RegExp(
        "^mcr\\.microsoft\\.com/playwright:v" +
          version.replaceAll(".", "\\.") +
          "-noble@sha256:[a-f0-9]{64}$",
      ),
    );
    expect(job.steps?.some((step) => step.run?.includes("test:browser:install"))).toBe(false);
    const command = job.steps?.find((step) => step.name === "Browser tests")?.run;
    expect(command).toContain("docker run");
    expect(command).toContain("source=$(command -v node),target=/usr/local/bin/node,readonly");
    expect(command).toContain("--env F5_CI_REPORT_DIR");
  });

  it("keeps push runs per SHA and delegates queue cleanup to an isolated workflow", () => {
    const ci = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
    expect(ci.concurrency).toEqual({
      group:
        "ci-${{ github.event_name }}-${{ github.event_name == 'pull_request' && github.ref || github.sha }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
    const cleanup = readWorkflow("ci-supersede.yml");
    expect(cleanup.on).toEqual({
      workflow_run: { workflows: ["CI"], types: ["requested"], branches: ["main"] },
      // Partly started runs become supersedable without raising a CI event.
      schedule: [{ cron: "4,14,24,34,44,54 * * * *" }],
      workflow_dispatch: null,
    });
    expect(cleanup.permissions).toEqual({ contents: "read" });
    expect(cleanup.concurrency).toEqual({
      group: "ci-queue-cleanup",
      "cancel-in-progress": false,
    });
    const job = cleanup.jobs.supersede!;
    expect(job.permissions).toEqual({ contents: "read", actions: "write" });
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.if).toContain("workflow_run.event == 'push'");
    expect(job.if).toContain("workflow_run.path == '.github/workflows/ci.yml'");
    expect(job.if).toContain("workflow_run.head_repository.full_name == github.repository");
    const checkout = job.steps!.find((step) => step.uses?.startsWith("actions/checkout@")) as {
      with: Record<string, unknown>;
    };
    expect(checkout.with).toMatchObject({ ref: "main", "persist-credentials": false });
    expect(job.steps!.some((step) => step.run === "node scripts/supersede-queued-ci.ts")).toBe(
      true,
    );
    const commands = job.steps!.map((step) => step.run ?? "").join("\n");
    expect(commands).not.toContain("${{");
    expect(commands).not.toMatch(/\bbun (install|run)\b|npm |npx /);
  });

  it("leaves browser setup and diagnostics time outside the test watchdog", () => {
    const job = workflow.jobs.browser!;
    const command = job.steps?.find((step) => step.name === "Browser tests")?.run ?? "";
    const watchdog = command.match(/timeout --signal=TERM --kill-after=20s (\d+)m\b/);
    expect(watchdog).not.toBeNull();
    // Dependency setup and the image pull have taken seven minutes on cold
    // runners; leave another three for watchdog termination and report uploads.
    expect(job["timeout-minutes"]).toBeGreaterThanOrEqual(Number(watchdog![1]) + 10);
  });
  it("uses status functions only in composite action conditions", () => {
    const visit = (value: unknown, path: string): void => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, `${path}[${index}]`));
      } else if (value !== null && typeof value === "object") {
        for (const [key, item] of Object.entries(value))
          if (key !== "if") visit(item, path + "." + key);
      } else if (typeof value === "string") {
        expect(value, path).not.toMatch(/\b(?:cancelled|success|failure|always)\s*\(/);
      }
    };
    const files = globSync("**/action.yml", {
      cwd: new URL("../.github/actions/", import.meta.url),
    });
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const action = parse(
        readFileSync(new URL("../.github/actions/" + file, import.meta.url), "utf8"),
      );
      if (action.runs?.using === "composite") visit(action, file);
    }
  });
  it("isolates release App credentials in a main-only environment for both privileged jobs", () => {
    for (const [file, id] of [
      ["release-publish.yml", "reconcile"],
      ["release-prepare.yml", "prepare"],
    ]) {
      const job = readWorkflow(file!).jobs[id!]!;
      expect(job.environment).toBe("release-publish");
      expect(job.if).toContain("github.ref == 'refs/heads/main'");
    }
  });
  it("gates intent validation on the merge result through required static CI", () => {
    const intent = workflow.jobs.static!.steps!.find(
      (step) => step.run === "node scripts/check-release-intent.ts",
    );
    expect(intent).toBeDefined();
    // Skipped only for stacked pull requests; pushes and pull requests into main always run it.
    expect(intent!.if).toContain(
      "github.event_name != 'pull_request' || github.base_ref == 'main'",
    );
    const owners = readFileSync(new URL("../.github/CODEOWNERS", import.meta.url), "utf8");
    expect(owners).toContain("/release-intent.json @lopes-felipe");
  });
  it("installs dependencies before minting the preparation App token and never persists credentials", () => {
    const preparation = readWorkflow("release-prepare.yml");
    const steps = preparation.jobs.prepare!.steps!;
    const setup = steps.findIndex((s) => s.uses === "./.github/actions/setup");
    const token = steps.findIndex((s) => s.uses?.startsWith("actions/create-github-app-token@"));
    expect(setup).toBeGreaterThan(-1);
    expect(token).toBeGreaterThan(setup);
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@")) as {
      with: Record<string, unknown>;
    };
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(checkout.with.token).toBeUndefined();
    const prepare = steps.find((s) => s.run?.includes("create-stable-release-pr.ts"))!;
    expect(prepare.env?.GIT_CONFIG_VALUE_0).toBe("!gh auth git-credential");
    expect(prepare.env?.GH_TOKEN).toBe("${{ steps.app.outputs.token }}");
  });
  it("pins the exact permissions of every release App token", () => {
    // With no permission-* inputs the action requests everything the installation holds,
    // so each token lists its own set and nothing can be added unnoticed.
    const permissions = (file: string, job: string) => {
      const tokens = readWorkflow(file).jobs[job]!.steps!.filter((s) =>
        s.uses?.startsWith("actions/create-github-app-token@"),
      );
      expect(tokens, file).toHaveLength(1);
      return Object.fromEntries(
        Object.entries(tokens[0]!.with ?? {}).filter(([key]) => key.startsWith("permission-")),
      );
    };
    expect(permissions("release-prepare.yml", "prepare")).toEqual({
      "permission-contents": "write",
      "permission-pull-requests": "write",
    });
    // Workflows write is requested for stable candidates only; for betas the expression
    // yields an empty input, which the action ignores.
    expect(permissions("release-publish.yml", "reconcile")).toEqual({
      "permission-contents": "write",
      "permission-actions": "write",
      "permission-workflows":
        "${{ steps.lease.outputs.candidate_kind == 'stable' && 'write' || '' }}",
    });
  });
  it("lets each workspace preserve its package report identity without overwriting sibling reports", () => {
    for (const [id, job] of Object.entries(workflow.jobs))
      for (const step of job.steps ?? [])
        if (step.run?.includes("test:ci:workspaces"))
          expect(step.env?.F5_CI_SUITE_ID, id).toBeUndefined();
  });
  it("gates every job and bounds all jobs and matrices", () => assertWorkflowPolicy(workflow.jobs));
  it("burns in changed tests on pull requests only, with retries off", () => {
    for (const id of ["burn-in", "burn-in-browser"]) {
      const job = workflow.jobs[id]!;
      expect(job.if, id).toBe("github.event_name == 'pull_request'");
      expect(job.permissions, id).toBeUndefined();
      expect(workflow.jobs["ci-result"]!.needs, id).toContain(id);
      const steps = job.steps!;
      expect(steps.find((step) => step.id === "plan")!.run, id).toBe(
        'node scripts/ci-burn-in.ts plan --base "$BASE_SHA"',
      );
      // Untrusted PR fields reach scripts only through the environment.
      expect(steps.map((step) => step.run ?? "").join("\n"), id).not.toContain("${{");
    }
    expect(
      workflow.jobs["burn-in"]!.steps!.some((step) => step.run?.includes("ci-burn-in.ts unit")),
    ).toBe(true);
    const browser = workflow.jobs["burn-in-browser"]!;
    expect(browser.env?.PLAYWRIGHT_IMAGE).toBe(workflow.jobs.browser!.env?.PLAYWRIGHT_IMAGE);
    const command = browser.steps!.find(
      (step) => step.name === "Repeat changed browser tests",
    )!.run!;
    // ci-repeat forces F5_CI_TEST_RETRY=0, so the quarantine never applies here.
    expect(command).toContain(
      'node ../../scripts/ci-repeat.ts --times "$BROWSER_REPEATS" --budget-minutes "$BROWSER_BUDGET_MINUTES"',
    );
    // Quarantined tests keep their extra attempts in burn-in, inside the container too.
    const step = browser.steps!.find((step) => step.name === "Repeat changed browser tests")!;
    expect(step.env).toMatchObject({
      BROWSER_REPEATS: "${{ steps.plan.outputs.browser_repeats }}",
      BROWSER_BUDGET_MINUTES: "${{ steps.plan.outputs.browser_budget_minutes }}",
      F5_CI_QUARANTINE: "1",
    });
    expect(command).toContain("--env F5_CI_QUARANTINE");
    const watchdog = Number(command.match(/--kill-after=20s (\d+)m\b/)![1]);
    expect(browser["timeout-minutes"]).toBeGreaterThanOrEqual(watchdog + 10);
  });
  it("fails pull requests whose changed test files flaked, and checks the quarantine", () => {
    const result = workflow.jobs["ci-result"]!;
    expect(result.permissions).toEqual({
      contents: "read",
      actions: "read",
      "pull-requests": "read",
    });
    const gate = result.steps!.find((step) => step.name === "Check flaky tests in changed files")!;
    expect(gate.if).toBe("${{ !cancelled() && github.event_name == 'pull_request' }}");
    // The script lists artifacts through the API; no stderr parsing in the workflow.
    expect(gate.run).toBe('node scripts/ci-touched-flake-gate.ts "$RUNNER_TEMP/ci-reports"');
    const checkout = result.steps!.find((step) => step.uses?.startsWith("actions/checkout@"))!;
    // The gate reads the quarantine file to exempt known flakes.
    expect(checkout.with?.["sparse-checkout"]).toContain(".github");
    // The verdict step stays first, so a failed job is reported before the gate runs.
    expect(result.steps![0]!.name).toBe("Require every job verdict");
    const staticJob = workflow.jobs.static!;
    expect(staticJob.permissions).toEqual({ contents: "read", issues: "read" });
    expect(staticJob.steps!.find((step) => step.name === "Check CI quarantine")!.run).toBe(
      "node scripts/ci-quarantine.ts --check",
    );
  });
  it("names every retryable test step after a real ci.yml step", () => {
    // ci-runner-retry reruns a failed main attempt only when test steps failed; a renamed
    // step would silently stop being retried.
    const names = new Set(
      Object.values(workflow.jobs).flatMap((job) => (job.steps ?? []).map((step) => step.name)),
    );
    for (const step of TEST_STEPS) expect(names.has(step), step).toBe(true);
  });
  it("shards the browser suite with one report identity per shard", () => {
    const job = workflow.jobs.browser!;
    expect(job.strategy).toEqual({ "fail-fast": false, matrix: { shard: [1, 2] } });
    const tests = job.steps!.find((step) => step.name === "Browser tests")!;
    expect(tests.env).toEqual({
      F5_CI_SUITE_ID: "web-browser-${{ matrix.shard }}",
      SHARD: "${{ matrix.shard }}",
    });
    expect(tests.run).toContain('--shard="$SHARD/2"');
    for (const shard of [1, 2])
      expect(inventories[`browser-${shard}`]).toEqual([
        { packageName: "suites", event: `web-browser-${shard}` },
      ]);
    expect(job.steps!.find((step) => step.name === "Summarize test reports")!.run).toBe(
      "node scripts/ci-test-summary.ts browser-${{ matrix.shard }}",
    );
    // Shards must not overwrite each other's diagnostics.
    for (const step of job.steps!.filter((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    ))
      expect(step.with?.name, step.name).toContain("${{ strategy.job-index }}");
  });
  it("has a report inventory for every configured server unit shard", () => {
    expect(workflow.jobs["server-unit"]!.strategy!.matrix).toEqual({ shard: [1, 2] });
    expect(workflow.jobs["windows-server-unit"]!.strategy!.matrix).toEqual({ shard: [1, 2, 3] });
    for (const job of ["server-unit", "windows-server-unit"]) {
      const matrix = workflow.jobs[job]!.strategy!.matrix as { shard: number[] };
      for (const shard of matrix.shard) {
        const event = `server-unit-${shard}`;
        expect(inventories[event]).toEqual([{ packageName: "suites", event }]);
      }
    }
  });
  it("uploads reports, including flaky records, from every job that prepares them", () => {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const runs = (job.steps ?? []).map((step) => step.run ?? "");
      const prepares = runs.some((run) => run.includes("ci-test-summary.ts --prepare"));
      if (runs.some((run) => run.includes("test:desktop-smoke")))
        expect(prepares, `${id} records flaky smoke retries`).toBe(true);
      if (!prepares) continue;
      const upload = job.steps!.find(
        (step) =>
          step.uses?.startsWith("actions/upload-artifact@") &&
          String((step as { with?: { name?: string } }).with?.name).startsWith("reports-"),
      );
      expect(upload, `${id} uploads reports`).toBeDefined();
      expect(upload!.if, id).toMatch(/^always\(\)/);
    }
  });
  it("retries desktop smoke only through ci-retry-once and wraps nothing else", () => {
    const runs = Object.values(workflow.jobs).flatMap((job) =>
      (job.steps ?? []).flatMap((step) => (step.run ? [step.run] : [])),
    );
    const smoke = runs.filter((run) => run.includes("test:desktop-smoke"));
    expect(smoke).toHaveLength(3);
    for (const run of smoke)
      expect(run.trim()).toMatch(
        /^node scripts\/ci-retry-once\.ts --step desktop-smoke -- (xvfb-run --auto-servernum )?bun run test:desktop-smoke$/,
      );
    expect(runs.filter((run) => run.includes("ci-retry-once"))).toEqual(smoke);
  });
  it("keeps the notifier outside concurrency groups that can cancel push runs", () => {
    expect(workflow.jobs["main-status"]).toBeUndefined();
    const reporter = readWorkflow("ci-main-status.yml").jobs.report!;
    expect(readWorkflow("ci-main-status.yml").permissions.actions).toBe("read");
    expect(reporter.concurrency).toEqual({
      group: "main-ci-status-reporting",
      "cancel-in-progress": false,
      queue: "max",
    });
    expect(reporter.if).toContain("workflow_run.head_repository.full_name == github.repository");
    expect(reporter.if).toContain("workflow_run.event == 'push'");
    expect(reporter.steps?.some((step) => step.uses || step.run?.includes("download"))).toBe(false);
  });
  it("disables cancellation in shadow mode and publishes no-candidate selection markers", () => {
    const coordinator = readWorkflow("release-coordinate.yml").jobs.coordinate!;
    expect(coordinator.if).toContain("vars.F5_RELEASE_AUTOMATION_MODE == 'beta'");
    expect(coordinator.if).toContain("vars.F5_RELEASE_AUTOMATION_MODE == 'all'");
    expect(
      coordinator.steps!.find((step) => step.run?.includes("coordinate-releases.ts"))!.env,
    ).toHaveProperty(
      "RELEASE_AUTOMATION_MODE",
      "${{ vars.F5_RELEASE_AUTOMATION_MODE || 'shadow' }}",
    );
    const publisher = readWorkflow("release-publish.yml").jobs.reconcile!;
    const marker = publisher.steps!.find((step) => step.uses === "actions/upload-artifact@v4")!;
    expect(marker.if).toBe("steps.lease.outputs.selection_ready == 'true'");
    expect(
      publisher.steps!.find((step) => step.name === "Reconcile obsolete beta work")!.if,
    ).toContain("steps.lease.outputs.selection_ready == 'true'");
    expect(publisher.steps!.find((step) => step.id === "reconcile")!.if).toBe(
      "steps.lease.outputs.candidate_run != ''",
    );
  });
  it("fails the publisher last when publication goes stale in beta or all mode", () => {
    const steps = readWorkflow("release-publish.yml").jobs.reconcile!.steps!;
    const freshness = steps.at(-1)!;
    expect(freshness.name).toBe("Check publication freshness");
    expect(freshness.run).toBe("node scripts/check-release-freshness.ts");
    // No status function: the step runs only after every earlier step succeeded.
    expect(freshness.if).toBe(
      "vars.F5_RELEASE_AUTOMATION_MODE == 'beta' || vars.F5_RELEASE_AUTOMATION_MODE == 'all'",
    );
    expect(freshness.env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      RELEASE_AUTOMATION_MODE: "${{ vars.F5_RELEASE_AUTOMATION_MODE || 'shadow' }}",
      RELEASE_STALL_MINUTES: "${{ vars.F5_RELEASE_STALL_MINUTES || '180' }}",
    });
  });
  it("cancels superseded iOS companion runs of the same ref, but never from a rerun", () => {
    expect(readWorkflow("mobile-ios.yml").concurrency).toEqual({
      group: "ios-companion-${{ github.ref }}",
      // A rerun of an older commit keeps its SHA; it must wait, not cancel the newer run.
      // Running main runs are never cancelled: one may be about to save the native app
      // cache. (A newer pending main run still replaces an older pending one.)
      "cancel-in-progress":
        "${{ github.event_name == 'pull_request' && github.run_attempt == '1' }}",
    });
    expect(readWorkflow("mobile-ios-extensions.yml").concurrency).toEqual({
      group: "ios-extensions-${{ github.ref }}",
      "cancel-in-progress": "${{ github.run_attempt == '1' }}",
    });
  });
  it("runs the iOS companion on main too, so pull requests reuse main's native app", () => {
    const ios = readWorkflow("mobile-ios.yml");
    const on = ios.on as {
      pull_request: { paths: string[] };
      push: { branches: string[]; paths: string[] };
      schedule: { cron: string }[];
      workflow_dispatch: { inputs: { rebuild: { type: string; default: boolean } } };
    };
    expect(on.push.branches).toEqual(["main"]);
    expect(on.push.paths).toEqual(on.pull_request.paths);
    // Everything hashed into the cache key, and the app icon (a native input), triggers.
    for (const path of ["scripts/ci-ios-rebundle.ts", "patches/**", "assets/icon.png"])
      expect(on.pull_request.paths, path).toContain(path);
    // The weekly run reseeds main's cache right after the key rolls at Monday 00:00 UTC.
    expect(on.schedule).toEqual([{ cron: "23 0 * * 1" }]);
    // A dispatch can discard a bad cached app; only that job may delete caches, and the
    // simulator still runs when it is skipped.
    expect(on.workflow_dispatch.inputs.rebuild).toMatchObject({ type: "boolean", default: false });
    const discard = ios.jobs["discard-cache"]!;
    expect(discard.if).toBe("github.event_name == 'workflow_dispatch' && inputs.rebuild");
    expect(discard.permissions).toEqual({ actions: "write" });
    expect(discard.steps!.at(-1)!.run).toContain("gh cache delete");
    expect(ios.permissions).toEqual({ contents: "read" });
    const simulator = ios.jobs.simulator!;
    expect(simulator.needs).toBe("discard-cache");
    expect(simulator.if).toBe("${{ !cancelled() && needs.discard-cache.result != 'failure' }}");
    expect(simulator.permissions).toBeUndefined();
    const steps = simulator.steps!;
    const named = (name: string) => {
      const index = steps.findIndex((step) => step.name === name);
      expect(index, name).toBeGreaterThanOrEqual(0);
      return { index, step: steps[index]! };
    };
    const fingerprint = named("Fingerprint the native app").step;
    expect(fingerprint.run).toContain("fingerprint:generate --platform ios");
    expect(fingerprint.run).toContain("xcodebuild -version");
    expect(fingerprint.run).toContain("date -u +%G-W%V");
    // The fingerprint's default preset skips the app version, which Info.plist embeds.
    expect(fingerprint.run).toContain("jq -er .version apps/mobile/package.json");
    expect(fingerprint.run).toMatch(/\$week-\$version-\$fingerprint/);
    for (const input of [".github/workflows/mobile-ios.yml", "scripts/ci-ios-rebundle.ts"])
      expect(fingerprint.env?.INPUTS_HASH).toContain(`'${input}'`);
    expect(fingerprint.env?.INPUTS_HASH).toContain("'patches/**'");
    const cacheAction = steps.find((step) => step.uses?.startsWith("actions/cache/restore@"))!;
    const pin = cacheAction.uses!.split("@")[1];
    expect(pin).toMatch(/^[0-9a-f]{40}$/);
    const restore = named("Restore the cached native app");
    const build = named("Generate and build the iOS app");
    const check = named("Rebundle the fresh app and check it against Xcode");
    const rebundle = named("Rebundle JavaScript into the cached app");
    const smoke = named("Pair and respond to an existing approval");
    const save = named("Save the native app");
    expect(restore.step.uses).toBe(`actions/cache/restore@${pin}`);
    expect(save.step.uses).toBe(`actions/cache/save@${pin}`);
    expect(save.step.with).toEqual(restore.step.with);
    expect(restore.step.with?.key).toBe("${{ steps.native.outputs.key }}");
    // A full build rebundles its own app as a hit would; the smoke launches that copy,
    // and only a copy that passed is cached.
    const miss = "steps.native-cache.outputs.cache-hit != 'true'";
    for (const { step } of [build, check, save]) expect(step.if).toBe(miss);
    expect(check.step.run).toContain("node scripts/ci-ios-rebundle.ts --verify");
    expect(check.step.run).toContain('"$RUNNER_TEMP/f5-ios-native"');
    expect(rebundle.step.if).toBe("steps.native-cache.outputs.cache-hit == 'true'");
    expect(build.index).toBeLessThan(check.index);
    expect(smoke.index).toBeLessThan(save.index);
    expect(named("Install the release build on an iPhone simulator").step.run).toContain(
      '"$RUNNER_TEMP/f5-ios-native/F5.app"',
    );
    // Maestro downloads before dependencies install. The simulator boots only after the
    // app exists: a first boot alongside setup slowed the whole job about fivefold.
    const setup = steps.findIndex((step) => step.uses === "./.github/actions/setup");
    const maestro = named("Start downloading Maestro").step;
    expect(named("Start downloading Maestro").index).toBeLessThan(setup);
    const boot = named("Boot an iPhone simulator");
    expect(boot.index).toBeGreaterThan(rebundle.index);
    expect(boot.step.run).toContain('xcrun simctl bootstatus "$udid" -b');
    // Background groups record failures too, despite the step's errexit, and a stalled
    // download times out before the wait step gives up.
    expect(maestro.run).toContain("set +e");
    expect(maestro.run).toContain("--max-time 240");
    // The fixture waits a limited time for the phone, so it starts once the simulator is up.
    // It starts after the install, so a slow install doesn't use up its window.
    const fixture = named("Start the approval fixture");
    expect(fixture.index).toBe(named("Install the release build on an iPhone simulator").index + 1);
    expect(fixture.index).toBe(boot.index + 2);
    expect(fixture.step.run).toContain("|| status=$?");
    expect(smoke.step.run).toContain("f5-phone-fixture.status");
    expect(smoke.step.run).toContain("seq 1 300");
    expect(named("Upload simulator smoke diagnostics").step.if).toBe("failure()");
    const stop = named("Stop the approval fixture");
    expect(stop.step.if).toBe("always()");
    expect(stop.index).toBe(steps.length - 1);
  });
  it("classifies changes inside every heavy job without a scheduling prerequisite", () => {
    expect(workflow.jobs.changes).toBeUndefined();
    expect(workflow.permissions).toEqual({ contents: "read" });
    // Jobs whose checks never read one app skip pull requests that change only that app.
    const unaffectedBy: Record<string, string | undefined> = {
      "server-unit": "web",
      // Pull requests run the Windows shards: skipping them let Windows-only breakage merge.
      "windows-server-unit": "web",
      browser: "server",
      desktop: undefined,
      "windows-build": undefined,
      "macos-profiles": "web",
    };
    for (const [id, app] of Object.entries(unaffectedBy)) {
      const job = workflow.jobs[id]!;
      expect(
        job.steps!.find((step) => step.uses === "./.github/actions/changes")!.with?.unaffected_by,
        id,
      ).toBe(app);
      expect(job.permissions, id).toEqual({ contents: "read", "pull-requests": "read" });
      expect(job.needs, id).toBeUndefined();
      expect(job.if, id).toBeUndefined();
      const steps = job.steps!;
      const changes = steps.findIndex((step) => step.uses === "./.github/actions/changes");
      const install = steps.findIndex((step) => step.id === "install");
      expect(changes, id).toBeGreaterThan(-1);
      expect(install, id).toBeGreaterThan(changes);
      expect(steps[install]!.if, id).toBe("steps.changes.outputs.heavy == 'true'");
      for (const step of steps.slice(install + 1)) {
        // Failed tests must not hide later suites, summaries, diagnostics or uploads.
        expect(step.if, id + "/" + (step.name ?? step.uses)).toMatch(
          /!cancelled\(\).*steps\.install\.outcome == 'success'|always\(\).*steps\.changes\.outputs\.heavy == 'true'/,
        );
      }
    }
  });
  it("runs the full macOS suites outside pull requests only", () => {
    for (const id of [
      "macos-workspaces",
      "macos-server-unit",
      "macos-integration",
      "macos-desktop",
    ]) {
      const job = workflow.jobs[id]!;
      expect(job.if, id).toBe("github.event_name != 'pull_request'");
      expect(job.permissions, id).toBeUndefined();
      expect(job.needs, id).toBeUndefined();
      const steps = job.steps!;
      expect(
        steps.some((step) => step.uses === "./.github/actions/changes"),
        id,
      ).toBe(false);
      expect(steps.find((step) => step.id === "install")!.if, id).toBeUndefined();
    }
    // Pull requests keep Windows build, workspace, integration and smoke coverage.
    expect(workflow.jobs["windows-build"]!.if).toBeUndefined();
  });
  it("offers the Windows unit shards on demand without a result that could pass for CI", () => {
    const onDemand = parse(
      readFileSync(
        new URL("../.github/workflows/windows-server-unit.yml", import.meta.url),
        "utf8",
      ),
    ) as {
      name: string;
      on: Record<string, unknown>;
      permissions: Record<string, string>;
      env: Record<string, string>;
      concurrency: Record<string, unknown>;
      jobs: Record<string, Job>;
    };
    const ci = parse(
      readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
    ) as { name: string; env: Record<string, string> };
    expect(onDemand.on).toEqual({ workflow_dispatch: null });
    expect(onDemand.permissions).toEqual({ contents: "read" });
    expect(onDemand.concurrency).toEqual({
      group: "windows-server-unit-${{ github.ref }}",
      "cancel-in-progress": true,
    });
    // The required check is matched by name on the commit. A green verdict from this
    // subset must not be able to stand in for it, nor be read as a CI run.
    expect(onDemand.name).not.toBe(ci.name);
    expect(Object.keys(onDemand.jobs)).toEqual(["windows-server-unit"]);
    for (const job of Object.values(onDemand.jobs)) expect(job.name).toBeUndefined();
    expect(workflow.jobs["ci-result"]!.name).toBe("CI result");
    // Same shards, workers, permissions and steps as the CI job.
    expect(onDemand.jobs["windows-server-unit"]).toEqual(workflow.jobs["windows-server-unit"]);
    expect(onDemand.env).toEqual(ci.env);
  });
  it("retains the exact docs-only filter and bypasses it for main/nightly/manual runs", () => {
    const action = parse(
      readFileSync(new URL("../.github/actions/changes/action.yml", import.meta.url), "utf8"),
    );
    expect(action.inputs.unaffected_by.default).toBe("");
    expect(action.outputs.heavy.value).toBe("${{ steps.verdict.outputs.heavy }}");
    const [filter, verdict] = action.runs.steps;
    expect(filter.id).toBe("paths");
    expect(filter.if).toBe("github.event_name == 'pull_request'");
    expect(filter.with["predicate-quantifier"]).toBe("some-with-excludes");
    expect(parse(filter.with.filters)).toEqual({
      code: ["**", "!**/*.md", "!docs/**"],
      outside_web: ["**", "!**/*.md", "!docs/**", "!apps/web/**", "!apps/marketing/**"],
      outside_server: ["**", "!**/*.md", "!docs/**", "!apps/server/**"],
      server_read_by_web: ["apps/server/src/assetHttp.ts"],
    });
    expect(verdict.id).toBe("verdict");
    expect(verdict.if).toBeUndefined();
    expect(verdict.run).toBe('echo "heavy=$HEAVY" >> "$GITHUB_OUTPUT"');

    // The shipped text is evaluated here instead of a copy of its logic. Its operators
    // mean the same in JavaScript with two exceptions this test works around: GitHub
    // compares strings without regard to case (so only lowercase inputs are evaluated
    // below), and reads a property of null as null (the event is always an object here).
    const expression = /^\$\{\{ (.+) \}\}$/.exec(verdict.env.HEAVY)![1]!;
    expect(expression).toMatch(/^[\w.'()!=&|> ]+$/);
    const evaluate = new Function("github", "steps", "inputs", "return " + expression) as (
      github: { event_name: string; event: { pull_request: { changed_files: number } | null } },
      steps: { paths: { outputs: Record<string, string> } },
      inputs: { unaffected_by: string },
    ) => boolean;
    const heavy = (
      event: string,
      input: string,
      outputs: Record<string, boolean>,
      changedFiles = 12,
    ) =>
      evaluate(
        {
          event_name: event,
          event: {
            pull_request: event === "pull_request" ? { changed_files: changedFiles } : null,
          },
        },
        // A skipped filter step has no outputs; dorny/paths-filter writes 'true'/'false'.
        {
          paths: {
            outputs: Object.fromEntries(
              Object.entries(outputs).map(([key, value]) => [key, String(value)]),
            ),
          },
        },
        { unaffected_by: input },
      );
    const webOnly = { code: true, outside_web: false, outside_server: true };
    const serverOnly = {
      code: true,
      outside_web: true,
      outside_server: false,
      server_read_by_web: false,
    };
    const mixed = { code: true, outside_web: true, outside_server: true };
    for (const input of ["", "web", "server", "desktop"]) {
      for (const event of ["push", "schedule", "workflow_dispatch"])
        expect(heavy(event, input, {}), event + "/" + input).toBe(true);
      // Docs-only pull requests skip every heavy job, as before.
      expect(heavy("pull_request", input, { code: false }), "docs/" + input).toBe(false);
      expect(heavy("pull_request", input, mixed), "mixed/" + input).toBe(true);
    }
    expect(heavy("pull_request", "web", webOnly)).toBe(false);
    expect(heavy("pull_request", "server", webOnly)).toBe(true);
    expect(heavy("pull_request", "", webOnly)).toBe(true);
    expect(heavy("pull_request", "server", serverOnly)).toBe(false);
    expect(heavy("pull_request", "web", serverOnly)).toBe(true);
    expect(heavy("pull_request", "", serverOnly)).toBe(true);
    // The browser fixture imports this server file, so changing it runs browser tests.
    expect(heavy("pull_request", "server", { ...serverOnly, server_read_by_web: true })).toBe(true);
    // Unknown or misspelled apps never skip a job. A case variant such as `Web` is not
    // in this list: on GitHub it equals `web` and skips like it.
    for (const input of ["desktop", "web ", "apps/web", "webs"]) {
      expect(heavy("pull_request", input, webOnly), input).toBe(true);
      expect(heavy("pull_request", input, serverOnly), input).toBe(true);
    }
    // The files API lists at most 3,000 files, so the filters cannot be trusted
    // beyond that and every job runs, including for an apparently docs-only change.
    for (const [input, outputs] of [
      ["web", webOnly],
      ["server", serverOnly],
      ["", { code: false }],
    ] as const) {
      expect(heavy("pull_request", input, outputs, 2999), input).toBe(false);
      expect(heavy("pull_request", input, outputs, 3000), input).toBe(true);
      expect(heavy("pull_request", input, outputs, 4521), input).toBe(true);
    }
    // Every caller spells the app in lowercase, as the evaluation above assumes.
    for (const job of Object.values(workflow.jobs))
      for (const step of job.steps ?? [])
        if (step.uses === "./.github/actions/changes")
          expect(["web", "server", undefined]).toContain(step.with?.unaffected_by);
  });
  it("cancels obsolete packaging PRs without cancelling release rehearsals", () => {
    const release = parse(
      readFileSync(
        new URL("../.github/workflows/windows-release-checks.yml", import.meta.url),
        "utf8",
      ),
    );
    expect(release.concurrency["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
    expect(release.concurrency.group).toContain("github.event.pull_request.number");
    expect(release.concurrency.group).toContain("github.run_id");
  });
  it("keeps cache benchmarking manual, bounded and complete", () => {
    const benchmark = parse(
      readFileSync(new URL("../.github/workflows/ci-setup-benchmark.yml", import.meta.url), "utf8"),
    );
    expect(Object.keys(benchmark.on)).toEqual(["workflow_dispatch"]);
    expect(benchmark.jobs.setup.strategy).toEqual({
      "fail-fast": false,
      "max-parallel": 2,
      matrix: { pair: [1, 2, 3], mode: ["combined", "split", "electron-only"] },
    });
    expect(benchmark.concurrency.group).toBe("ci-setup-benchmark-${{ inputs.cache-suffix }}");
    expect(benchmark.concurrency["cancel-in-progress"]).toBe(false);
    const setup = benchmark.jobs.setup.steps.find(
      (step: { uses?: string }) => step.uses === "./.github/actions/setup",
    );
    expect(setup.with["cache-bun"]).toContain("matrix.mode != 'electron-only'");
    expect(setup.with["cache-suffix"]).toContain("matrix.mode");
    expect(benchmark.jobs.summary.needs).toBe("setup");
    expect(benchmark.jobs.summary.if).toBe("always()");
    expect(benchmark.permissions.actions).toBe("read");
    for (const job of Object.values(benchmark.jobs) as Job[])
      expect(job["timeout-minutes"]).toBeGreaterThan(0);
  });
  it("keeps frozen installs and Electron verification with independently versioned caches", () => {
    const action = parse(
      readFileSync(new URL("../.github/actions/setup/action.yml", import.meta.url), "utf8"),
    );
    expect(action.inputs["cache-bun"].default).toBe("true");
    expect(action.inputs["cache-layout"].default).toBe("split");
    const steps = action.runs.steps as {
      name?: string;
      if?: string;
      uses?: string;
      run?: string;
      with?: { path: string; key: string; "restore-keys"?: string };
    }[];
    expect(steps.find((step) => step.name === "Install dependencies")!.run).toBe(
      "node scripts/retry-install.ts",
    );
    expect(steps.find((step) => step.name === "Verify Electron installation")!.run).toContain(
      "fs.existsSync(resolved)",
    );
    const electron = steps.find((step) => step.name === "Restore Electron downloads")!.with!;
    expect(electron.key).toContain("steps.electron.outputs.version");
    expect(electron.key).toContain("runner.os");
    expect(electron.key).toContain("runner.arch");
    expect(electron.path).not.toContain(".bun");
    const bun = steps.find((step) => step.name === "Restore Bun packages")!;
    const readOnly = steps.find((step) => step.name === "Restore Bun packages (read-only)")!;
    expect(bun.with!.path).toBe("~/.bun/install/cache");
    // Only non-PR runs save the Bun cache; pull requests restore the same key read-only.
    expect(bun.uses).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
    expect(bun.if).toContain("github.event_name != 'pull_request'");
    expect(readOnly.uses).toBe(bun.uses!.replace("actions/cache@", "actions/cache/restore@"));
    expect(readOnly.if).toBe(
      bun.if!.replace("github.event_name != 'pull_request'", "github.event_name == 'pull_request'"),
    );
    expect(readOnly.with).toEqual(bun.with);
  });
  it("rejects a job missing from CI result", () => {
    const jobs = structuredClone(workflow.jobs);
    jobs["ci-result"]!.needs = jobs["ci-result"]!.needs!.filter((id) => id !== "browser");
    expect(() => assertWorkflowPolicy(jobs)).toThrow();
  });
});

const readWorkflow = (file: string) =>
  parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8")) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    concurrency?: unknown;
    jobs: Record<string, Job & { "runs-on"?: string; env?: Record<string, string> }>;
  };

describe("flake workflows", () => {
  it("passes every variable the CI reporter reads through Turbo's strict env", () => {
    const turbo = JSON.parse(readFileSync(new URL("../turbo.json", import.meta.url), "utf8")) as {
      globalPassThroughEnv: string[];
      tasks: { test: { passThroughEnv: string[] } };
    };
    const allowed = new Set([...turbo.globalPassThroughEnv, ...turbo.tasks.test.passThroughEnv]);
    const source = readFileSync(new URL("./lib/ci-test-reports.ts", import.meta.url), "utf8");
    const read = [...new Set([...source.matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]!))];
    expect(read).toEqual(expect.arrayContaining(["F5_CI_REPORT_DIR", "F5_CI_TEST_RETRY"]));
    expect(read.filter((name) => !allowed.has(name))).toEqual([]);
  });

  it("files flakes after CI with least privilege and never runs PR code", () => {
    const ledger = readWorkflow("ci-flakes.yml");
    expect(ledger.on).toEqual({
      workflow_run: { workflows: ["CI"], types: ["completed"] },
      schedule: [{ cron: "23 */2 * * *" }, { cron: "41 5 * * 1" }],
      workflow_dispatch: {
        inputs: {
          task: {
            description: "Which scheduled task to run",
            type: "choice",
            options: ["reconcile", "sweep"],
            default: "reconcile",
          },
        },
      },
    });
    expect(ledger.permissions).toEqual({ contents: "read" });
    // A pending run must not cancel the previous one and lose its occurrences.
    expect(ledger.concurrency).toBeUndefined();
    expect(Object.keys(ledger.jobs)).toEqual(["ledger", "reconcile", "sweep"]);
    const scheduled = {
      // Replays recent green reruns whose workflow_run event may never have fired.
      reconcile: {
        cron: "23 */2 * * *",
        permissions: { contents: "read", actions: "read", issues: "write" },
        run: "node scripts/ci-flake-ledger.ts --reconcile",
      },
      // Reads and closes issues only; it never sees CI artifacts.
      sweep: {
        cron: "41 5 * * 1",
        permissions: { contents: "read", issues: "write" },
        run: "node scripts/ci-flake-ledger.ts --sweep-stale",
      },
    };
    for (const [id, expected] of Object.entries(scheduled)) {
      const task = ledger.jobs[id]!;
      expect(task.if, id).toContain("github.repository == 'lopes-felipe/f5'");
      expect(task.if, id).toContain(`github.event.schedule == '${expected.cron}'`);
      expect(task.if, id).toContain(`inputs.task == '${id}'`);
      expect(task.permissions, id).toEqual(expected.permissions);
      expect(task["timeout-minutes"], id).toBeGreaterThan(0);
      expect(task.steps!.at(-1)!.run, id).toBe(expected.run);
      const checkout = task.steps!.find((step) => step.uses?.startsWith("actions/checkout@"))!;
      // Schedule payloads carry no default branch; pin it like the sibling workflows.
      expect(checkout.with, id).toMatchObject({ "persist-credentials": false, ref: "main" });
    }
    expect(ledger.jobs.sweep!.steps![0]!.with?.["sparse-checkout"]).toContain(".github");
    const job = ledger.jobs.ledger!;
    expect(job.if).toContain("github.event_name == 'workflow_run'");
    expect(job.permissions).toEqual({ contents: "read", actions: "read", issues: "write" });
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
    expect(job.concurrency).toBeUndefined();
    // Fork PRs control their artifacts; only same-repo runs may write issues.
    expect(job.if).toContain(
      "github.event.workflow_run.head_repository.full_name == github.repository",
    );
    const checkout = job.steps!.find((step) => step.uses?.startsWith("actions/checkout@")) as {
      with?: Record<string, unknown>;
    };
    expect(checkout.with).toMatchObject({
      "persist-credentials": false,
      ref: "${{ github.event.repository.default_branch }}",
    });
    const runs = job.steps!.map((step) => step.run ?? "").join("\n");
    // Untrusted event fields reach scripts only through the environment.
    expect(runs).not.toContain("${{");
    expect(runs).not.toMatch(/\bbun (install|run)\b|npm |npx /);
    expect(runs).toContain("node scripts/ci-flake-ledger.ts");
  });
  it("repeats a single target on demand with bounded work and no write access", () => {
    const repro = readWorkflow("ci-flake-repro.yml");
    expect(Object.keys(repro.on)).toEqual(["workflow_dispatch"]);
    expect(repro.permissions).toEqual({ contents: "read" });
    const job = repro.jobs.repeat!;
    expect(job.permissions).toBeUndefined();
    expect(job["timeout-minutes"]).toBeGreaterThan(0);
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(90);
    const runs = job.steps!.map((step) => step.run ?? "").join("\n");
    expect(runs).not.toContain("${{");
    expect(runs).toContain('node scripts/ci-repeat.ts "${flags[@]}" -- "${command[@]}"');
    // Every CI suite has a repro target, including other packages' Vitest suites.
    expect(
      (repro.on as { workflow_dispatch: { inputs: { suite: { options: string[] } } } })
        .workflow_dispatch.inputs.suite.options,
    ).toEqual([
      "server-unit",
      "server-integration",
      "server-git",
      "web-browser",
      "workspace",
      "desktop-smoke",
    ]);
    expect(runs).toContain("workspace)");
    // The workspace target is validated by a tested script, not inline shell.
    expect(runs).toContain('node scripts/ci-repro-target.ts "$FILTER"');
    expect(runs).toContain('command=(bun run --cwd "$package" test "$target")');
    expect(runs).not.toContain("bash -c");
    expect(job.env).toMatchObject({ FILTER: "${{ inputs.filter }}" });
  });
});

describe("desktop release signing", () => {
  const AZURE_KEYS = [
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_TRUSTED_SIGNING_PUBLISHER_NAME",
    "AZURE_TRUSTED_SIGNING_ENDPOINT",
    "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
    "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
  ];
  const steps = (
    parse(
      readFileSync(
        new URL("../.github/actions/release-desktop/action.yml", import.meta.url),
        "utf8",
      ),
    ) as { runs: { steps: NonNullable<Job["steps"]> } }
  ).runs.steps;
  const step = (name: string) => steps.find((candidate) => candidate.name === name)!;
  const windowsPackage = step("Package Windows desktop");

  it("signs macOS always and verifies Windows only when it was signed", () => {
    expect(step("Package signed macOS desktop").run).toContain(" --signed ");
    expect(windowsPackage.id).toBe("windows-package");
    expect(windowsPackage.env).toEqual(
      Object.fromEntries(
        ["ALLOW_UNSIGNED", ...AZURE_KEYS].map((key) => [key, `\${{ env.${key} }}`]),
      ),
    );
    const verify = step("Verify Windows distribution");
    expect(verify.if).toBe(
      "inputs.platform == 'win' && steps.windows-package.outputs.signed == 'true'",
    );
    expect(verify.env).toEqual({
      AZURE_TRUSTED_SIGNING_PUBLISHER_NAME: "${{ env.AZURE_TRUSTED_SIGNING_PUBLISHER_NAME }}",
    });
  });

  it("passes the signing inputs only to the packaging action", () => {
    const desktop = readWorkflow("release-desktop.yml").jobs.package!;
    expect(desktop.environment).toBe("release");
    const packaging = desktop.steps!.filter(
      (candidate) => candidate.uses === "./.github/actions/release-desktop",
    );
    expect(packaging).toHaveLength(1);
    expect(packaging[0]!.env).toMatchObject({
      ...Object.fromEntries(AZURE_KEYS.map((key) => [key, `\${{ secrets.${key} }}`])),
      ALLOW_UNSIGNED: "${{ vars.F5_WINDOWS_ALLOW_UNSIGNED }}",
    });
    const elsewhere = JSON.stringify([
      desktop.env,
      desktop.steps!.filter((candidate) => candidate !== packaging[0]),
    ]);
    expect(elsewhere).not.toMatch(/AZURE_|F5_WINDOWS_ALLOW_UNSIGNED|ALLOW_UNSIGNED/);
  });

  // Runs the step's script with a stub `node` that records the packaging arguments.
  const runPackage = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "f5-win-package-"));
    try {
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "node"), `#!/bin/sh\necho "$*" > "${join(dir, "args")}"\n`, {
        mode: 0o755,
      });
      for (const file of ["output", "summary"]) writeFileSync(join(dir, file), "");
      const result = spawnSync("bash", ["-eo", "pipefail", "-c", windowsPackage.run!], {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: join(dir, "output"),
          GITHUB_STEP_SUMMARY: join(dir, "summary"),
          PLATFORM: "win",
          ARCH: "x64",
          TARGET: "nsis",
          VERSION: "0.1.15",
          ...env,
        },
      });
      const read = (file: string) =>
        existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";
      return {
        status: result.status,
        stdout: result.stdout,
        args: read("args"),
        output: read("output"),
        summary: read("summary"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const allKeys = Object.fromEntries(AZURE_KEYS.map((key) => [key, "value"]));

  it.skipIf(process.platform === "win32")("signs when every Azure value is configured", () => {
    const run = runPackage(allKeys);
    expect(run.status).toBe(0);
    expect(run.args).toContain("--signed");
    expect(run.output).toBe("signed=true\n");
  });

  it.skipIf(process.platform === "win32")(
    "packages with identical arguments apart from --signed",
    () => {
      const signed = runPackage(allKeys).args.trim().split(" ");
      const unsigned = runPackage({ ALLOW_UNSIGNED: "true" }).args.trim().split(" ");
      expect(unsigned).not.toContain("--signed");
      expect(signed.filter((arg) => arg !== "--signed")).toEqual(unsigned);
    },
  );

  it.skipIf(process.platform === "win32")("treats a whitespace-only value as missing", () => {
    const run = runPackage({ ...allKeys, AZURE_CLIENT_SECRET: " \t" });
    expect(run.status).toBe(1);
    expect(run.args).toBe("");
    expect(run.stdout).toContain(
      "::error::Missing Windows release signing configuration (AZURE_CLIENT_SECRET)",
    );
    const bridged = runPackage({ AZURE_TENANT_ID: "  ", ALLOW_UNSIGNED: "true" });
    expect(bridged.status).toBe(0);
    expect(bridged.output).toBe("signed=false\n");
  });

  it.skipIf(process.platform === "win32")(
    "builds unsigned only when the bridge is set and no Azure value exists",
    () => {
      const run = runPackage({ ALLOW_UNSIGNED: "true" });
      expect(run.status).toBe(0);
      expect(run.args).not.toContain("--signed");
      expect(run.args).toContain("--build-version 0.1.15");
      expect(run.output).toBe("signed=false\n");
      expect(run.stdout).toContain(
        "::warning::Building Windows installer unsigned (F5_WINDOWS_ALLOW_UNSIGNED)",
      );
      expect(run.summary).toContain("unsigned");
    },
  );

  it.skipIf(process.platform === "win32")("fails closed without signing or the bridge", () => {
    for (const env of [{}, { ALLOW_UNSIGNED: "false" }, { ALLOW_UNSIGNED: "TRUE" }]) {
      const run = runPackage(env);
      expect(run.status).toBe(1);
      expect(run.args).toBe("");
      expect(run.output).toBe("");
      expect(run.stdout).toContain(
        `::error::Missing Windows release signing configuration (${AZURE_KEYS.join(" ")})`,
      );
    }
  });

  it.skipIf(process.platform === "win32")("rejects partial signing configuration", () => {
    const run = runPackage({ ...allKeys, AZURE_CLIENT_SECRET: "" });
    expect(run.status).toBe(1);
    expect(run.args).toBe("");
    expect(run.stdout).toContain(
      "::error::Missing Windows release signing configuration (AZURE_CLIENT_SECRET)",
    );
  });

  it.skipIf(process.platform === "win32")("refuses the bridge once any Azure value exists", () => {
    for (const env of [allKeys, { AZURE_TENANT_ID: "value" }]) {
      const run = runPackage({ ...env, ALLOW_UNSIGNED: "true" });
      expect(run.status).toBe(1);
      expect(run.args).toBe("");
      expect(run.stdout).toContain(
        "::error::Windows signing is configured; delete F5_WINDOWS_ALLOW_UNSIGNED at every scope (release environment, repository, organization)",
      );
    }
  });
});
