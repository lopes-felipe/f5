import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ThreadId } from "@t3tools/contracts";
import {
  injectMcpAppDocumentGuard,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_PROVIDERS,
  clampMcpAppHeight,
  MCP_APP_MAX_MESSAGE_BYTES,
  MCP_APP_MAX_TOOL_RESULT_BYTES,
  mcpAppAllowAttribute,
  mcpAppReferenceProvider,
  toMcpAppJson,
  type McpAppView,
} from "@t3tools/shared/mcpApp";
import { stringifyWithinBytes } from "@t3tools/shared/boundedJson";
import { useStore } from "../../store";
import { selectThreadById } from "../../threadSelectors";
import { derivePendingApprovals } from "../../session-logic";
import type { Thread } from "../../types";
import { ensureNativeApi } from "../../nativeApi";
import { attachmentPreviewUrlForId } from "../../orchestrationState";
import { useHtmlRenderTheme } from "../../hooks/useHtmlRenderTheme";
import { readBoundedResponseText } from "../../lib/readBoundedResponseText";
import { makeMcpAppDocumentGuard } from "../../lib/mcpAppDocumentGuard";
import {
  makeMcpAppHost,
  McpAppHostRefusal,
  mcpAppStyleVariables,
  type McpAppHost,
} from "../../lib/mcpAppHost";
import { cn, newCommandId, newMessageId, randomUUID } from "../../lib/utils";
import { isElectron } from "../../env";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";

const approvalsByActivities = new WeakMap<Thread["activities"], boolean>();
const RESUME_TIMEOUT_MS = 30_000;

/**
 * The thread's session as this app sees it. "other" is another provider's session, after a
 * handoff, which can never host the app. "none" means no session at all: only a message starts
 * one.
 */
type AppSessionState = "live" | "idle" | "none" | "other";
function appSessionState(
  session: Thread["session"] | undefined,
  appProvider: string,
): AppSessionState {
  if (!session) return "none";
  if (!MCP_APP_PROVIDERS.has(appProvider) || session.provider !== appProvider) return "other";
  return ["ready", "running"].includes(session.status) ? "live" : "idle";
}

/**
 * Asks the server to resume the thread's session for this app. The server answers once the
 * session is live in its provider registry, so this settles on that answer, not on a store event.
 */
