// Publishes the `Review gate` commit status on a pull request's head commit. It passes once
// CodeRabbit has reviewed that commit without requesting changes and every thread it opened is
// resolved, or when a maintainer added the `review:human` label after the head was pushed.
// Release PRs, forks, dependency-only and XL PRs need the label. Runs from the default
// branch's code and reads only API data. It is a guardrail for agents, not a security
// boundary: see docs/ci.md#review-gate.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import {
  effectiveLines,
  HUMAN_REVIEW_LINES,
  isUnreviewedFile,
  type SizedFile,
} from "./lib/pr-size.ts";
import { readPullRequestFiles } from "./pr-size.ts";

export const CHECK_NAME = "Review gate";
export const HUMAN_LABEL = "review:human";
export const BOT_LOGIN = "coderabbitai";
/** The files API stops at 3,000 entries, so a full page cannot be sized reliably. */
const FILES_API_LIMIT = 3000;
/** Commit status descriptions are cut off by GitHub past this length. */
const DESCRIPTION_LIMIT = 140;
const LOCKFILE = /(^|\/)(bun\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock)$/;

export interface CodeRabbitCheckRun {
  status: string;
  conclusion: string | null;
  title: string | null;
}

export interface BotReview {
  sha: string;
  /** APPROVED, CHANGES_REQUESTED, COMMENTED or DISMISSED. */
  state: string;
  submittedAt: string;
}

export interface ReviewGateFacts {
  draft: boolean;
  author: string;
  headRef: string;
  headSha: string;
  /**
   * When the head commit became the PR's head: the first workflow run for it, or a later force
   * push. Null when unknown, which makes a `review:human` label count as stale.
   */
  headPushedAt: string | null;
  crossRepository: boolean;
  maintainers: readonly string[];
  labels: readonly string[];
  /** Who added each current label most recently, and when. */
  labelEvents: Readonly<Record<string, { actor: string; at: string }>>;
  files: readonly SizedFile[];
  /** CodeRabbit's reviews, oldest first. */
  botReviews: readonly BotReview[];
  /** CodeRabbit's check runs on the head commit. */
  botCheckRuns: readonly CodeRabbitCheckRun[];
  unresolvedBotThreads: number;
  /** More review threads exist than were read. */
  threadsTruncated: boolean;
}

export interface ReviewGateVerdict {
  ok: boolean;
  title: string;
  summary: string;
}

const botName = (login: string) => login.replace(/\[bot\]$/, "");
const pass = (title: string, summary = title): ReviewGateVerdict => ({ ok: true, title, summary });
const fail = (title: string, summary = title): ReviewGateVerdict => ({ ok: false, title, summary });

export function isReleasePullRequest(facts: Pick<ReviewGateFacts, "headRef" | "author" | "files">) {
  return (
    facts.headRef.startsWith("release/prepare-") ||
    botName(facts.author).startsWith("f5-release-automation") ||
    facts.files.some((file) => file.path === "release-intent.json")
  );
}

/**
 * Whether the `review:human` label predates the head commit. An approval covers the code the
 * maintainer read, so a push after it makes it stale, like a dismissed review. Decided from
 * timestamps rather than from which event ran, so reruns and dropped runs agree.
 */
export function isHumanLabelStale(facts: ReviewGateFacts): boolean {
  if (!facts.labels.includes(HUMAN_LABEL)) return false;
  const added = facts.labelEvents[HUMAN_LABEL]?.at;
  if (!added || !facts.headPushedAt) return true;
  return Date.parse(added) < Date.parse(facts.headPushedAt);
}

