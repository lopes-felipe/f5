// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitFixture, type GitFixture } from "./git-fixture.ts";
import {
  affectsMobileBinary,
  planTestflightRelease,
  receiptName,
  type PlanDeps,
  type PlanInput,
  type PublishedRelease,
  type Receipt,
} from "./testflight-plan.ts";

let repo: GitFixture;
let time = 1_700_000_000;
let releases: PublishedRelease[];
let receipts: Map<string, Receipt>;

const commit = (files: Record<string, string>, message = "change") => {
  for (const [path, content] of Object.entries(files)) repo.write(path, content);
  return repo.commit(message, (time += 60));
};
const beta = (tag: string, sha: string, extra: Partial<PublishedRelease> = {}) => {
  repo.git(["tag", tag, sha]);
  releases.push({ tag, draft: false, prerelease: true, ...extra });
};
const distributed = (tag: string, runNumber = 1) =>
  receipts.set(receiptName("distributed", tag), { runId: 100 + runNumber, runNumber });
const uploaded = (tag: string, runNumber: number) =>
  receipts.set(receiptName("uploaded", tag), { runId: 100 + runNumber, runNumber });
const failed = (tag: string, runNumber: number) =>
  receipts.set(receiptName("failed", tag), { runId: 100 + runNumber, runNumber });

