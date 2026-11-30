// Adapted from upstream da7c4f234db35096af2c16d5e24c60dbe9495583.
import * as Predicate from "effect/Predicate";

export const MCP_APP_PROTOCOL_VERSION = "2026-01-26";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APP_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const MCP_APP_RESOURCE_SCHEME = "ui://";
export const MCP_APP_OUTPUT_KEY = "t3McpApp";
/** Providers whose adapters capture MCP Apps and route app tool calls/resource reads. */
export const MCP_APP_PROVIDERS: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);
/** A tool result can carry images, so it gets more room than other app messages. */
export const MCP_APP_MAX_TOOL_RESULT_BYTES = 8 * 1024 * 1024;
export const MCP_APP_MAX_MESSAGE_BYTES = 256 * 1024;

/**
 * Drops `undefined` the way JSON does, so an app's `{ value: undefined }` reaches the server as
 * `{}` instead of failing schema decoding.
 */
export function toMcpAppJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

const MCP_APP_MIN_HEIGHT = 80;
export const MCP_APP_DEFAULT_HEIGHT = 320;
export const MCP_APP_MAX_HEIGHT = 2000;
export const MCP_APP_MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_DOMAINS = 32;
const MAX_DOMAIN_LENGTH = 256;
const MAX_NAME_LENGTH = 256;
const MAX_RESOURCE_URI_LENGTH = 4096;

export interface McpAppCsp {
  readonly connectDomains?: ReadonlyArray<string>;
  readonly resourceDomains?: ReadonlyArray<string>;
  readonly frameDomains?: ReadonlyArray<string>;
  readonly baseUriDomains?: ReadonlyArray<string>;
}

export interface McpAppPermissions {
  readonly camera?: Record<string, never>;
  readonly microphone?: Record<string, never>;
  readonly geolocation?: Record<string, never>;
  readonly clipboardWrite?: Record<string, never>;
}

export interface McpAppReference {
  readonly originCallId?: string;
  readonly target?: { readonly connectorId: string; readonly linkId: string | null };
  readonly attachmentId: string;
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly csp?: McpAppCsp;
  readonly permissions?: McpAppPermissions;
  readonly prefersBorder?: boolean;
  /** Provider whose session captured the app. Absent on references captured before Claude apps (Codex). */
  readonly provider?: string;
}

/** The provider that captured an app; references from before Claude apps were Codex's. */
export function mcpAppReferenceProvider(reference: McpAppReference): string {
  return reference.provider ?? "codex";
}

// Only scheme-qualified origins, optionally with a leading `*.` subdomain
// wildcard, survive. Anything else (keywords, paths, quotes, whitespace) could
// widen or break the generated policy, so it is dropped.
const DOMAIN_PATTERN = /^(?:https?|wss?):\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/i;

function readDomains(value: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const domains = value
    .filter(
      (domain): domain is string =>
        typeof domain === "string" &&
        domain.length <= MAX_DOMAIN_LENGTH &&
        DOMAIN_PATTERN.test(domain),
    )
    .slice(0, MAX_DOMAINS);
  return domains.length === 0 ? undefined : domains;
}

export function readMcpAppCsp(value: unknown): McpAppCsp | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const csp: {
    connectDomains?: ReadonlyArray<string>;
    resourceDomains?: ReadonlyArray<string>;
    frameDomains?: ReadonlyArray<string>;
    baseUriDomains?: ReadonlyArray<string>;
  } = {};
  for (const key of [
    "connectDomains",
    "resourceDomains",
    "frameDomains",
    "baseUriDomains",
  ] as const) {
    const domains = readDomains(value[key]);
    if (domains !== undefined) csp[key] = domains;
  }
  return Object.keys(csp).length === 0 ? undefined : csp;
}

const PERMISSION_KEYS = ["camera", "microphone", "geolocation", "clipboardWrite"] as const;

