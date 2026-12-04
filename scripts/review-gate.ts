// Publishes the `Review gate` check on a pull request's head commit. It passes once CodeRabbit
// has reviewed that commit and every thread it opened is resolved, or when a maintainer adds
// the `review:human` label. Release PRs, forks and XL PRs need the label. Runs from the
// default branch's code and reads only API data.
import { pathToFileURL } from "node:url";
import { runGh, type Gh } from "./lib/github-cli.ts";
import { effectiveLines, HUMAN_REVIEW_LINES, type SizedFile } from "./lib/pr-size.ts";
import { readPullRequestFiles } from "./pr-size.ts";

export const CHECK_NAME = "Review gate";
export const HUMAN_LABEL = "review:human";
export const BOT_LOGIN = "coderabbitai";
/** The files API stops at 3,000 entries, so a full page cannot be sized reliably. */
const FILES_API_LIMIT = 3000;

export interface CodeRabbitCheckRun {
  status: string;
  conclusion: string | null;
  title: string | null;
}

export interface ReviewGateFacts {
  draft: boolean;
  author: string;
  headRef: string;
  headSha: string;
  crossRepository: boolean;
  maintainers: readonly string[];
  labels: readonly string[];
  /** Who added each current label most recently. */
  labelActors: Readonly<Record<string, string>>;
  files: readonly SizedFile[];
  /** Commits CodeRabbit submitted a review on. */
  botReviewedShas: readonly string[];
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

export function decideReviewGate(facts: ReviewGateFacts): ReviewGateVerdict {
  const labelHint = `A maintainer can add the \`${HUMAN_LABEL}\` label after reviewing it.`;
  if (facts.draft) return fail("Draft pull request", "Mark the pull request ready for review.");

  const labelActor = facts.labelActors[HUMAN_LABEL];
  if (facts.labels.includes(HUMAN_LABEL)) {
    if (labelActor && facts.maintainers.includes(labelActor)) {
      return pass(
        `Reviewed by ${labelActor}`,
        `The \`${HUMAN_LABEL}\` label was added by ${labelActor}.`,
      );
    }
    return fail(
      `\`${HUMAN_LABEL}\` was not added by a maintainer`,
      `Only ${facts.maintainers.join(", ")} can approve with \`${HUMAN_LABEL}\`; it was added by ${labelActor ?? "an unknown actor"}.`,
    );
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

  const short = facts.headSha.slice(0, 7);
  const reviewedHead =
    facts.botReviewedShas.includes(facts.headSha) ||
    facts.botCheckRuns.some((run) => run.status === "completed" && run.conclusion === "success");
  if (!reviewedHead) {
    const rateLimited = facts.botCheckRuns.some((run) => /rate limit/i.test(run.title ?? ""));
    return rateLimited
      ? fail(
          `CodeRabbit is rate-limited on ${short}`,
          `CodeRabbit skipped ${short} because the free review limit was reached. Comment \`@coderabbitai review\` once the limit resets (CodeRabbit's comment says when). ${labelHint}`,
        )
      : fail(
          `Waiting for CodeRabbit to review ${short}`,
          `The gate reruns when CodeRabbit finishes. If it skipped this commit, comment \`@coderabbitai review\`. ${labelHint}`,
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
    nodes: ({ label?: { name: string }; actor?: { login: string } | null } | null)[];
  };
  reviews: {
    nodes: ({ author: { login: string } | null; commit: { oid: string } | null } | null)[];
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
      labels(first: 50) { nodes { name } }
      timelineItems(itemTypes: [LABELED_EVENT], last: 100) {
        nodes { ... on LabeledEvent { label { name } actor { login } } }
      }
      reviews(last: 100) { nodes { author { login } commit { oid } } }
      reviewThreads(first: 100) {
        pageInfo { hasNextPage }
        nodes { isResolved comments(first: 1) { nodes { author { login } } } }
      }
    }
  }
}`;

export function factsFromApi(
  pull: GraphQlPullRequest,
  owner: string,
  files: readonly SizedFile[],
  checkRuns: readonly CodeRabbitCheckRun[],
  extraMaintainers: readonly string[] = [],
): ReviewGateFacts {
  const labelActors: Record<string, string> = {};
  for (const event of pull.timelineItems.nodes) {
    if (event?.label && event.actor) labelActors[event.label.name] = event.actor.login;
  }
  return {
    draft: pull.isDraft,
    author: pull.author?.login ?? "",
    headRef: pull.headRefName,
    headSha: pull.headRefOid,
    crossRepository: pull.isCrossRepository,
    maintainers: [...new Set([owner, ...extraMaintainers])],
    labels: pull.labels.nodes.map((label) => label.name),
    labelActors,
    files,
    botReviewedShas: pull.reviews.nodes.flatMap((review) =>
      review?.commit && review.author && botName(review.author.login) === BOT_LOGIN
        ? [review.commit.oid]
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
  return {
    state: pull.state,
    facts: factsFromApi(
      pull,
      response.data.repository.owner.login,
      files,
      checkRuns,
      extraMaintainers,
    ),
  };
}

export async function publishVerdict(
  repository: string,
  headSha: string,
  verdict: ReviewGateVerdict,
  gh: Gh = runGh,
): Promise<void> {
  await gh([
    "api",
    `repos/${repository}/check-runs`,
    "-f",
    `name=${CHECK_NAME}`,
    "-f",
    `head_sha=${headSha}`,
    "-f",
    "status=completed",
    "-f",
    `conclusion=${verdict.ok ? "success" : "failure"}`,
    "-f",
    `output[title]=${verdict.title}`,
    "-f",
    `output[summary]=${verdict.summary}`,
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
  for (const number of numbers) {
    // A push after a human review makes that review stale, like a dismissed approval.
    if (process.env.DISMISS_HUMAN_LABEL === "1") await removeHumanLabel(repository, number);
    const { state, facts } = await readReviewGateFacts(repository, number, runGh, extraMaintainers);
    if (state !== "OPEN") {
      console.log(`#${number} is ${state.toLowerCase()}; skipped.`);
      continue;
    }
    const verdict = decideReviewGate(facts);
    await publishVerdict(repository, facts.headSha, verdict);
    console.log(
      `#${number} ${facts.headSha.slice(0, 7)}: ${verdict.ok ? "PASS" : "FAIL"} ${verdict.title}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