function resumeAppSession(
  input: { threadId: ThreadId; attachmentId: string },
  signal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(new McpAppHostRefusal("This app document is no longer active."));
    const timer = setTimeout(
      () =>
        finish(new McpAppHostRefusal("The session did not reconnect. Send a message to retry.")),
      RESUME_TIMEOUT_MS,
    );
    signal.addEventListener("abort", abort, { once: true });
    ensureNativeApi()
      .mcpApps.ensureSession(input)
      .then(
        () => finish(),
        (error: unknown) =>
          finish(
            new McpAppHostRefusal(
              error instanceof Error && error.message
                ? error.message
                : "The session did not reconnect. Send a message to retry.",
            ),
          ),
      );
  });
}
// Parent input also activates the page; frame focus alone can be forged by the app.
const PAGE_ACTIVATION_MS = 5_000;
type ApprovalDecision = "deny" | "allow" | "session";
interface Approval {
  title: string;
  detail: string;
  /** Tool calls can be allowed for the rest of the session. */
  allowSession: boolean;
  finish: (decision: ApprovalDecision) => void;
}
export function McpAppFrame({ app, threadId }: { app: McpAppView; threadId: ThreadId }) {
  const theme = useHtmlRenderTheme();
  const appProvider = mcpAppReferenceProvider(app.reference);
  // An idle or unloaded session still shows its app; a tool call the user starts in the app
  // resumes it. Another provider's session (after a handoff) cannot host it.
  const sessionState = useStore((state) =>
    appSessionState(selectThreadById(state, threadId)?.session, appProvider),
  );
  const canHost = sessionState !== "other";
  const awaitingApproval = useStore((state) => {
    const thread = selectThreadById(state, threadId);
    if (!thread) return false;
    if (thread.pendingUserInputs?.length) return true;
    const cached = approvalsByActivities.get(thread.activities);
    if (cached !== undefined) return cached;
    const pending = derivePendingApprovals(thread.activities).length > 0;
    approvalsByActivities.set(thread.activities, pending);
    return pending;
  });
  const root = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const host = useRef<McpAppHost | null>(null);
  const [visible, setVisible] = useState(false);
  const [nonce, setNonce] = useState(() => randomUUID());
  const [html, setHtml] = useState<string | null>(null);
  const [documentScheme, setDocumentScheme] = useState(theme.appearance);
  const [failed, setFailed] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [height, setHeight] = useState(320);
  const [width, setWidth] = useState(0);
  const [approval, setApproval] = useState<Approval | null>(null);
  const approvalRef = useRef<Approval | null>(null);
  const loads = useRef(0);
  const lastPageInputAt = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    const note = () => {
      lastPageInputAt.current = performance.now();
    };
    if (navigator.userActivation?.isActive) note();
    const types = ["pointerdown", "pointerup", "touchend", "keydown"] as const;
    for (const type of types) window.addEventListener(type, note, true);
    return () => {
      for (const type of types) window.removeEventListener(type, note, true);
    };
  }, []);
  const current = useRef({ theme, sessionState, width, fullscreen, awaitingApproval });
  current.current = { theme, sessionState, width, fullscreen, awaitingApproval };
  useEffect(() => {
    if (!root.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!root.current) return;
    const observer = new ResizeObserver((entries) => {
      if (entries[0]) setWidth(Math.round(entries[0].contentRect.width));
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (awaitingApproval || !canHost) setFullscreen(false);
  }, [awaitingApproval, canHost]);
  useEffect(() => {
    if (!canHost || !visible) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      setFailed(true);
    }, 15000);
    setHtml(null);
    setFailed(false);
    setStopped(false);
    loads.current = 0;
    void fetch(attachmentPreviewUrlForId(app.reference.attachmentId), {
      credentials: "include",
      signal: controller.signal,
    })
      .then((response) => readBoundedResponseText(response, MCP_APP_MAX_HTML_BYTES + 8192))
      .then((value) => {
        if (controller.signal.aborted) return;
        // The frame keeps the scheme the guard stamped into the document. If the two disagreed
        // after a theme change, the browser would paint an opaque backdrop behind the app.
        const appearance = current.current.theme.appearance;
        setDocumentScheme(appearance);
        setHtml(injectMcpAppDocumentGuard(value, nonce, appearance));
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [app.reference.attachmentId, canHost, visible, nonce]);
  useLayoutEffect(() => {
    if (!html || !canHost || stopped || !frame.current) return;
    const controller = new AbortController();
    const base = { threadId, attachmentId: app.reference.attachmentId };
    const stop = () => {
      host.current?.dispose();
      setStopped(true);
      setFullscreen(false);
    };
    const guard = makeMcpAppDocumentGuard({
      nonce,
      frameWindow: () => frame.current?.contentWindow ?? null,
      onLeave: stop,
      onEscape: () => {
        // Escape inside the opaque frame does not reach the parent input listeners.
        lastPageInputAt.current = performance.now();
        setFullscreen(false);
      },
    });
    const active = async () => {
      if (controller.signal.aborted || !(await guard.check()))
        throw new McpAppHostRefusal("This app document is no longer active.");
    };
    // Tool calls need the provider session. Only a call the user starts in the app resumes an
    // idle one, so opening a thread never starts sessions. The first such call also checks a
    // projected live session against the server's live sessions, which can differ after a
    // server restart.
    let resuming: Promise<void> | null = null;
    let verified = false;
    const connected = async (userActive: boolean) => {
      await active();
      const state = current.current.sessionState;
      if (state === "live" && (verified || !userActive)) return;
      if (state !== "live" && state !== "idle")
        throw new McpAppHostRefusal("Not connected. Send a message to reconnect.");
      if (!userActive && state === "idle")
        throw new McpAppHostRefusal("Not connected. Use the app or send a message to reconnect.");
      resuming ??= resumeAppSession(base, controller.signal).finally(() => {
        resuming = null;
      });
      await resuming;
      verified = true;
      await active();
    };
    const confirm = async (title: string, detail: string, allowSession = false) => {
      if (approvalRef.current)
        throw new McpAppHostRefusal("Another app request is awaiting your decision.");
      setFullscreen(false);
      const decision = await new Promise<ApprovalDecision>((finish) => {
        const value = { title, detail, allowSession, finish };
        approvalRef.current = value;
        setApproval(value);
      });
      if (decision === "deny") throw new McpAppHostRefusal("Declined by user.");
      await active();
      return decision;
    };
    const post = (message: unknown, options?: { readonly toolResult?: boolean }) => {
      // A tools/call result can carry images; every other message keeps the smaller bound.
      let json = stringifyWithinBytes(
        message,
        options?.toolResult ? MCP_APP_MAX_TOOL_RESULT_BYTES : MCP_APP_MAX_MESSAGE_BYTES,
      );
      if (!json) {
        const id =
          message && typeof message === "object" && "id" in message ? message.id : undefined;
        if ((typeof id !== "string" || id.length > 256) && typeof id !== "number") return;
        json = JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "The app response exceeded its size limit." },
        });
      }
      const outgoing: unknown = JSON.parse(json);
      void guard.check().then((valid) => {
        if (valid && !controller.signal.aborted)
          frame.current?.contentWindow?.postMessage(outgoing, "*");
      });
    };
    const bridge = makeMcpAppHost({
      app: app.reference,
      hostVersion: "1",
      post,
      hostContext: () => ({
        theme: current.current.theme.appearance,
        styles: { variables: mcpAppStyleVariables(current.current.theme.variables) },
        displayMode: current.current.fullscreen ? "fullscreen" : "inline",
        availableDisplayModes: ["inline", "fullscreen"],
        containerDimensions: current.current.fullscreen
          ? { width: current.current.width, height: Math.max(80, window.innerHeight - 100) }
          : { width: current.current.width, maxHeight: 2000 },
        platform: "web",
        locale: navigator.language,
      }),
      callTool: async (input, context) => {
        await connected(context.userActive);
        const api = ensureNativeApi();
        const args = toMcpAppJson(input.arguments);
        const call = { ...base, name: input.name, arguments: args };
        // Asking has no side effect; only a tool the user allowed for this session comes back
        // with a token.
        const info = await api.mcpApps.toolInfo(call);
        await active();
        let approvalToken = info.approvalToken;
        if (!info.readOnlyHint && !(info.preapproved && approvalToken)) {
          const decision = await confirm(
            `Allow ${input.name}?`,
            `${info.description ?? "This app wants to call a tool."}\n\n${JSON.stringify(args, null, 2)}`,
            true,
          );
          // The Allow mints the server's token: single use, short lived, bound to the reviewed
          // arguments and session, so a changed session refuses it.
          ({ approvalToken } = await api.mcpApps.approveToolCall({
            ...call,
            sessionIdentity: info.sessionIdentity,
            ...(decision === "session" ? { forSession: true } : {}),
          }));
          await active();
        }
        return api.mcpApps.callTool({
          ...call,
          sessionIdentity: info.sessionIdentity,
          // Receipts only stop a repeat when a request is retried with the same id; an app's own
          // retry is a new call with a new id.
          operationId: randomUUID(),
          ...(approvalToken ? { approvalToken } : {}),
        });
      },
      readResource: async (input) => {
        // Never resumes: an app that polls resources must not restart an idle session.
        await active();
        if (current.current.sessionState !== "live")
          throw new McpAppHostRefusal("Not connected. Use the app or send a message to reconnect.");
        return ensureNativeApi().mcpApps.readResource({ ...base, ...input });
      },
      updateModelContext: async (input) => {
        await active();
        await ensureNativeApi().mcpApps.updateModelContext({
          ...base,
          ...(input.content === undefined ? {} : { content: toMcpAppJson(input.content) }),
          ...(input.structuredContent === undefined
            ? {}
            : { structuredContent: toMcpAppJson(input.structuredContent) }),
        });
      },
      // The parent cannot tell whether a click inside the app asked for a link or a download, so
      // the user confirms each one, as with messages; an app cannot open them in a loop.
      openLink: async (url) => {
        await active();
        await confirm("Open this link?", url);
        await ensureNativeApi().shell.openExternal(url);
      },
      sendMessage: async (text) => {
        await active();
        await confirm("Send this message?", text);
        const thread = selectThreadById(useStore.getState(), threadId);
        if (!thread || thread.archivedAt)
          throw new McpAppHostRefusal("This thread is unavailable.");
        const commandId = newCommandId();
        const result = await ensureNativeApi().nextTurnQueue.submit({
          submissionId: commandId,
          intent: "auto",
          command: {
            type: "thread.turn.start",
            commandId,
            threadId,
            message: { messageId: newMessageId(), role: "user", text, attachments: [] },
            model: thread.model,
            ...(thread.modelSelection ? { modelSelection: thread.modelSelection } : {}),
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: new Date().toISOString(),
          },
        });
        if (["canceled", "cleared", "rejected"].includes(result.disposition))
          throw new McpAppHostRefusal("The message was not accepted.");
      },
      requestDisplayMode: async (mode, context) => {
        if (mode === "fullscreen" && !context.userActive)
          return current.current.fullscreen ? "fullscreen" : "inline";
        await active();
        // An exit or other parent input may occur during the asynchronous document checks.
        if (
          mode === "fullscreen" &&
          performance.now() - lastPageInputAt.current < PAGE_ACTIVATION_MS
        )
          return current.current.fullscreen ? "fullscreen" : "inline";
        if (approvalRef.current || current.current.awaitingApproval) return "inline";
        setFullscreen(mode === "fullscreen");
        return mode === "fullscreen" ? "fullscreen" : "inline";
      },
      downloadFile: async (files) => {
        await active();
        if (
          files.length > 10 ||
          files.reduce(
            (bytes, file) => bytes + (file._tag === "embedded" ? file.bytes.byteLength : 0),
            0,
          ) >
            25 * 1024 * 1024
        )
          throw new McpAppHostRefusal("The download exceeds its size limit.");
        await confirm(
          files.length === 1 ? "Download this file?" : `Download ${files.length} files?`,
          files.map((file) => (file._tag === "link" ? file.uri : file.name)).join("\n"),
        );
        for (const file of files) {
          if (file._tag === "link") {
            if (!/^https?:\/\//i.test(file.uri))
              throw new McpAppHostRefusal("Only web download links are supported.");
            await ensureNativeApi().shell.openExternal(file.uri);
          } else {
            const url = URL.createObjectURL(
              new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }),
            );
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = file.name;
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
          }
        }
      },
      onRequestTeardown: stop,
      onSizeChanged: (size) => {
        if (size.height !== undefined) setHeight(clampMcpAppHeight(size.height));
      },
    });
    bridge.setToolCall({ arguments: app.arguments, result: app.result });
    host.current = bridge;
    const receive = (event: MessageEvent) => {
      if (
        !event.isTrusted ||
        event.source !== frame.current?.contentWindow ||
        controller.signal.aborted
      )
        return;
      if (guard.accept(event)) return;
      const userActive =
        document.activeElement === frame.current &&
        navigator.userActivation?.isActive === true &&
        performance.now() - lastPageInputAt.current >= PAGE_ACTIVATION_MS;
      void guard.inspect().then((status) => {
        if (status.valid && !controller.signal.aborted) {
          bridge.receive(event.data, { userActive: userActive && status.userActive });
        }
      });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFullscreen(false);
    };
    window.addEventListener("message", receive);
    window.addEventListener("keydown", escape);
    return () => {
      controller.abort();
      window.removeEventListener("message", receive);
      window.removeEventListener("keydown", escape);
      bridge.dispose();
      guard.dispose();
      if (host.current === bridge) host.current = null;
      approvalRef.current?.finish("deny");
      approvalRef.current = null;
    };
  }, [html, canHost, stopped, app.reference.attachmentId, threadId, nonce]);
  useEffect(() => {
    host.current?.updateHostContext();
  }, [theme, width, fullscreen]);
  const srcDoc = html ?? undefined;
  const decide = (decision: ApprovalDecision) => {
    const value = approvalRef.current;
    approvalRef.current = null;
    setApproval(null);
    value?.finish(decision);
  };
  return (
    <>
      <div
        ref={root}
        className={
          fullscreen
            ? cn(
                "fixed inset-x-4 bottom-4 z-50 flex flex-col overflow-hidden rounded-xl border bg-background shadow-2xl",
                // Below the desktop title bar, so the header clears the native window controls.
                isElectron ? "top-[calc(var(--app-header-height,52px)+0.5rem)]" : "top-4",
              )
            : "min-w-0 overflow-hidden rounded-lg border bg-background"
        }
      >
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-muted-foreground">
          <span className="truncate">
            {app.reference.tool}
            {sessionState === "idle" ? (
              <span className="ms-2">· Not connected; using the app reconnects it</span>
            ) : sessionState === "none" ? (
              <span className="ms-2">· Not connected; send a message to reconnect</span>
            ) : null}
          </span>
          <Button
            size="xs"
            variant="ghost"
            disabled={!html || !canHost || stopped || awaitingApproval}
            onClick={() => setFullscreen((value) => !value)}
          >
            {fullscreen ? "Return to conversation" : "Expand app"}
          </Button>
        </div>
        {!canHost ? (
          <p className="px-3 py-4 text-sm text-muted-foreground">
            This app belongs to an earlier provider session in this thread.
          </p>
        ) : failed || stopped ? (
          <div className="px-3 py-4 text-sm">
            <p>
              {stopped
                ? "This app stopped after closing or navigating away."
                : "The app could not be loaded."}
            </p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setApproval(null);
                setNonce(randomUUID());
              }}
            >
              Reload app
            </Button>
          </div>
        ) : srcDoc ? (
          // The desktop app blocks this frame from navigating anywhere else (appFramePolicy). A
          // plain browser cannot, so there the onLoad check below only notices a navigation after
          // its request has gone out.
          <iframe
            key={nonce}
            ref={frame}
            title={`${app.reference.tool} app`}
            srcDoc={srcDoc}
            sandbox="allow-scripts"
            allow={mcpAppAllowAttribute(app.reference.permissions)}
            referrerPolicy="no-referrer"
            className="w-full border-0 bg-transparent"
            style={{
              // Matches the app document's scheme, so the browser paints no opaque backdrop.
              colorScheme: documentScheme,
              height: fullscreen ? undefined : height,
              flex: fullscreen ? "1" : undefined,
              minHeight: fullscreen ? 0 : undefined,
            }}
            onLoad={() => {
              if (++loads.current > 1) {
                host.current?.dispose();
                setStopped(true);
                setFullscreen(false);
              }
            }}
          />
        ) : (
          <p className="px-3 py-4 text-sm text-muted-foreground">Loading app…</p>
        )}
      </div>
      <Dialog
        open={approval !== null}
        onOpenChange={(open) => {
          if (!open) decide("deny");
        }}
      >
        <DialogPopup className="max-w-xl gap-3 p-6">
          <DialogTitle className="shrink-0 break-words pr-6">{approval?.title}</DialogTitle>
          <pre className="max-h-[min(24rem,60dvh)] min-h-0 overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded border p-3 text-xs select-text">
            {approval?.detail}
          </pre>
          <div className="flex shrink-0 justify-end gap-2">
            <Button variant="outline" onClick={() => decide("deny")}>
              Cancel
            </Button>
            {approval?.allowSession ? (
              <Button variant="outline" onClick={() => decide("session")}>
                Allow for this session
              </Button>
            ) : null}
            <Button onClick={() => decide("allow")}>Allow</Button>
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}