export function decideReviewGate(facts: ReviewGateFacts): ReviewGateVerdict {
  const labelHint = `A maintainer can add the \`${HUMAN_LABEL}\` label after reviewing it.`;
  if (facts.draft) return fail("Draft pull request", "Mark the pull request ready for review.");

  const label = facts.labelEvents[HUMAN_LABEL];
  if (facts.labels.includes(HUMAN_LABEL)) {
    if (!label || !facts.maintainers.includes(label.actor)) {
      return fail(
        `\`${HUMAN_LABEL}\` was not added by a maintainer`,
        `Only ${facts.maintainers.join(", ")} can approve with \`${HUMAN_LABEL}\`; it was added by ${label?.actor ?? "an unknown actor"}.`,
      );
    }
    if (!isHumanLabelStale(facts)) {
      return pass(
        `Reviewed by ${label.actor}`,
        `The \`${HUMAN_LABEL}\` label was added by ${label.actor} after the head commit was pushed.`,
      );
    }
    // A stale label falls through to the bot rules; the caller removes it.
  }

  if (isReleasePullRequest(facts)) {
    return fail("Release pull requests need a human review", labelHint);
  }
  if (facts.crossRepository) {
    return fail("Pull requests from forks need a human review", labelHint);
  }
  if (facts.files.length >= FILES_API_LIMIT) {
    return fail("Too many files to size", labelHint);
  }
  const lines = effectiveLines(facts.files);
  if (lines >= HUMAN_REVIEW_LINES) {
    return fail(
      `${lines} effective changed lines need a human review`,
      `Pull requests at or above ${HUMAN_REVIEW_LINES} effective changed lines (size:XL) need a human review; split it into a stack of smaller PRs, or ${labelHint.charAt(0).toLowerCase()}${labelHint.slice(1)}`,
    );
  }
  // CodeRabbit skips every file its path filters exclude, so it would never review these.
  if (facts.files.length > 0 && facts.files.every((file) => isUnreviewedFile(file.path))) {
    if (facts.files.some((file) => LOCKFILE.test(file.path))) {
      return fail("Dependency changes need a human review", labelHint);
    }
    return pass("Only generated or bookkeeping files changed; nothing for CodeRabbit to review");
  }

  const short = facts.headSha.slice(0, 7);
  const headReviews = facts.botReviews.filter((review) => review.sha === facts.headSha);
  // A successful CodeRabbit check without any review on the head is a review without comments.
  const reviewedHead =
    headReviews.length > 0 ||
    facts.botCheckRuns.some((run) => run.status === "completed" && run.conclusion === "success");
  if (!reviewedHead) {
    const rateLimited = facts.botCheckRuns.some((run) => /rate limit/i.test(run.title ?? ""));
    return rateLimited
      ? fail(
          `CodeRabbit is rate-limited on ${short}`,
          `CodeRabbit skipped ${short} because its review limit was reached. Comment \`@coderabbitai review\` once the limit resets (CodeRabbit's comment says when). ${labelHint}`,
        )
      : fail(
          `Waiting for CodeRabbit to review ${short}`,
          `The gate reruns when CodeRabbit submits its review. If it skipped this commit, comment \`@coderabbitai review\`. ${labelHint}`,
        );
  }
  // As in GitHub's own review decision, the latest approving or blocking review counts;
  // comments leave it unchanged. request_changes_workflow approves once threads are resolved.
  const decision = facts.botReviews
    .filter((review) => ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state))
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt))
    .at(-1);
  if (decision?.state === "CHANGES_REQUESTED") {
    return fail(
      "CodeRabbit requested changes",
      "Address the findings in CodeRabbit's review, including any in the review body, then resolve its threads; CodeRabbit approves once they are resolved.",
    );
  }
  if (facts.threadsTruncated) {
    return fail("Too many review threads to check", labelHint);
  }
  if (facts.unresolvedBotThreads > 0) {
    return fail(
      `${facts.unresolvedBotThreads} unresolved CodeRabbit thread(s)`,
      "Fix each finding or reply with the reason it does not apply, then resolve the thread.",
    );
  }
  return pass(`CodeRabbit reviewed ${short} and every thread is resolved`);
}

interface GraphQlPullRequest {
  state: string;
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  author: { login: string } | null;
  labels: { nodes: { name: string }[] };
  timelineItems: {
    nodes: ({
      __typename?: string;
      createdAt?: string;
      label?: { name: string };
      actor?: { login: string } | null;
      afterCommit?: { oid: string } | null;
    } | null)[];
  };
  reviews: {
    nodes: ({
      author: { login: string } | null;
      commit: { oid: string } | null;
      state: string;
      submittedAt: string | null;
    } | null)[];
  };
  reviewThreads: {
    pageInfo: { hasNextPage: boolean };
    nodes: ({
      isResolved: boolean;
      comments: { nodes: ({ author: { login: string } | null } | null)[] };
    } | null)[];
  };
}

const QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    owner { login }
    pullRequest(number: $number) {
      state isDraft headRefName headRefOid isCrossRepository
      author { login }
      labels(first: 100) { nodes { name } }
      timelineItems(itemTypes: [LABELED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT], last: 100) {
        nodes {
          __typename
          ... on LabeledEvent { createdAt label { name } actor { login } }
          ... on HeadRefForcePushedEvent { createdAt afterCommit { oid } }
        }
      }
      reviews(last: 100) { nodes { author { login } commit { oid } state submittedAt } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { isResolved comments(first: 1) { nodes { author { login } } } }
      }
    }
  }
}`;

/**
 * When `headSha` became the head: the earliest workflow run GitHub created for it (every push
 * starts CI), moved later by a force push to it, which can reuse an older commit.
 */
export function headPushedAt(
  headSha: string,
  runCreatedAts: readonly string[],
  timeline: GraphQlPullRequest["timelineItems"]["nodes"],
): string | null {
  const firstRun = [...runCreatedAts].sort()[0] ?? null;
  const forcePush = timeline
    .filter((event) => event?.afterCommit?.oid === headSha && event.createdAt)
    .map((event) => event!.createdAt!)
    .sort()
    .at(-1);
  if (!firstRun) return forcePush ?? null;
  return forcePush && forcePush > firstRun ? forcePush : firstRun;
}

export function factsFromApi(
  pull: GraphQlPullRequest,
  owner: string,
  files: readonly SizedFile[],
  checkRuns: readonly CodeRabbitCheckRun[],
  runCreatedAts: readonly string[],
  extraMaintainers: readonly string[] = [],
): ReviewGateFacts {
  const labelEvents: Record<string, { actor: string; at: string }> = {};
  for (const event of pull.timelineItems.nodes) {
    if (event?.label && event.actor && event.createdAt) {
      labelEvents[event.label.name] = { actor: event.actor.login, at: event.createdAt };
    }
  }
  return {
    draft: pull.isDraft,
    author: pull.author?.login ?? "",
    headRef: pull.headRefName,
    headSha: pull.headRefOid,
    headPushedAt: headPushedAt(pull.headRefOid, runCreatedAts, pull.timelineItems.nodes),
    crossRepository: pull.isCrossRepository,
    maintainers: [...new Set([owner, ...extraMaintainers])],
    labels: pull.labels.nodes.map((label) => label.name),
    labelEvents,
    files,
    botReviews: pull.reviews.nodes.flatMap((review) =>
      review?.commit && review.author && botName(review.author.login) === BOT_LOGIN
        ? [{ sha: review.commit.oid, state: review.state, submittedAt: review.submittedAt ?? "" }]
        : [],
    ),
    botCheckRuns: checkRuns,
    unresolvedBotThreads: pull.reviewThreads.nodes.filter((thread) => {
      const starter = thread?.comments.nodes[0]?.author?.login;
      return thread && !thread.isResolved && starter && botName(starter) === BOT_LOGIN;
    }).length,
    threadsTruncated: pull.reviewThreads.pageInfo.hasNextPage,
  };
}

export async function readReviewGateFacts(
  repository: string,
  number: number,
  gh: Gh = runGh,
  extraMaintainers: readonly string[] = [],
): Promise<{ state: string; facts: ReviewGateFacts }> {
  const [owner, name] = repository.split("/") as [string, string];
  const response = JSON.parse(
    await gh([
      "api",
      "graphql",
      "-f",
      `query=${QUERY}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ]),
  ) as {
    data: { repository: { owner: { login: string }; pullRequest: GraphQlPullRequest } };
  };
  const pull = response.data.repository.pullRequest;
  const files = await readPullRequestFiles(repository, number, gh);
  const runs = JSON.parse(
    await gh(["api", `repos/${repository}/commits/${pull.headRefOid}/check-runs?per_page=100`]),
  ) as {
    check_runs: {
      status: string;
      conclusion: string | null;
      app: { slug: string } | null;
      output: { title: string | null } | null;
    }[];
  };
  const checkRuns = runs.check_runs
    .filter((run) => run.app?.slug === BOT_LOGIN)
    .map((run) => ({
      status: run.status,
      conclusion: run.conclusion,
      title: run.output?.title ?? null,
    }));
  const workflowRuns = JSON.parse(
    await gh(["api", `repos/${repository}/actions/runs?head_sha=${pull.headRefOid}&per_page=100`]),
  ) as { workflow_runs: { created_at: string }[] };
  return {
    state: pull.state,
    facts: factsFromApi(
      pull,
      response.data.repository.owner.login,
      files,
      checkRuns,
      workflowRuns.workflow_runs.map((run) => run.created_at),
      extraMaintainers,
    ),
  };
}

export type StatusState = "pending" | "success" | "failure" | "error";

/**
 * Publishes the verdict as a commit status. Statuses written with GITHUB_TOKEN satisfy a
 * required check by context name; check runs it creates can attach to an older check suite and
 * leave the requirement "Expected".
 */