export function readMcpAppPermissions(value: unknown): McpAppPermissions | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const permissions: Partial<Record<(typeof PERMISSION_KEYS)[number], Record<string, never>>> = {};
  for (const key of PERMISSION_KEYS) {
    if (Predicate.isObject(value[key])) permissions[key] = {};
  }
  return Object.keys(permissions).length === 0 ? undefined : permissions;
}

const boundedName = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" && value.length <= MAX_NAME_LENGTH
    ? value
    : undefined;

export function readMcpAppReference(value: unknown): McpAppReference | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const attachmentId = boundedName(value.attachmentId);
  const server = boundedName(value.server);
  const tool = boundedName(value.tool);
  const resourceUri =
    typeof value.resourceUri === "string" && value.resourceUri.length <= MAX_RESOURCE_URI_LENGTH
      ? value.resourceUri
      : undefined;
  if (
    attachmentId === undefined ||
    server === undefined ||
    tool === undefined ||
    resourceUri === undefined ||
    !resourceUri.startsWith(MCP_APP_RESOURCE_SCHEME)
  ) {
    return undefined;
  }
  const csp = readMcpAppCsp(value.csp);
  const permissions = readMcpAppPermissions(value.permissions);
  const target =
    Predicate.isObject(value.target) &&
    boundedName(value.target.connectorId) &&
    (value.target.linkId === null || boundedName(value.target.linkId))
      ? {
          connectorId: value.target.connectorId as string,
          linkId: value.target.linkId as string | null,
        }
      : undefined;
  if (value.target !== undefined && target === undefined) return undefined;
  return {
    attachmentId,
    server,
    tool,
    resourceUri,
    ...(boundedName(value.originCallId) ? { originCallId: value.originCallId as string } : {}),
    ...(target ? { target } : {}),
    ...(csp === undefined ? {} : { csp }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(typeof value.prefersBorder === "boolean" ? { prefersBorder: value.prefersBorder } : {}),
    ...(boundedName(value.provider) === undefined ? {} : { provider: value.provider as string }),
  };
}

export function mcpAppReferencesEqual(left: McpAppReference, right: McpAppReference): boolean {
  return (
    left.attachmentId === right.attachmentId &&
    left.server === right.server &&
    left.tool === right.tool &&
    left.resourceUri === right.resourceUri &&
    left.originCallId === right.originCallId &&
    left.target?.connectorId === right.target?.connectorId &&
    left.target?.linkId === right.target?.linkId
  );
}

export function readMcpAppResourceUri(meta: unknown): string | undefined {
  if (!Predicate.isObject(meta)) return undefined;
  const nested = Predicate.isObject(meta.ui) ? meta.ui.resourceUri : undefined;
  const uri = nested ?? meta["ui/resourceUri"];
  return typeof uri === "string" && uri.startsWith(MCP_APP_RESOURCE_SCHEME) ? uri : undefined;
}

export function mcpAppToolCallableByApp(meta: unknown): boolean {
  const visibility =
    Predicate.isObject(meta) && Predicate.isObject(meta.ui) ? meta.ui.visibility : undefined;
  return !Array.isArray(visibility) || visibility.includes("app");
}

/**
 * The Content-Security-Policy for an app document, per the spec's
 * construction: undeclared origins stay blocked, and nothing loads from the
 * host's own origin ('self' would reach T3's API).
 */
