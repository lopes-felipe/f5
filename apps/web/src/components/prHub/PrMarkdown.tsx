import { OpenLinkAnchor } from "../OpenLinkAnchor";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { getServerHttpOrigin } from "../../lib/serverHttpOrigin";
import { getPrHubSelectedAccountId } from "../../lib/prHubAccount";
import { PrLinkPreview } from "./PrLinkPreview";
import type { SourceControlProviderKind } from "@t3tools/contracts";
import {
  isGitHubAttachmentUrl,
  isGitHubPublicMediaUrl,
  SOURCE_CONTROL_MARKDOWN,
} from "@t3tools/shared/sourceControl";
import { remarkHardLineBreaks } from "./remarkHardLineBreaks";
import { createContext, useContext, useState } from "react";
import { taskMarkerOffset } from "./markdownTasks";

const TaskOffset = createContext<number | null>(null);
const MediaContext = createContext<{
  host: string;
  provider: SourceControlProviderKind;
  videos: ReadonlySet<string>;
}>({
  host: "",
  provider: "unknown",
  videos: new Set(),
});
function TaskCheckbox({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange?: ((offset: number, checked: boolean) => void) | undefined;
}) {
  const offset = useContext(TaskOffset);
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled={!onChange || offset === null}
      aria-label="Task complete"
      onChange={(event) => {
        if (offset !== null) onChange?.(offset, event.target.checked);
      }}
    />
  );
}

function prMediaSource(
  src: string,
  host: string,
  provider: SourceControlProviderKind,
): { url: string; consentHost?: string } | null {
  try {
    const url = new URL(src);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (
      provider !== "github" ||
      (!isGitHubAttachmentUrl(url, host) && !isGitHubPublicMediaUrl(url))
    )
      return { url: url.href, consentHost: url.host };
  } catch {
    return null;
  }
  const params = new URLSearchParams({ url: src, host });
  const accountId = getPrHubSelectedAccountId();
  if (accountId) params.set("accountId", accountId);
  return { url: `${getServerHttpOrigin()}/api/prhub/media?${params}` };
}

function PrMedia({ src, alt, video = false }: { src: string; alt: string; video?: boolean }) {
  const [consented, setConsented] = useState(false);
  const { host, provider } = useContext(MediaContext);
  const media = prMediaSource(src, host, provider);
  if (!media) return alt || null;
  const { url, consentHost } = media;
  if (consentHost && !consented) {
    return (
      <button
        type="button"
        className="underline"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setConsented(true);
        }}
      >
        Load {video ? "video" : "image"} from {consentHost}
      </button>
    );
  }
  return video ? (
    <video controls preload="none" src={url} aria-label={alt} />
  ) : (
    <img referrerPolicy="no-referrer" loading="lazy" src={url} alt={alt} />
  );
}
const mediaComponents: Pick<Components, "a" | "img"> = {
  img: ({ src, alt }) =>
    typeof src === "string" ? <PrMedia key={src} src={src} alt={alt ?? ""} /> : null,
  a: function PrMarkdownLink({ href, children }) {
    const { videos } = useContext(MediaContext);
    if (!href) return <span>{children}</span>;
    if (/\/(pull|pulls|pull-requests|pullrequests|merge_requests|pullrequest)\/\d+/.test(href))
      return <PrLinkPreview url={href}>{children}</PrLinkPreview>;
    if (videos.has(href) || /\.(mp4|webm|mov)(?:[?#]|$)/i.test(href))
      return <PrMedia key={href} src={href} alt="Pull request video" video />;
    return (
      <OpenLinkAnchor href={href} target="_blank" rel="noreferrer">
        {children}
      </OpenLinkAnchor>
    );
  },
};
export function PrMarkdown({
  body,
  host,
  provider = host === "github.com" ? "github" : "unknown",
  onTaskChange,
}: {
  body: string;
  host: string;
  provider?: SourceControlProviderKind;
  onTaskChange?: ((offset: number, checked: boolean) => void) | undefined;
}) {
  const videos = new Set<string>();
  const replacements: Array<{ end: number; delta: number }> = [];
  let delta = 0;
  // Extract only a quoted HTTPS video source; all other HTML remains escaped.
  const markdown = body.replace(
    /<video\b[^>]*\bsrc=["'](https:\/\/[^"'<>\s]+)["'][^>]*>(?:[\s\S]*?<\/video>)?/gi,
    (tag: string, src: string, offset: number) => {
      videos.add(src);
      const replacement = `[Pull request video](${src})`;
      delta += replacement.length - tag.length;
      replacements.push({ end: offset + tag.length + delta, delta });
      return replacement;
    },
  );
  return (
    <div className="prose prose-sm max-w-none break-words dark:prose-invert">
      <MediaContext.Provider value={{ host, provider, videos }}>
        <ReactMarkdown
          remarkPlugins={
            SOURCE_CONTROL_MARKDOWN[provider].hardLineBreaks
              ? [remarkGfm, remarkHardLineBreaks]
              : [remarkGfm]
          }
          components={{
            ...mediaComponents,
            li: ({ node, children, ...props }) => {
              const start = node?.position?.start.offset;
              const shift =
                start === undefined
                  ? 0
                  : (replacements.findLast((entry) => entry.end <= start)?.delta ?? 0);
              const offset = start === undefined ? null : taskMarkerOffset(body, start - shift);
              return (
                <li {...props}>
                  <TaskOffset.Provider value={offset}>{children}</TaskOffset.Provider>
                </li>
              );
            },
            input: ({ checked }) => (
              <TaskCheckbox checked={Boolean(checked)} onChange={onTaskChange} />
            ),
          }}
        >
          {markdown}
        </ReactMarkdown>
      </MediaContext.Provider>
    </div>
  );
}