function deps(): PlanDeps {
  const succeeds = (args: string[]) => {
    try {
      execFileSync("git", ["-C", repo.root, ...args], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  return {
    releases: () => releases,
    resolveRef: (ref) => {
      try {
        return repo.git(["rev-parse", "--verify", "--quiet", ref + "^{commit}"]) || null;
      } catch {
        return null;
      }
    },
    isAncestor: (a, b) => succeeds(["merge-base", "--is-ancestor", a, b]),
    commitCount: (sha) => Number(repo.git(["rev-list", "--count", sha])),
    changedFiles: (from, to) =>
      repo.git(["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean),
    mobileVersion: (sha) =>
      (JSON.parse(repo.git(["show", `${sha}:apps/mobile/package.json`])) as { version: string })
        .version,
    receipt: (kind, tag) => receipts.get(receiptName(kind, tag)) ?? null,
  };
}
const plan = (requestedTag?: string, extra: Partial<PlanInput> = {}) =>
  planTestflightRelease(deps(), { mainRef: "main", runNumber: 42, requestedTag, ...extra });

describe("affectsMobileBinary", () => {
  it("covers app, shared packages, dependencies and the release pipeline", () => {
    for (const path of [
      "apps/mobile/src/App.tsx",
      "packages/contracts/src/mobile/v1.ts",
      "packages/shared/src/appIdentity.ts",
      "patches/x.patch",
      "bun.lock",
      "package.json",
      "assets/icon.png",
      ".github/actions/setup/action.yml",
      ".github/workflows/release-mobile-ios.yml",
      "scripts/testflight-distribute.ts",
      "scripts/plan-testflight-release.ts",
    ])
      expect(affectsMobileBinary(path), path).toBe(true);
  });
  it("ignores host-only and server-side mobile API paths", () => {
    for (const path of [
      "apps/server/src/mobileAccess/mobileApi.ts",
      "apps/server/src/wsServer.ts",
      "apps/web/src/App.tsx",
      "apps/mobile-other/x.ts",
      "docs/release.md",
      "scripts/lib/testflight-plan.test.ts",
      "apps/web/package.json",
    ])
      expect(affectsMobileBinary(path), path).toBe(false);
  });
});

describe("planTestflightRelease", { timeout: 60_000 }, () => {
  beforeEach(() => {
    repo = createGitFixture("testflight-plan-");
    releases = [];
    receipts = new Map();
    commit({ "apps/mobile/package.json": '{"version":"0.1.0"}', "apps/server/src/index.ts": "1" });
  }, 60_000);
  afterEach(() => repo.cleanup());

  it("builds the tagged commit, not main HEAD, when nothing was distributed yet", () => {
    const tagged = commit({ "apps/mobile/src/a.ts": "1" });
    beta("v0.1.2-beta.1", tagged);
    commit({ "apps/mobile/src/a.ts": "2" }, "unreleased main commit");
    const result = plan();
    expect(result).toMatchObject({
      action: "build",
      selected: { tag: "v0.1.2-beta.1", sha: tagged },
      version: "0.1.0",
      buildNumber: 42,
      reason: "None of the 60 previous betas has a distribution receipt",
    });
  });

  it("bounds the receipt search and builds when the baseline is beyond it", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/server/src/index.ts": "2" }));
    beta("v0.1.2-beta.3", commit({ "apps/server/src/index.ts": "3" }));
    const lookups: string[] = [];
    const base = deps();
    const bounded = planTestflightRelease(
      {
        ...base,
        receipt: (kind, tag) => (lookups.push(`${kind}:${tag}`), base.receipt(kind, tag)),
      },
      { mainRef: "main", runNumber: 42, baselineLookback: 1 },
    );
    expect(bounded).toMatchObject({
      action: "build",
      reason: "None of the 1 previous betas has a distribution receipt",
    });
    expect(lookups).toEqual([
      "distributed:v0.1.2-beta.3",
      "uploaded:v0.1.2-beta.3",
      "failed:v0.1.2-beta.3",
      "distributed:v0.1.2-beta.2",
    ]);
  });

  it("ignores drafts, stable releases, odd tags and tags off main", () => {
    const base = commit({ "apps/mobile/src/a.ts": "1" });
    beta("v0.1.2-beta.1", base);
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/mobile/src/a.ts": "2" }), { draft: true });
    beta("v0.1.2", commit({ "apps/mobile/src/a.ts": "3" }), { prerelease: false });
    beta("v0.1.3-rc.1", commit({ "apps/mobile/src/a.ts": "4" }));
    repo.git(["checkout", "-q", "-b", "side", base]);
    beta("v0.1.2-beta.9", commit({ "apps/mobile/src/b.ts": "1" }));
    repo.git(["checkout", "-q", "main"]);
    expect(plan()).toMatchObject({
      action: "none",
      reason: "v0.1.2-beta.1 is already distributed",
    });
  });

  it("skips host-only and server mobile API changes", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    commit({ "apps/server/src/index.ts": "2" });
    beta("v0.1.2-beta.3", commit({ "apps/server/src/mobileAccess/mobileApi.ts": "x" }));
    expect(plan()).toMatchObject({
      action: "none",
      reason: "No mobile changes since v0.1.2-beta.1",
      selected: { tag: "v0.1.2-beta.3" },
      baseline: { tag: "v0.1.2-beta.1" },
    });
  });

  it("builds when the iPhone app changed since the last distributed beta", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/mobile/src/a.ts": "2" }));
    expect(plan()).toMatchObject({
      action: "build",
      selected: { tag: "v0.1.2-beta.2" },
      baseline: { tag: "v0.1.2-beta.1" },
      reason: "1 mobile file(s) changed since v0.1.2-beta.1: apps/mobile/src/a.ts",
    });
  });

  it("detects files moved out of the app as changes", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "same content" }));
    distributed("v0.1.2-beta.1");
    repo.git(["mv", "apps/mobile/src/a.ts", "apps/server/src/a.ts"]);
    beta("v0.1.2-beta.2", repo.commit("move", (time += 60)));
    expect(plan()).toMatchObject({ action: "build" });
  });

  it("picks up mobile changes from a failed older beta in the next host-only beta", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/mobile/src/a.ts": "2" })); // its build failed: no receipt
    beta("v0.1.2-beta.3", commit({ "apps/server/src/index.ts": "3" }));
    expect(plan()).toMatchObject({
      action: "build",
      selected: { tag: "v0.1.2-beta.3" },
      baseline: { tag: "v0.1.2-beta.1" },
    });
  });

  it("resumes distribution of an uploaded build with its recorded build number", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    uploaded("v0.1.2-beta.1", 7);
    expect(plan()).toMatchObject({
      action: "distribute",
      selected: { tag: "v0.1.2-beta.1" },
      buildNumber: 7,
      version: "0.1.0",
    });
  });

  it("does nothing once the newest beta is distributed", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    uploaded("v0.1.2-beta.1", 7);
    distributed("v0.1.2-beta.1", 7);
    expect(plan()).toMatchObject({ action: "none" });
  });

  it("forces a build for a dispatched tag without mobile changes", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/server/src/index.ts": "2" }));
    beta("v0.1.2-beta.3", commit({ "apps/server/src/index.ts": "3" }));
    expect(plan("v0.1.2-beta.2")).toMatchObject({
      action: "build",
      selected: { tag: "v0.1.2-beta.2" },
      reason: "Manual dispatch for v0.1.2-beta.2; no mobile changes since v0.1.2-beta.1",
    });
  });

  it("rejects a dispatched tag that is not a published beta on main", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    beta("v0.1.2-beta.2", commit({ "apps/mobile/src/a.ts": "2" }), { draft: true });
    expect(() => plan("v0.1.2-beta.2")).toThrow("v0.1.2-beta.2 is not a published F5 beta on main");
  });

  it("fails when published betas are not ordered by ancestry", () => {
    const base = commit({ "apps/mobile/src/a.ts": "1" });
    repo.git(["checkout", "-q", "-b", "side", base]);
    const side = commit({ "apps/mobile/src/side.ts": "1" });
    repo.git(["checkout", "-q", "main"]);
    const mainTip = commit({ "apps/mobile/src/main.ts": "1" });
    repo.git(["merge", "-q", "--no-ff", "-m", "merge", "side"]);
    beta("v0.1.2-beta.1", side);
    beta("v0.1.2-beta.2", mainTip);
    distributed("v0.1.2-beta.1");
    expect(() => plan()).toThrow(/are not ordered on main/);
    // An explicit tag resolves the ambiguity; only its own ancestors can be the baseline.
    expect(plan("v0.1.2-beta.2")).toMatchObject({
      action: "build",
      selected: { tag: "v0.1.2-beta.2", sha: mainTip },
      reason: "None of the 60 previous betas has a distribution receipt",
    });
  });

  it("detects non-ASCII paths that Git would otherwise quote", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/mobile/assets/café.png": "x" }));
    expect(plan()).toMatchObject({
      action: "build",
      reason: "1 mobile file(s) changed since v0.1.2-beta.1: apps/mobile/assets/café.png",
    });
  });

  it("keeps the earlier attempt's tag on a full rerun when a newer beta shares the iOS version", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/mobile/src/a.ts": "2" }));
    // Attempt 1 uploaded beta.2 as build 42, then distribution failed; beta.3 appeared since.
    uploaded("v0.1.2-beta.2", 42);
    failed("v0.1.2-beta.2", 42);
    beta("v0.1.2-beta.3", commit({ "apps/mobile/src/a.ts": "3" }));
    expect(plan(undefined, { pinnedTag: "v0.1.2-beta.2", manual: true })).toMatchObject({
      action: "distribute",
      selected: { tag: "v0.1.2-beta.2" },
      buildNumber: 42,
    });
    // Without the pin, beta.3 would get build 42, which already holds beta.2's binary.
    expect(plan(undefined, { manual: true })).toMatchObject({
      action: "build",
      selected: { tag: "v0.1.2-beta.3" },
    });
  });

  it("rebuilds the pinned tag when the earlier attempt never recorded an upload", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    beta("v0.1.2-beta.2", commit({ "apps/mobile/src/a.ts": "2" }));
    expect(plan(undefined, { pinnedTag: "v0.1.2-beta.1" })).toMatchObject({
      action: "build",
      selected: { tag: "v0.1.2-beta.1" },
      buildNumber: 42,
      reason: "An earlier attempt of this run planned v0.1.2-beta.1",
    });
  });

  it("backs off after a failure until a newer beta or a manual run", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    distributed("v0.1.2-beta.1");
    beta("v0.1.2-beta.2", commit({ "apps/mobile/src/a.ts": "2" }));
    failed("v0.1.2-beta.2", 40);
    expect(plan()).toMatchObject({
      action: "none",
      reason: "v0.1.2-beta.2 failed in run 140; a newer beta or a manual dispatch retries it",
    });
    expect(plan(undefined, { manual: true })).toMatchObject({ action: "build" });
    // A distribution failure after an upload in the same run also backs off.
    uploaded("v0.1.2-beta.2", 40);
    expect(plan()).toMatchObject({ action: "none" });
    expect(plan(undefined, { manual: true })).toMatchObject({
      action: "distribute",
      buildNumber: 40,
    });
    // A newer beta is planned normally.
    beta("v0.1.2-beta.3", commit({ "apps/mobile/src/a.ts": "3" }));
    expect(plan()).toMatchObject({ action: "build", selected: { tag: "v0.1.2-beta.3" } });
  });

  it("ignores a failure older than a later upload", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    failed("v0.1.2-beta.1", 40);
    uploaded("v0.1.2-beta.1", 41);
    expect(plan()).toMatchObject({ action: "distribute", buildNumber: 41 });
  });

  it("forces a fresh build number for a beta whose upload Apple rejected", () => {
    beta("v0.1.2-beta.1", commit({ "apps/mobile/src/a.ts": "1" }));
    uploaded("v0.1.2-beta.1", 7);
    failed("v0.1.2-beta.1", 7);
    expect(plan("v0.1.2-beta.1", { manual: true })).toMatchObject({
      action: "distribute",
      buildNumber: 7,
    });
    expect(plan("v0.1.2-beta.1", { manual: true, forceBuild: true })).toMatchObject({
      action: "build",
      buildNumber: 42,
      reason: "Forced build of v0.1.2-beta.1",
    });
  });

  it("does nothing before the first beta", () => {
    expect(plan()).toEqual({ action: "none", reason: "No published F5 beta on main yet" });
  });
});
