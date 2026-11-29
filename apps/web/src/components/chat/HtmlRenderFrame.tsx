import { useServerKeybindings, resolveShortcutCommand } from "../../keybindings";
import { useAppSettingsSelector } from "../../appSettings";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  HTML_RENDER_MAX_PAGE_BYTES,
  type HtmlRenderReference,
  type ThreadId,
} from "@t3tools/contracts";
import {
  HTML_RENDER_MAX_CONTENT_HEIGHT,
  HTML_RENDER_MAX_FIT_HEIGHT,
  htmlRenderDocument,
  initialHtmlRenderFit,
  nextHtmlRenderFit,
  readHtmlRenderMeasurement,
  readHtmlRenderPageRequest,
  type HtmlRenderFitState,
  type HtmlRenderMeasurement,
  type HtmlRenderTheme,
} from "@t3tools/shared/htmlRender";
import { attachmentPreviewUrlForId } from "../../orchestrationState";
import { useHtmlRenderTheme } from "../../hooks/useHtmlRenderTheme";
import { readBoundedResponseText } from "../../lib/readBoundedResponseText";
import { useOpenLink } from "../../hooks/useOpenLink";
import { Maximize2Icon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { readPageGallery } from "./htmlRenderGallery";
import { replayWheelOnTimeline } from "./timelineMinimapWheel";
import { useSettings } from "../../hooks/useSettings";
import { HostApprovalDialog } from "./hostApproval";
import { type HtmlRenderRequestHandler, useHtmlRenderRequests } from "./htmlRenderRequests";

type ShortcutKey = {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly repeat: boolean;
};

/**
 * The last inline sizing per page, so a remount under virtualization neither jumps nor
 * replays a paused page's feedback loop.
 */
type RememberedSizing = {
  readonly height: number;
  readonly paused: boolean;
  readonly width: number | null;
};
const measuredHeights = new Map<string, RememberedSizing>();
const MEASURED_HEIGHTS_LIMIT = 200;
function rememberHeight(attachmentId: string, sizing: RememberedSizing) {
  measuredHeights.delete(attachmentId);
  measuredHeights.set(attachmentId, sizing);
  if (measuredHeights.size > MEASURED_HEIGHTS_LIMIT)
    measuredHeights.delete(measuredHeights.keys().next().value!);
}

function scrollableAncestor(element: HTMLElement | null | undefined): HTMLElement | null {
  while (element) {
    if (
      /(auto|scroll)/.test(getComputedStyle(element).overflowY) &&
      element.scrollHeight > element.clientHeight
    )
      return element;
    element = element.parentElement;
  }
  return null;
}

/**
 * One sandboxed document and its MessagePort bridge. Key it by document
 * identity: a new document gets a new bridge id and port, and the retired
 * bridge's late messages are ignored. Theme, shortcut and sizing updates go
 * over the port and never rebuild `srcDoc`, so page state survives them.
 */
function HtmlRenderDocumentFrame(props: {
  readonly html: string;
  readonly title: string;
  readonly attachmentId: string;
  readonly allowRemoteContent: boolean;
  readonly theme: HtmlRenderTheme;
  /**
   * `scroll` lets the page scroll inside its frame while wheels still go to the
   * thread; `scroll-inner` (full screen) lets wheels scroll the page too.
   */
  readonly sizingMode: "fit" | "scroll" | "scroll-inner";
  readonly dialogFocus: boolean;
  /** Keeps the page's scrollIntoView calls from scrolling the chat around an inline frame. */
  readonly containScroll: boolean;
  readonly onMeasure: (measurement: HtmlRenderMeasurement) => void;
  readonly onEscape: () => void;
  readonly onShortcut: (key: ShortcutKey) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  /** Present when interactive pages are on: answers the page's `window.f5` calls. */
  readonly onRequest: HtmlRenderRequestHandler | null;
  readonly style: CSSProperties;
}) {
  const bindings = useServerKeybindings();
  const openLink = useOpenLink();
  const [bridgeId, setBridgeId] = useState(() => crypto.randomUUID());
  const frame = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const shortcuts = useMemo(() => {
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    return bindings.map(({ shortcut }) => ({
      ...shortcut,
      metaKey: shortcut.metaKey || (shortcut.modKey && mac),
      ctrlKey: shortcut.ctrlKey || (shortcut.modKey && !mac),
    }));
  }, [bindings]);
  const shortcutsRef = useRef(shortcuts);
  shortcutsRef.current = shortcuts;
  const receive = useRef<(event: MessageEvent) => void>(() => undefined);
  receive.current = (event: MessageEvent) => {
    const data = event.data;
    if (!data || data.f5HtmlRender !== bridgeId) return;
    const current = latest.current;
    if (data.type === "height") {
      const measurement = readHtmlRenderMeasurement(data.value);
      if (measurement) current.onMeasure(measurement);
    }
    if (data.type === "wheel") {
      const { x, y, mode, inside } = (data.value ?? {}) as Record<string, unknown>;
      if (
        typeof x === "number" &&
        typeof y === "number" &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        (mode === 0 || mode === 1 || mode === 2)
      ) {
        // A real wheel event on the timeline, so its listeners stop following the tail. A
        // scroll box inside the page that took the wheel itself leaves the thread in place.
        const target = scrollableAncestor(frame.current?.parentElement);
        if (target)
          replayWheelOnTimeline({ x, y, mode }, target, {
            maxPixels: 1000,
            scroll: inside !== true,
          });
      }
    }
    if (data.type === "keydown") {
      const value = data.value;
      if (
        value &&
        typeof value.key === "string" &&
        value.key.length <= 32 &&
        typeof value.code === "string" &&
        value.code.length <= 32 &&
        [value.metaKey, value.ctrlKey, value.shiftKey, value.altKey, value.repeat].every(
          (entry) => typeof entry === "boolean",
        ) &&
        resolveShortcutCommand(value, bindings, {
          context: {
            terminalFocus: false,
            terminalOpen: false,
            dialogFocus: current.dialogFocus,
            composerFocus: false,
          },
        })
      )
        current.onShortcut(value);
    }
    if (data.type === "escape") current.onEscape();
    if (data.type === "link" && typeof data.value === "string" && data.value.length <= 8192) {
      try {
        // Same routing as chat links: pull requests and the preview pane included.
        void openLink(new URL(data.value).href).catch(() => undefined);
      } catch {
        /* Invalid page link. */
      }
    }
    if (data.type === "image") {
      const preview = readPageGallery(data.value, current.attachmentId, current.allowRemoteContent);
      if (preview) current.onImageExpand(preview);
    }
    if (data.type === "request") {
      const request = readHtmlRenderPageRequest(data.value);
      const channel = port.current;
      if (!request || !channel) return;
      const answer = (value: { value: unknown } | { error: string }) => {
        // A replaced document has its own port; this answer belongs to the retired page.
        if (port.current === channel)
          channel.postMessage({ type: "response", id: request.id, ...value });
      };
      if (!current.onRequest) {
        answer({ error: "Interactive HTML pages are off." });
        return;
      }
      current.onRequest(request, frame.current).then(
        (value) => answer({ value: value ?? null }),
        (error: unknown) =>
          answer({
            error:
              error instanceof Error && error.message
                ? error.message.slice(0, 300)
                : "The request could not complete.",
          }),
      );
    }
  };
  useLayoutEffect(() => {
    port.current?.postMessage({ type: "shortcuts", value: shortcuts });
  }, [shortcuts]);
  useLayoutEffect(() => {
    port.current?.postMessage({ type: "theme", value: props.theme });
  }, [props.theme]);
  useLayoutEffect(() => {
    port.current?.postMessage({ type: "sizing", value: props.sizingMode });
  }, [props.sizingMode]);
  // Bootstraps with the theme current when the document is built, not when the frame mounted.
  const themeRef = useRef(props.theme);
  themeRef.current = props.theme;
  const interactive = props.onRequest !== null;
  const document = useMemo(
    () =>
      htmlRenderDocument(props.html, themeRef.current, bridgeId, {
        allowRemoteContent: props.allowRemoteContent,
        containScroll: props.containScroll,
        interactive: props.onRequest !== null,
      }),
    [props.html, bridgeId, props.allowRemoteContent, props.containScroll, interactive],
  );
  useLayoutEffect(() => {
    const connect = (event: MessageEvent) => {
      if (
        event.source !== frame.current?.contentWindow ||
        event.data?.f5HtmlRender !== bridgeId ||
        event.data?.type !== "connect" ||
        event.ports.length !== 1 ||
        port.current
      )
        return;
      const channel = event.ports[0]!;
      port.current = channel;
      channel.onmessage = (message) => receive.current(message);
      channel.postMessage({ type: "shortcuts", value: shortcutsRef.current });
      channel.postMessage({ type: "theme", value: latest.current.theme });
      channel.postMessage({ type: "sizing", value: latest.current.sizingMode });
    };
    window.addEventListener("message", connect);
    return () => {
      window.removeEventListener("message", connect);
      // The old document's port closes before the new one may connect.
      port.current?.close();
      port.current = null;
    };
  }, [bridgeId, document]);
  // Moving the iframe in the DOM, as list virtualization does when it recycles rows, reloads
  // it, and the reloaded page cannot take over the existing port. Rebuild it under a new
  // bridge id instead, so only the fresh document can connect.
  const expectingLoad = useRef(true);
  useLayoutEffect(() => {
    expectingLoad.current = true;
  }, [document]);
  const loaded = () => {
    if (expectingLoad.current) expectingLoad.current = false;
    else setBridgeId(crypto.randomUUID());
  };
  // The CSP limits what the page loads, not where it navigates. The desktop app blocks a srcdoc
  // frame from navigating anywhere else (appFramePolicy); a plain browser has no such hook, so
  // there a page can still leave with its contents in the URL.
  return (
    <iframe
      ref={frame}
      title={props.title}
      sandbox="allow-scripts"
      // Lets a page's video or image viewer take the screen.
      allow="fullscreen"
      referrerPolicy="no-referrer"
      srcDoc={document}
      onLoad={loaded}
      className="block w-full border-0"
      style={props.style}
    />
  );
}

function SizingPausedNotice(props: { readonly onRetry: () => void }) {
  return (
    <p role="status" className="flex items-center gap-2 p-2 text-muted-foreground text-xs">
      Automatic sizing paused: this page grows with its frame.
      <Button size="xs" variant="outline" onClick={props.onRetry}>
        Retry sizing
      </Button>
    </p>
  );
}

export function HtmlRenderFrame({
  reference,
  threadId,
  onImageExpand,
}: {
  reference: HtmlRenderReference;
  /** The thread the page belongs to; without it the page stays display-only. */
  threadId?: ThreadId | null | undefined;
  onImageExpand: (preview: ExpandedImagePreview) => void;
}) {
  const theme = useHtmlRenderTheme();
  const interactivity = useSettings((settings) => settings.htmlRenderInteractivity === true);
  const onRequest = useHtmlRenderRequests(interactivity && threadId ? threadId : null, reference);
  const host = useRef<HTMLDivElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [visible, setVisible] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [zoom, setZoom] = useState(1);
  // Follows the chat's remote-image setting, so a page cannot reach the network on its own.
  const allowRemoteContent = useAppSettingsSelector((settings) => settings.loadRemoteImagesInChat);
  // Turning interactivity on or off rebuilds the page, so `window.f5` matches the setting.
  const documentKey = `${reference.attachmentId}:${attempt}:${allowRemoteContent}:${onRequest !== null}`;
  const startState = () => {
    const remembered = measuredHeights.get(reference.attachmentId);
    return initialHtmlRenderFit(
      remembered?.height ?? reference.height,
      HTML_RENDER_MAX_FIT_HEIGHT,
      remembered?.paused && remembered.width !== null ? { width: remembered.width } : undefined,
    );
  };
  const startHeight = () => startState().height;
  const [fit, setFitState] = useState(startState);
  const fitRef = useRef(fit);
  const setFit = useCallback((next: HtmlRenderFitState) => {
    fitRef.current = next;
    setFitState(next);
  }, []);
  const contentHeight = useRef<number | null>(null);
  const [fullFit, setFullFitState] = useState(() =>
    initialHtmlRenderFit(fit.height, HTML_RENDER_MAX_CONTENT_HEIGHT),
  );
  const fullFitRef = useRef(fullFit);
  // A replaced document starts sizing over, and its loop guard with it.
  const previousKey = useRef(documentKey);
  useLayoutEffect(() => {
    if (previousKey.current === documentKey) return;
    previousKey.current = documentKey;
    contentHeight.current = null;
    setFit(startState());
    const full = initialHtmlRenderFit(startHeight(), HTML_RENDER_MAX_CONTENT_HEIGHT);
    fullFitRef.current = full;
    setFullFitState(full);
  }, [documentKey, setFit]);
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      setFailed(true);
    }, 15_000);
    setFailed(false);
    setHtml(null);
    void fetch(attachmentPreviewUrlForId(reference.attachmentId), {
      credentials: "include",
      signal: controller.signal,
    })
      .then((response) => readBoundedResponseText(response, HTML_RENDER_MAX_PAGE_BYTES))
      .then((value) => {
        if (!controller.signal.aborted) setHtml(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [visible, reference.attachmentId, attempt]);
  const measureInline = useCallback(
    (measurement: HtmlRenderMeasurement) => {
      contentHeight.current = Math.min(
        HTML_RENDER_MAX_CONTENT_HEIGHT,
        Math.ceil(measurement.height),
      );
      const next = nextHtmlRenderFit(fitRef.current, measurement);
      if (next === fitRef.current) return;
      setFit(next);
      // A paused page caches its frozen height, so a remount does not start from a taller round.
      rememberHeight(reference.attachmentId, {
        height: next.height,
        paused: next.mode === "paused",
        width: next.width,
      });
    },
    [reference.attachmentId, setFit],
  );
  const measureFullscreen = useCallback((measurement: HtmlRenderMeasurement) => {
    const next = nextHtmlRenderFit(fullFitRef.current, measurement, HTML_RENDER_MAX_CONTENT_HEIGHT);
    fullFitRef.current = next;
    setFullFitState(next);
  }, []);
  const openFullscreen = () => {
    const next = initialHtmlRenderFit(
      contentHeight.current ?? fitRef.current.height,
      HTML_RENDER_MAX_CONTENT_HEIGHT,
    );
    fullFitRef.current = next;
    setFullFitState(next);
    setFullscreen(true);
  };
  const escape = useCallback(() => {
    setFullscreen(false);
    host.current?.focus();
  }, []);
  const shortcut = useCallback((value: ShortcutKey) => {
    host.current?.focus();
    host.current?.dispatchEvent(
      new KeyboardEvent("keydown", { ...value, bubbles: true, cancelable: true }),
    );
  }, []);
  const frameProps = {
    html: html ?? "",
    title: reference.title,
    attachmentId: reference.attachmentId,
    allowRemoteContent,
    theme,
    onEscape: escape,
    onShortcut: shortcut,
    onImageExpand,
    onRequest: onRequest?.handle ?? null,
  };
  // One state writer at a time: while full screen is open, the inline copy underneath cannot
  // replace what the reader chose there.
  const inlineRequest = useMemo<HtmlRenderRequestHandler | null>(() => {
    const handle = onRequest?.handle;
    if (!handle || !fullscreen) return handle ?? null;
    return (request, frame) =>
      request.type === "setState" ? Promise.resolve(null) : handle(request, frame);
  }, [onRequest, fullscreen]);
  const zoomBy = (step: number) =>
    setZoom((current) => Math.min(2, Math.max(0.5, Math.round((current + step) * 4) / 4)));
  return (
    <div
      ref={host}
      tabIndex={-1}
      role="figure"
      className="group/html-render relative min-w-0"
      aria-label={`HTML render: ${reference.title}`}
    >
      {failed ? (
        <p role="alert" className="p-3 text-sm">
          Could not load this page.{" "}
          <Button size="xs" onClick={() => setAttempt(attempt + 1)}>
            Retry
          </Button>
        </p>
      ) : html === null ? (
        // Holds the page's own height, so the thread does not jump when it loads.
        <div
          role="status"
          aria-label="Loading page…"
          aria-busy="true"
          style={{ height: `${fit.height}px` }}
        />
      ) : (
        <>
          {/* Stays mounted while full screen is open, so the page keeps its state. */}
          <HtmlRenderDocumentFrame
            key={documentKey}
            {...frameProps}
            onRequest={inlineRequest}
            sizingMode={fit.mode === "fit" ? "fit" : "scroll"}
            dialogFocus={false}
            containScroll
            onMeasure={measureInline}
            style={{ height: `${fit.height}px` }}
          />
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Open full screen"
                  className="absolute top-1 right-1 bg-background/80 text-muted-foreground opacity-0 group-hover/html-render:opacity-100 group-focus-within/html-render:opacity-100 pointer-coarse:opacity-100"
                  onClick={openFullscreen}
                />
              }
            >
              <Maximize2Icon aria-hidden="true" />
            </TooltipTrigger>
            <TooltipPopup side="top">Open full screen</TooltipPopup>
          </Tooltip>
        </>
      )}
      {html !== null && fit.mode === "paused" ? (
        <SizingPausedNotice onRetry={() => setFit(initialHtmlRenderFit(fit.height))} />
      ) : html !== null && fit.mode === "capped" ? (
        <p className="p-2 text-muted-foreground text-xs">
          This page is taller than {HTML_RENDER_MAX_FIT_HEIGHT.toLocaleString()}px; scroll inside it
          or open it full screen.
        </p>
      ) : null}
      <Dialog open={fullscreen} onOpenChange={setFullscreen}>
        {/* Pages are written for the reply column and stretch badly beyond 1176px. */}
        <DialogPopup
          className="h-[90dvh] w-[min(95vw,1176px)] max-w-[min(95vw,1176px)] gap-2 p-4"
          bottomStickOnMobile={false}
        >
          {/* Clear of the dialog's own close button. */}
          <div className="flex items-center justify-between gap-2 pe-10">
            <DialogTitle className="truncate">{reference.title}</DialogTitle>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Zoom out"
                disabled={zoom <= 0.5}
                onClick={() => zoomBy(-0.25)}
              >
                <ZoomOutIcon aria-hidden="true" />
              </Button>
              <Button
                size="xs"
                variant="ghost"
                aria-label="Reset zoom"
                className="min-w-12 tabular-nums"
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Zoom in"
                disabled={zoom >= 2}
                onClick={() => zoomBy(0.25)}
              >
                <ZoomInIcon aria-hidden="true" />
              </Button>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain rounded-lg bg-background p-4 ring-1 ring-border">
            {/* Zoom shrinks the wrapper's layout width, so a 100%-wide page reflows to fill the box. */}
            <div style={{ zoom }}>
              {fullscreen && html !== null ? (
                // Its own copy of the page; the inline one keeps its state underneath.
                <HtmlRenderDocumentFrame
                  key={`${documentKey}:fullscreen`}
                  {...frameProps}
                  sizingMode={fullFit.mode === "fit" ? "fit" : "scroll-inner"}
                  dialogFocus
                  containScroll={false}
                  onMeasure={measureFullscreen}
                  style={{ height: `${fullFit.height}px` }}
                />
              ) : null}
            </div>
          </div>
          {fullFit.mode === "paused" ? (
            <SizingPausedNotice
              onRetry={() => {
                const next = initialHtmlRenderFit(fullFit.height, HTML_RENDER_MAX_CONTENT_HEIGHT);
                fullFitRef.current = next;
                setFullFitState(next);
              }}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
      {onRequest ? (
        <HostApprovalDialog approval={onRequest.approval} onDecide={onRequest.decide} />
      ) : null}
    </div>
  );
}
