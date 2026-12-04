import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { Gh } from "./lib/github-cli.ts";
import {
  decideReviewGate,
  pullRequestsForCommit,
  readReviewGateFacts,
  removeHumanLabel,
  type ReviewGateFacts,
} from "./review-gate.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

const facts = (overrides: Partial<ReviewGateFacts> = {}): ReviewGateFacts => ({
  draft: false,
  author: "lopes-felipe",
  headRef: "f5/fix/thing",
  headSha: HEAD,
  crossRepository: false,
  maintainers: ["lopes-felipe"],
  labels: [],
  labelActors: {},
  files: [{ path: "apps/web/src/a.ts", additions: 40, deletions: 5 }],
  botReviewedShas: [HEAD],
  botCheckRuns: [],
  unresolvedBotThreads: 0,
  threadsTruncated: false,
  ...overrides,
});

const human = { labels: ["review:human"], labelActors: { "review:human": "lopes-felipe" } };
const xl = { files: [{ path: "apps/server/src/big.ts", additions: 450, deletions: 60 }] };

describe("decideReviewGate", () => {
  it("passes when CodeRabbit reviewed the head and no bot thread is open", () => {
    expect(decideReviewGate(facts())).toMatchObject({ ok: true });
  });

  it("accepts CodeRabbit's successful check run on the head as a review without comments", () => {
    expect(
      decideReviewGate(
        facts({
          botReviewedShas: [],
          botCheckRuns: [{ status: "completed", conclusion: "success", title: "Review completed" }],
        }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("fails while only an older commit was reviewed", () => {
    expect(decideReviewGate(facts({ botReviewedShas: [OLD] }))).toMatchObject({
      ok: false,
      title: "Waiting for CodeRabbit to review aaaaaaa",
    });
  });

  it("explains a rate-limited review", () => {
    const verdict = decideReviewGate(
      facts({
        botReviewedShas: [],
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
    expect(decideReviewGate(facts({ ...xl, ...human, botReviewedShas: [] })).ok).toBe(true);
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
      facts({ labels: ["review:human"], labelActors: { "review:human": "someone-else" } }),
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
    expect(decideReviewGate(facts({ botReviewedShas: [] }))).toMatchObject({ ok: false });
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
                    { label: { name: "review:human" }, actor: { login: "agent" } },
                    { label: { name: "review:human" }, actor: { login: "lopes-felipe" } },
                    {},
                  ],
                },
                reviews: {
                  nodes: [
                    { author: { login: "coderabbitai" }, commit: { oid: OLD } },
                    { author: { login: "lopes-felipe" }, commit: { oid: HEAD } },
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
      crossRepository: false,
      maintainers: ["lopes-felipe", "helper"],
      labels: ["review:human"],
      labelActors: { "review:human": "lopes-felipe" },
      files: [{ path: "a.ts", additions: 1, deletions: 2 }],
      botReviewedShas: [OLD],
      botCheckRuns: [{ status: "completed", conclusion: "neutral", title: "Review rate limited" }],
      unresolvedBotThreads: 1,
      threadsTruncated: false,
    });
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
    ]);
    expect(workflow.on.pull_request.types).toEqual(
      expect.arrayContaining(["synchronize", "labeled", "unlabeled", "ready_for_review"]),
    );
    expect(job.if).toContain("coderabbitai");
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