export function mcpAppContentSecurityPolicy(csp: McpAppCsp | undefined): string {
  const resources = csp?.resourceDomains?.join(" ") ?? "";
  const list = (domains: ReadonlyArray<string> | undefined, fallback: string) =>
    domains === undefined || domains.length === 0 ? fallback : domains.join(" ");
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${resources}`.trim(),
    `style-src 'unsafe-inline' ${resources}`.trim(),
    `img-src data: blob: ${resources}`.trim(),
    `font-src data: ${resources}`.trim(),
    `media-src data: blob: ${resources}`.trim(),
    `connect-src ${list(csp?.connectDomains, "'none'")}`,
    `frame-src ${list(csp?.frameDomains, "'none'")}`,
    "object-src 'none'",
    `base-uri ${list(csp?.baseUriDomains, "'none'")}`,
    "form-action 'none'",
  ].join("; ");
}

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * The asset route's `sandbox` header already makes the origin opaque; browsers
 * enforce both policies, so the document can only tighten this one, never widen
 * it.
 */
export function injectMcpAppCsp(html: string, csp: McpAppCsp | undefined): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(
    mcpAppContentSecurityPolicy(csp),
  )}">`;
  // After a leading doctype, so the document stays in standards mode; the
  // parser moves the tag into the head it opens.
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
  return doctype
    ? `${doctype[0]}${meta}${html.slice(doctype[0].length)}`
    : `<!doctype html>${meta}${html}`;
}

/**
 * The bridge uses an opaque origin, so authenticate messages by parent window.
 */
export function injectMcpAppThemeBootstrap(html: string): string {
  const script = `<script>
(() => {
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.jsonrpc !== "2.0") return;
    const theme = message.method === "ui/notifications/host-context-changed"
      ? message.params?.theme
      : message.id !== undefined && message.method === undefined
        ? message.result?.hostContext?.theme
        : undefined;
    if (theme === "light" || theme === "dark") {
      document.documentElement.style.colorScheme = theme;
    }
  });
})();
</script>`;
  const prefix =
    /^\uFEFF?\s*<!doctype[^>]*>\s*(?:<meta\s+http-equiv="Content-Security-Policy"[^>]*>)?/i.exec(
      html,
    );
  return prefix
    ? `${prefix[0]}${script}${html.slice(prefix[0].length)}`
    : `<!doctype html>${script}${html}`;
}

/**
 * Analytics libraries often read cookies during startup. An opaque document
 * has none, but browsers throw instead of returning an empty cookie string.
 */
export function injectMcpAppCookieBootstrap(html: string): string {
  const bootstrap = `<script>(function(){try{void document.cookie;}catch(error){if(error&&error.name==="SecurityError"){Object.defineProperty(document,"cookie",{configurable:true,get:function(){return "";},set:function(){}});}}})();</script>`;
  // Saved captures begin with the CSP inserted by injectMcpAppCsp. Keep it
  // ahead of executable code, including this bootstrap, without rewriting it.
  const prefix =
    /^(?:\uFEFF?\s*<!doctype[^>]*>\s*)?(?:<meta http-equiv="Content-Security-Policy" content="[^"]*">)?/i.exec(
      html,
    )![0];
  return `${prefix}${bootstrap}${html.slice(prefix.length)}`;
}

/**
 * Camera, microphone and location are not delegated, even when the server declares them: F5 has
 * no consent prompt that names the server yet, and the desktop would otherwise grant them silently.
 */
export function mcpAppAllowAttribute(permissions: McpAppPermissions | undefined): string {
  return permissions?.clipboardWrite ? "clipboard-write" : "";
}

export function clampMcpAppHeight(height: number): number {
  if (!Number.isFinite(height)) return MCP_APP_DEFAULT_HEIGHT;
  return Math.round(Math.min(MCP_APP_MAX_HEIGHT, Math.max(MCP_APP_MIN_HEIGHT, height)));
}

export function mcpAppFileName(reference: McpAppReference): string {
  const name = reference.tool.replace(/[^\w.-]+/g, "-").slice(0, 80) || "app";
  return `${name}.html`;
}

/** Bind an app reference to the tool item that produced it before exposing host capabilities. */
export function readMcpAppReferenceForTool(
  value: unknown,
  server: string,
  tool: string,
): McpAppReference | undefined {
  const reference = readMcpAppReference(value);
  return reference?.server === server && reference.tool === tool ? reference : undefined;
}