export async function publishStatus(
  repository: string,
  headSha: string,
  state: StatusState,
  description: string,
  targetUrl: string | undefined,
  gh: Gh = runGh,
): Promise<void> {
  const text =
    description.length > DESCRIPTION_LIMIT
      ? `${description.slice(0, DESCRIPTION_LIMIT - 1)}…`
      : description;
  await gh([
    "api",
    `repos/${repository}/statuses/${headSha}`,
    "-f",
    `state=${state}`,
    "-f",
    `context=${CHECK_NAME}`,
    "-f",
    `description=${text}`,
    ...(targetUrl ? ["-f", `target_url=${targetUrl}`] : []),
  ]);
}

export async function removeHumanLabel(
  repository: string,
  number: number,
  gh: Gh = runGh,
): Promise<boolean> {
  try {
    await gh([
      "api",
      "-X",
      "DELETE",
      `repos/${repository}/issues/${number}/labels/${encodeURIComponent(HUMAN_LABEL)}`,
    ]);
    return true;
  } catch (error) {
    // 404: the label was not on the pull request.
    if (/\b404\b|Not Found|Label does not exist/.test(String(error))) return false;
    throw error;
  }
}

/** Open pull requests whose head is `sha`, for events that carry only a commit. */
export async function pullRequestsForCommit(
  repository: string,
  sha: string,
  gh: Gh = runGh,
): Promise<number[]> {
  const pulls = JSON.parse(await gh(["api", `repos/${repository}/commits/${sha}/pulls`])) as {
    number: number;
    state: string;
    head: { sha: string };
    base: { repo: { full_name: string } };
  }[];
  return pulls
    .filter(
      (pull) =>
        pull.state === "open" && pull.head.sha === sha && pull.base.repo.full_name === repository,
    )
    .map((pull) => pull.number);
}

/** Evaluates one PR: pending first, so a crash never leaves an earlier success standing. */
export async function evaluatePullRequest(
  repository: string,
  number: number,
  options: { gh?: Gh; extraMaintainers?: readonly string[]; targetUrl?: string | undefined } = {},
): Promise<ReviewGateVerdict | null> {
  const gh = options.gh ?? runGh;
  let { state, facts } = await readReviewGateFacts(
    repository,
    number,
    gh,
    options.extraMaintainers,
  );
  if (state !== "OPEN") {
    console.log(`#${number} is ${state.toLowerCase()}; skipped.`);
    return null;
  }
  const headSha = facts.headSha;
  await publishStatus(repository, headSha, "pending", "Evaluating", options.targetUrl, gh);
  try {
    if (isHumanLabelStale(facts)) {
      // Removal is for display: the verdict already ignores a stale label.
      await removeHumanLabel(repository, number, gh);
      facts = { ...facts, labels: facts.labels.filter((label) => label !== HUMAN_LABEL) };
    }
    const verdict = decideReviewGate(facts);
    await publishStatus(
      repository,
      headSha,
      verdict.ok ? "success" : "failure",
      verdict.title,
      options.targetUrl,
      gh,
    );
    console.log(
      `#${number} ${headSha.slice(0, 7)}: ${verdict.ok ? "PASS" : "FAIL"} ${verdict.title}`,
    );
    console.log(verdict.summary);
    return verdict;
  } catch (error) {
    await publishStatus(
      repository,
      headSha,
      "error",
      "The review gate failed; rerun it",
      options.targetUrl,
      gh,
    ).catch(() => {});
    throw error;
  }
}

async function main(): Promise<void> {
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("GITHUB_REPOSITORY is required");
  const numbers = (process.env.PR_NUMBERS ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter((number) => Number.isInteger(number) && number > 0);
  if (numbers.length === 0 && process.env.HEAD_SHA) {
    numbers.push(...(await pullRequestsForCommit(repository, process.env.HEAD_SHA)));
  }
  if (numbers.length === 0) {
    console.log("No open pull request to evaluate.");
    return;
  }
  const extraMaintainers = (process.env.REVIEW_GATE_MAINTAINERS ?? "")
    .split(/[\s,]+/)
    .filter(Boolean);
  const targetUrl =
    process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : undefined;
  for (const number of numbers) {
    const verdict = await evaluatePullRequest(repository, number, { extraMaintainers, targetUrl });
    if (verdict && process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `### #${number}: ${verdict.ok ? "pass" : "fail"}: ${verdict.title}\n\n${verdict.summary}\n\n`,
      );
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
