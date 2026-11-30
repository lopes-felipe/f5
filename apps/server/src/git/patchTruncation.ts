import { unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

export const REVIEW_PATCH_LIMIT_BYTES = 120 * 1024;
export const REVIEW_NOTICE_LIMIT_BYTES = 1024;
const header = "diff --git ";
const marker = "\n[... oversized file patch middle omitted ...]\n";

interface Section {
  index: number;
  bytes: number;
  text: string;
  label: string;
}

function sectionLabel(section: Section) {
  const lines = section.label.split("\n");
  const side =
    lines.find((line) => line.startsWith("+++ ") && line !== "+++ /dev/null") ??
    lines.find((line) => line.startsWith("--- ") && line !== "--- /dev/null");
  const headerPath = / ("b\/(?:\\.|[^"\\])*"|b\/.*)$/.exec(lines[0]!)?.[1];
  // Renames, binary changes and mode-only diffs may have no ---/+++ lines.
  const path = side?.slice(4).split("\t")[0] ?? headerPath;
  if (!path) return "section " + (section.index + 1);
  const decoded = unquoteGitPatchPath(path)
    .replace(/^[ab]\//, "")
    .slice(0, 160);
  return JSON.stringify(decoded).replace(
    /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

/** Stream decoded Git output. Only complete candidates compete for the byte budget. */
export function createPatchCollector(
  limitBytes = REVIEW_PATCH_LIMIT_BYTES,
  scope: "Patch" | "Reviewer view" = "Patch",
) {
  const limit = Math.max(0, Math.floor(limitBytes));
  // Ascending size; later sections sort last among ties and are evicted first.
  const candidates: Section[] = [];
  const samples: Section[] = [];
  let index = 0;
  const section = (): Section => ({ index: index++, bytes: 0, text: "", label: "" });
  let current = section();
  let retained = 0;
  let total = 0;
  let omitted = 0;
  let firstHead = "";
  let firstTail = "";
  const bodyBudget = Math.max(0, limit - Buffer.byteLength(marker));
  const headLimit = Math.floor(bodyBudget * 0.7);
  const tailLimit = bodyBudget - headLimit;
  let lineStart = true;
  let probe = "";

  function append(text: string) {
    if (!text) return;
    const bytes = Buffer.byteLength(text);
    total += bytes;
    current.bytes += bytes;
    if (current.label.length < 512) current.label += text.slice(0, 512 - current.label.length);
    if (current.bytes <= limit) {
      current.text += text;
      return;
    }
    if (current.index === 0) {
      // Save the first section's edges only after it outgrows the budget.
      const fragment = current.text + text;
      if (current.bytes - bytes <= limit) firstHead = fragment.slice(0, headLimit);
      firstTail = tailLimit ? (firstTail + fragment).slice(-tailLimit) : "";
    }
    current.text = "";
  }

  function omit(s: Section) {
    omitted++;
    s.text = "";
    samples.push(s);
    samples.sort((a, b) => a.index - b.index);
    if (samples.length > 10) samples.pop();
  }

  function finishSection(incomplete = false) {
    if (!current.bytes) return;
    if (incomplete || current.bytes > limit) {
      if (current.index === 0 && current.bytes <= limit) {
        firstHead = current.text.slice(0, headLimit);
        firstTail = tailLimit ? current.text.slice(-tailLimit) : "";
      }
      return omit(current);
    }
    let low = 0;
    let high = candidates.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (candidates[mid]!.bytes <= current.bytes) low = mid + 1;
      else high = mid;
    }
    candidates.splice(low, 0, current);
    retained += current.bytes;
    // Removing the largest frees at least the bytes we just added.
    if (retained > limit) {
      const largest = candidates.pop()!;
      retained -= largest.bytes;
      omit(largest);
    }
  }

  function write(chunk: string) {
    if (!chunk) return;
    const text = probe + chunk;
    probe = "";
    // Carry just a possible split header. All other bytes can be consumed now.
    const last = text.lastIndexOf("\n") + 1;
    let end = text.length;
    if (
      (last > 0 || lineStart) &&
      end - last < header.length &&
      header.startsWith(text.slice(last))
    ) {
      probe = text.slice(last);
      end = last;
    }
    let start = 0;
    const headers = /(?:^|\n)(?=diff --git )/g;
    for (const match of text.slice(0, end).matchAll(headers)) {
      if (!match[0] && !lineStart) continue;
      const offset = match.index + match[0].length;
      append(text.slice(start, offset));
      if (current.bytes) {
        finishSection();
        current = section();
      }
      start = offset;
    }
    append(text.slice(start, end));
    if (end) lineStart = text[end - 1] === "\n";
  }

  function finish(sourceTruncated = false) {
    append(probe);
    finishSection(sourceTruncated);
    let patch = candidates
      .sort((a, b) => a.index - b.index)
      .map((s) => s.text)
      .join("");
    if (!omitted && !sourceTruncated) return { patch, truncated: false, reason: null };
    const excerpt = candidates.length === 0 && total > 0;
    if (excerpt) {
      const first = samples[0]!;
      // A clipped final section can fit in full as an excerpt of the observed prefix.
      const head = Buffer.from(firstHead);
      let headEnd = Math.min(head.length, headLimit);
      while (headEnd > 0 && (head[headEnd]! & 0xc0) === 0x80) headEnd--;
      const prefix = head.toString("utf8", 0, headEnd);
      const tail = Buffer.from(firstTail);
      let tailStart = Math.max(0, tail.length - Math.min(tailLimit, first.bytes - headEnd));
      while (tailStart < tail.length && (tail[tailStart]! & 0xc0) === 0x80) tailStart++;
      const suffix = tail.toString("utf8", tailStart);
      retained = Buffer.byteLength(prefix + suffix);
      patch = prefix + marker.slice(0, limit) + suffix;
    }
    const lower = sourceTruncated ? "at least " : "";
    let reason = `${scope} was truncated (${lower}${total} original bytes, ${retained} retained bytes, ${lower}${total - retained} omitted bytes; ${omitted - Number(excerpt)} omitted sections, ${Number(excerpt)} excerpted sections).`;
    if (sourceTruncated) reason += " Git output ended early; additional content is unknown.";
    let named = 0;
    for (const s of samples) {
      const size = sourceTruncated && s === current ? "at least " + s.bytes : String(s.bytes);
      const label = ` ${sectionLabel(s)} (${size} bytes)`;
      if (Buffer.byteLength(reason + label) > REVIEW_NOTICE_LIMIT_BYTES - 32) break;
      reason += label;
      named++;
    }
    if (omitted > named) reason += " and " + (omitted - named) + " more.";
    return { patch, truncated: true, reason };
  }
  return { write, finish };
}

export function truncatePatchAtFileBoundary(
  patch: string,
  sourceTruncated: boolean,
  limitBytes = REVIEW_PATCH_LIMIT_BYTES,
  scope: "Patch" | "Reviewer view" = "Patch",
) {
  const collector = createPatchCollector(limitBytes, scope);
  // Bound intermediate slices even for a caller supplying a single giant string.
  for (let start = 0; start < patch.length; ) {
    let end = Math.min(start + 8192, patch.length);
    if (end < patch.length && /[\uD800-\uDBFF]/u.test(patch[end - 1]!)) end--;
    collector.write(patch.slice(start, end));
    start = end;
  }
  return collector.finish(sourceTruncated);
}
