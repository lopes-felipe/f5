import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { Gh } from "./lib/github-cli.ts";
import {
  decideReviewGate,
  evaluatePullRequest,
  headPushedAt,
  isHumanLabelStale,
  publishStatus,
  pullRequestsForCommit,
  readReviewGateFacts,
  removeHumanLabel,
  type ReviewGateFacts,
} from "./review-gate.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const PUSHED = "2026-12-04T10:00:00Z";
const AFTER = "2026-12-04T11:00:00Z";
const BEFORE = "2026-12-04T09:00:00Z";

const facts = (overrides: Partial<ReviewGateFacts> = {}): ReviewGateFacts => ({
  draft: false,
  author: "lopes-felipe",
  headRef: "f5/fix/thing",
  headSha: HEAD,
  headPushedAt: PUSHED,
  crossRepository: false,
  maintainers: ["lopes-felipe"],
  labels: [],
  labelEvents: {},
  files: [{ path: "apps/web/src/a.ts", additions: 40, deletions: 5 }],
  botReviews: [{ sha: HEAD, state: "COMMENTED", submittedAt: AFTER }],
  botCheckRuns: [],
  unresolvedBotThreads: 0,
  threadsTruncated: false,
  ...overrides,
});

const human = {
  labels: ["review:human"],
  labelEvents: { "review:human": { actor: "lopes-felipe", at: AFTER } },
};
const xl = { files: [{ path: "apps/server/src/big.ts", additions: 450, deletions: 60 }] };