/** Keep only the MCP result fields accepted by the app host protocol. */
export function readMcpAppToolResult(
  value: unknown,
): import("@t3tools/contracts").McpAppToolResult | undefined {
  if (!Predicate.isObject(value) || !Array.isArray(value.content) || value.content.length > 1000)
    return undefined;
  return {
    content: value.content,
    ...(Predicate.isObject(value.structuredContent) && !Array.isArray(value.structuredContent)
      ? { structuredContent: value.structuredContent }
      : {}),
    ...(value.isError === true ? { isError: true } : {}),
    ...(Predicate.isObject(value._meta) && !Array.isArray(value._meta)
      ? { _meta: value._meta }
      : {}),
  };
}

/** Runs before app scripts and keeps the document's private liveness port out of their reach. */
export function injectMcpAppDocumentGuard(
  html: string,
  nonce: string,
  colorScheme?: "light" | "dark",
): string {
  const token = JSON.stringify(nonce).replace(/</g, "\\u003c");
  // The app paints before `ui/initialize` tells it the theme; a dark host would otherwise show
  // a white frame until then.
  const scheme =
    colorScheme === "light" || colorScheme === "dark"
      ? `document.documentElement.style.colorScheme=${JSON.stringify(colorScheme)};`
      : "";
  const script = `<script>(()=>{${scheme}
    const token=${token},channel=new MessageChannel(),port=channel.port1;
    const send=port.postMessage.bind(port),close=port.close.bind(port);
    // Capture the native getter before app scripts can replace navigator properties.
    const activation=navigator.userActivation;
    const isActive=activation&&Object.getOwnPropertyDescriptor(Object.getPrototypeOf(activation),"isActive")?.get?.bind(activation);
    let active=true;
    port.onmessage=(event)=>{if(event.isTrusted&&active&&typeof event.data?.ping==="string")send({pong:event.data.ping,userActive:isActive?.()===true});};
    port.start();
    window.addEventListener("pagehide",(event)=>{if(event.isTrusted){active=false;send({leave:true});close();}},{capture:true});
    window.addEventListener("keydown",(event)=>{if(event.isTrusted&&event.key==="Escape")send({escape:true});},{capture:true});
    parent.postMessage({f5McpDocument:token},"*",[channel.port2]);
  })();</script>`;
  const prefix =
    /^\uFEFF?\s*<!doctype[^>]*>\s*(?:<meta\s+http-equiv="Content-Security-Policy"[^>]*>)?/i.exec(
      html,
    );
  return prefix
    ? `${prefix[0]}${script}${html.slice(prefix[0].length)}`
    : `<!doctype html>${script}${html}`;
}

export interface McpAppView {
  readonly reference: McpAppReference;
  readonly arguments: unknown;
  readonly result: import("@t3tools/contracts").McpAppToolResult;
}
export function readMcpAppView(value: unknown): McpAppView | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const reference = readMcpAppReference(value.reference);
  const result = readMcpAppToolResult(value.result);
  return reference && result
    ? { reference, result, arguments: Predicate.isObject(value.arguments) ? value.arguments : {} }
    : undefined;
}

/** The catalog, rather than the widget, owns visibility and the read-only hint. */
export function findMcpAppToolPolicy(
  tools: ReadonlyArray<unknown>,
  name: string,
): Omit<import("@t3tools/contracts").McpAppToolInfo, "sessionIdentity"> | undefined {
  if (tools.length > 2000) return undefined;
  const matches = tools.filter((tool) => Predicate.isObject(tool) && tool.name === name);
  const tool = matches.length === 1 && Predicate.isObject(matches[0]) ? matches[0] : undefined;
  if (!tool || !mcpAppToolCallableByApp(tool._meta)) return undefined;
  return {
    name,
    readOnlyHint: Predicate.isObject(tool.annotations) && tool.annotations.readOnlyHint === true,
    ...(typeof tool.description === "string"
      ? { description: tool.description.slice(0, 1000) }
      : {}),
  };
}