describe("decideReviewGate", () => {
  it("passes when CodeRabbit reviewed the head and no bot thread is open", () => {
    expect(decideReviewGate(facts())).toMatchObject({ ok: true });
  });

  it("accepts CodeRabbit's successful check run on the head as a review without comments", () => {
    expect(
      decideReviewGate(
        facts({
          botReviews: [],
          botCheckRuns: [{ status: "completed", conclusion: "success", title: "Review completed" }],
        }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("fails while only an older commit was reviewed", () => {
    expect(
      decideReviewGate(
        facts({ botReviews: [{ sha: OLD, state: "COMMENTED", submittedAt: BEFORE }] }),
      ),
    ).toMatchObject({
      ok: false,
      title: "Waiting for CodeRabbit to review aaaaaaa",
    });
  });

  it("explains a rate-limited review", () => {
    const verdict = decideReviewGate(
      facts({
        botReviews: [],
        botCheckRuns: [
          { status: "completed", conclusion: "neutral", title: "Review rate limited" },
        ],
      }),
    );
    expect(verdict.ok).toBe(false);
    expect(verdict.title).toBe("CodeRabbit is rate-limited on aaaaaaa");
    expect(verdict.summary).toContain("@coderabbitai review");
  });

  it("fails on unresolved bot threads, or when threads were truncated", () => {
    expect(decideReviewGate(facts({ unresolvedBotThreads: 2 }))).toMatchObject({
      ok: false,
      title: "2 unresolved CodeRabbit thread(s)",
    });
    expect(decideReviewGate(facts({ threadsTruncated: true })).ok).toBe(false);
  });

  it("requires a human for XL pull requests, and the label satisfies it", () => {
    expect(decideReviewGate(facts(xl))).toMatchObject({
      ok: false,
      title: "510 effective changed lines need a human review",
    });
    expect(decideReviewGate(facts({ ...xl, ...human, botReviews: [] })).ok).toBe(true);
  });

  it("ignores tests and lockfiles when sizing", () => {
    expect(
      decideReviewGate(
        facts({
          files: [
            { path: "apps/web/src/a.ts", additions: 100, deletions: 0 },
            { path: "apps/web/src/a.test.ts", additions: 2000, deletions: 0 },
            { path: "bun.lock", additions: 5000, deletions: 100 },
          ],
        }),
      ).ok,
    ).toBe(true);
  });

  it("never passes a release pull request without the maintainer's label", () => {
    for (const release of [
      { headRef: "release/prepare-ec41b714" },
      { author: "f5-release-automation-lopes-felipe[bot]" },
      { files: [{ path: "release-intent.json", additions: 1, deletions: 1 }] },
    ]) {
      expect(decideReviewGate(facts(release))).toMatchObject({
        ok: false,
        title: "Release pull requests need a human review",
      });
      expect(decideReviewGate(facts({ ...release, ...human })).ok).toBe(true);
    }
  });

  it("only accepts the label from a maintainer", () => {
    const verdict = decideReviewGate(
      facts({
        labels: ["review:human"],
        labelEvents: { "review:human": { actor: "someone-else", at: AFTER } },
      }),
    );
    expect(verdict).toMatchObject({
      ok: false,
      title: "`review:human` was not added by a maintainer",
    });
  });

  it("fails drafts, forks and unsizeable PRs", () => {
    expect(decideReviewGate(facts({ draft: true, ...human })).ok).toBe(false);
    expect(decideReviewGate(facts({ crossRepository: true })).ok).toBe(false);
    expect(
      decideReviewGate(
        facts({
          files: Array.from({ length: 3000 }, (_, i) => ({
            path: `f${i}.ts`,
            additions: 0,
            deletions: 0,
          })),
        }),
      ).ok,
    ).toBe(false);
  });

  it("fails without any CodeRabbit review", () => {
    expect(decideReviewGate(facts({ botReviews: [] }))).toMatchObject({ ok: false });
  });

  it("ignores a label added before the head was pushed, or when the push time is unknown", () => {
    const stale = {
      ...xl,
      ...human,
      labelEvents: { "review:human": { actor: "lopes-felipe", at: BEFORE } },
    };
    expect(isHumanLabelStale(facts(stale))).toBe(true);
    expect(decideReviewGate(facts(stale))).toMatchObject({ ok: false });
    expect(isHumanLabelStale(facts({ ...xl, ...human, headPushedAt: null }))).toBe(true);
    expect(isHumanLabelStale(facts({ ...xl, ...human }))).toBe(false);
    expect(isHumanLabelStale(facts())).toBe(false);
  });

  it("fails while CodeRabbit's latest decision requests changes", () => {
    const requested = { sha: HEAD, state: "CHANGES_REQUESTED", submittedAt: PUSHED };
    expect(decideReviewGate(facts({ botReviews: [requested] }))).toMatchObject({
      ok: false,
      title: "CodeRabbit requested changes",
    });
    // A later comment leaves the request in place; a later approval clears it.
    const comment = { sha: HEAD, state: "COMMENTED", submittedAt: AFTER };
    expect(decideReviewGate(facts({ botReviews: [requested, comment] })).ok).toBe(false);
    const approval = { sha: HEAD, state: "APPROVED", submittedAt: AFTER };
    expect(decideReviewGate(facts({ botReviews: [requested, approval] })).ok).toBe(true);
  });

  it("passes PRs CodeRabbit never reviews, except dependency changes", () => {
    const filtered = (path: string) =>
      facts({ botReviews: [], files: [{ path, additions: 3, deletions: 1 }] });
    expect(decideReviewGate(filtered("changes/fixed/thing.md")).ok).toBe(true);
    expect(decideReviewGate(filtered("upstream/intervals/x.json")).ok).toBe(true);
    expect(decideReviewGate(filtered("bun.lock"))).toMatchObject({
      ok: false,
      title: "Dependency changes need a human review",
    });
  });
});

describe("readReviewGateFacts", () => {
  it("maps GraphQL, files and CodeRabbit check runs into facts", async () => {
    const gh: Gh = async (args) => {
      if (args[1] === "graphql") {
        return JSON.stringify({
          data: {
            repository: {
              owner: { login: "lopes-felipe" },
              pullRequest: {
                state: "OPEN",
                isDraft: false,
                headRefName: "f5/fix/thing",
                headRefOid: HEAD,
                isCrossRepository: false,
                author: { login: "lopes-felipe" },
                labels: { nodes: [{ name: "review:human" }] },
                timelineItems: {
                  nodes: [
                    {
                      createdAt: BEFORE,
                      label: { name: "review:human" },
                      actor: { login: "agent" },
                    },
                    { createdAt: AFTER, afterCommit: { oid: OLD } },
                    {
                      createdAt: AFTER,
                      label: { name: "review:human" },
                      actor: { login: "lopes-felipe" },
                    },
                    {},
                  ],
                },
                reviews: {
                  nodes: [
                    {
                      author: { login: "coderabbitai" },
                      commit: { oid: OLD },
                      state: "CHANGES_REQUESTED",
                      submittedAt: BEFORE,
                    },
                    {
                      author: { login: "lopes-felipe" },
                      commit: { oid: HEAD },
                      state: "APPROVED",
                      submittedAt: AFTER,
                    },
                  ],
                },
                reviewThreads: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    {
                      isResolved: false,
                      comments: { nodes: [{ author: { login: "coderabbitai" } }] },
                    },
                    {
                      isResolved: true,
                      comments: { nodes: [{ author: { login: "coderabbitai" } }] },
                    },
                    {
                      isResolved: false,
                      comments: { nodes: [{ author: { login: "lopes-felipe" } }] },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      if (args.some((arg) => arg.includes("/files"))) {
        return JSON.stringify([[{ filename: "a.ts", additions: 1, deletions: 2 }]]);
      }
      if (args.some((arg) => arg.includes("/actions/runs?head_sha=" + HEAD))) {
        return JSON.stringify({
          workflow_runs: [{ created_at: "2026-12-04T10:05:00Z" }, { created_at: PUSHED }],
        });
      }
      return JSON.stringify({
        check_runs: [
          {
            status: "completed",
            conclusion: "neutral",
            app: { slug: "coderabbitai" },
            output: { title: "Review rate limited" },
          },
          {
            status: "completed",
            conclusion: "success",
            app: { slug: "github-actions" },
            output: { title: "CI" },
          },
        ],
      });
    };
    const { state, facts: read } = await readReviewGateFacts("lopes-felipe/f5", 9, gh, ["helper"]);
    expect(state).toBe("OPEN");
    expect(read).toEqual({
      draft: false,
      author: "lopes-felipe",
      headRef: "f5/fix/thing",
      headSha: HEAD,
      headPushedAt: PUSHED,
      crossRepository: false,
      maintainers: ["lopes-felipe", "helper"],
      labels: ["review:human"],
      labelEvents: { "review:human": { actor: "lopes-felipe", at: AFTER } },
      files: [{ path: "a.ts", additions: 1, deletions: 2 }],
      botReviews: [{ sha: OLD, state: "CHANGES_REQUESTED", submittedAt: BEFORE }],
      botCheckRuns: [{ status: "completed", conclusion: "neutral", title: "Review rate limited" }],
      unresolvedBotThreads: 1,
      threadsTruncated: false,
    });
  });
});

describe("headPushedAt", () => {
  it("uses the first run for the head, or a later force push to it", () => {
    expect(headPushedAt(HEAD, [AFTER, PUSHED], [])).toBe(PUSHED);
    const forcePush = { createdAt: AFTER, afterCommit: { oid: HEAD } };
    expect(headPushedAt(HEAD, [PUSHED], [forcePush])).toBe(AFTER);
    expect(headPushedAt(HEAD, [AFTER], [{ ...forcePush, createdAt: BEFORE }])).toBe(AFTER);
    expect(headPushedAt(HEAD, [], [forcePush])).toBe(AFTER);
    expect(headPushedAt(HEAD, [], [])).toBeNull();
  });
});

describe("evaluatePullRequest", () => {
  const graphql = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      data: {
        repository: {
          owner: { login: "lopes-felipe" },
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            headRefName: "f5/fix/thing",
            headRefOid: HEAD,
            isCrossRepository: false,
            author: { login: "lopes-felipe" },
            labels: { nodes: [] },
            timelineItems: { nodes: [] },
            reviews: {
              nodes: [
                {
                  author: { login: "coderabbitai" },
                  commit: { oid: HEAD },
                  state: "COMMENTED",
                  submittedAt: AFTER,
                },
              ],
            },
            reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            ...overrides,
          },
        },
      },
    });
  const fakeGh =
    (pull: string, calls: (readonly string[])[], failOn?: string): Gh =>
    async (args) => {
      calls.push(args);
      if (failOn && args.some((arg) => arg.includes(failOn))) throw new Error("HTTP 502");
      if (args[1] === "graphql") return pull;
      if (args.some((arg) => arg.includes("/files"))) {
        return JSON.stringify([[{ filename: "apps/web/a.ts", additions: 5, deletions: 0 }]]);
      }
      if (args.some((arg) => arg.includes("/actions/runs"))) {
        return JSON.stringify({ workflow_runs: [{ created_at: PUSHED }] });
      }
      if (args.some((arg) => arg.includes("/check-runs")))
        return JSON.stringify({ check_runs: [] });
      return "{}";
    };
  const states = (calls: (readonly string[])[]) =>
    calls.filter((args) => args[1]?.includes("/statuses/")).map((args) => args[3]);

  it("publishes pending, then the verdict", async () => {
    const calls: (readonly string[])[] = [];
    const verdict = await evaluatePullRequest("o/r", 1, { gh: fakeGh(graphql(), calls) });
    expect(verdict?.ok).toBe(true);
    expect(states(calls)).toEqual(["state=pending", "state=success"]);
  });

  it("removes a stale label and judges without it", async () => {
    const calls: (readonly string[])[] = [];
    const pull = graphql({
      labels: { nodes: [{ name: "review:human" }] },
      timelineItems: {
        nodes: [
          { createdAt: BEFORE, label: { name: "review:human" }, actor: { login: "lopes-felipe" } },
        ],
      },
    });
    const verdict = await evaluatePullRequest("o/r", 1, { gh: fakeGh(pull, calls) });
    expect(verdict?.title).toContain("CodeRabbit reviewed");
    expect(calls.some((args) => args.includes("DELETE"))).toBe(true);
  });

  it("replaces pending with an error when evaluation fails", async () => {
    const calls: (readonly string[])[] = [];
    await expect(
      evaluatePullRequest("o/r", 1, { gh: fakeGh(graphql(), calls, "/check-runs") }),
    ).rejects.toThrow("HTTP 502");
    // The check-runs read happens before pending; a failure after pending publishes error.
    const late: (readonly string[])[] = [];
    const pull = graphql({
      labels: { nodes: [{ name: "review:human" }] },
      timelineItems: {
        nodes: [
          { createdAt: BEFORE, label: { name: "review:human" }, actor: { login: "lopes-felipe" } },
        ],
      },
    });
    await expect(
      evaluatePullRequest("o/r", 1, { gh: fakeGh(pull, late, "/labels/") }),
    ).rejects.toThrow("HTTP 502");
    expect(states(late)).toEqual(["state=pending", "state=error"]);
  });

  it("truncates long descriptions to GitHub's limit", async () => {
    const calls: (readonly string[])[] = [];
    await publishStatus("o/r", HEAD, "failure", "x".repeat(200), undefined, fakeGh("", calls));
    const description = calls[0]!.find((arg) => arg.startsWith("description="))!;
    expect(description.length).toBe("description=".length + 140);
  });
});

describe("API helpers", () => {
  it("finds open same-repository pull requests whose head is the commit", async () => {
    const gh: Gh = async () =>
      JSON.stringify([
        { number: 1, state: "open", head: { sha: HEAD }, base: { repo: { full_name: "o/r" } } },
        { number: 2, state: "closed", head: { sha: HEAD }, base: { repo: { full_name: "o/r" } } },
        { number: 3, state: "open", head: { sha: OLD }, base: { repo: { full_name: "o/r" } } },
      ]);
    expect(await pullRequestsForCommit("o/r", HEAD, gh)).toEqual([1]);
  });

  it("treats a missing label as already removed", async () => {
    const missing: Gh = async () => {
      throw new Error("gh api exited 1: HTTP 404 Label does not exist");
    };
    expect(await removeHumanLabel("o/r", 1, missing)).toBe(false);
    expect(await removeHumanLabel("o/r", 1, async () => "{}")).toBe(true);
  });
});

describe("review-gate workflow", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/review-gate.yml", import.meta.url), "utf8"),
  );
  const job = workflow.jobs.evaluate;

  it("reruns on every event that can change the verdict", () => {
    // pull_request_review_thread is a webhook, not a workflow trigger (actionlint rejects it).
    expect(Object.keys(workflow.on).sort()).toEqual([
      "check_run",
      "pull_request",
      "pull_request_review",
      "workflow_dispatch",
    ]);
    expect(workflow.on.pull_request.types).toEqual(
      expect.arrayContaining(["synchronize", "labeled", "unlabeled", "ready_for_review", "edited"]),
    );
    expect(job.if).toContain("coderabbitai");
    expect(job.if).toContain("github.event.changes.base");
  });

  it("publishes a commit status, passes the maintainer list and skips fork events", () => {
    expect(job.permissions.statuses).toBe("write");
    expect(job.permissions.checks).toBe("read");
    const run = job.steps.find((step: { run?: string }) => step.run?.includes("review-gate.ts"));
    expect(run.env.REVIEW_GATE_MAINTAINERS).toBe("${{ vars.REVIEW_GATE_MAINTAINERS }}");
    expect(run.env.PR_NUMBERS).toContain("inputs.pr");
    expect(job.if).toContain("head.repo.full_name == github.repository");
  });

  it("runs the default branch's script without persisting credentials, and never cancels", () => {
    expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
    // The job publishes `Review gate` itself; a job with that name would add a second check.
    expect(job.name).not.toBe("Review gate");
    const checkout = job.steps.find((step: { uses?: string }) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("${{ github.event.repository.default_branch }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(job["timeout-minutes"]).toBeLessThanOrEqual(5);
  });
});
