import { beforeEach, expect, it } from "vitest";

import {
  allowsAppPermission,
  createEmbeddedFrameNavigationGuard,
  installAppFramePermissionPolicy,
  isAppRendererUrl,
} from "./appFramePolicy";

let guard = createEmbeddedFrameNavigationGuard();
beforeEach(() => {
  guard = createEmbeddedFrameNavigationGuard();
});
const navigation = (
  frameUrl: string | undefined,
  url: string,
  options: { isMainFrame?: boolean; isSameDocument?: boolean; frameIds?: number[] } = {},
) => ({
  isMainFrame: options.isMainFrame ?? false,
  isSameDocument: options.isSameDocument ?? false,
  frameIds: options.frameIds ?? [1],
  frameUrl,
  url,
});

it("keeps an HTML render or MCP app from navigating its frame anywhere else", () => {
  // Script navigation, a meta refresh and a form submission all reach this as a frame navigation.
  expect(guard(navigation("about:srcdoc", "https://attacker.example/?d=1"))).toBe(true);
  expect(guard(navigation("about:srcdoc", "data:text/html,x"))).toBe(true);
  expect(guard(navigation("about:srcdoc", "f5://new?prompt=x"))).toBe(true);
});

it("still blocks the frame after it changes its own URL first", () => {
  // `location.hash = "x"` is a same-document navigation, and the frame's URL becomes
  // about:srcdoc#x.
  expect(guard(navigation("about:srcdoc", "about:srcdoc#x", { isSameDocument: true }))).toBe(false);
  expect(guard(navigation("about:srcdoc#x", "https://attacker.example/?d=1"))).toBe(true);
  // Leaving for about:blank is allowed, but the frame stays protected there.
  expect(guard(navigation("about:srcdoc", "about:blank", { frameIds: [2] }))).toBe(false);
  expect(guard(navigation("about:blank", "https://attacker.example/", { frameIds: [2] }))).toBe(
    true,
  );
  // So is a frame nested in a protected one.
  expect(guard(navigation("about:blank", "https://attacker.example/", { frameIds: [3, 2] }))).toBe(
    true,
  );
});

it("lets a frame load its own document and leaves other frames and the app alone", () => {
  expect(guard(navigation(undefined, "about:srcdoc"))).toBe(false);
  expect(guard(navigation("about:blank", "about:srcdoc", { frameIds: [4] }))).toBe(false);
  expect(guard(navigation("about:srcdoc", "about:srcdoc"))).toBe(false);
  expect(guard(navigation("about:srcdoc", "about:srcdoc#section", { isSameDocument: true }))).toBe(
    false,
  );
  // Workspace media frames load server asset URLs.
  expect(guard(navigation("", "http://127.0.0.1:3773/api/assets/x.pdf", { frameIds: [5] }))).toBe(
    false,
  );
  expect(guard(navigation("about:srcdoc", "https://example.com/", { isMainFrame: true }))).toBe(
    false,
  );
});

it("denies embedded frames the camera, microphone and location but keeps the app's own", () => {
  const origin = "t3://app";
  for (const permission of ["media", "geolocation", "notifications", "clipboard-read"]) {
    expect(allowsAppPermission(permission, { isMainFrame: false }, origin, origin)).toBe(false);
    expect(allowsAppPermission(permission, { isMainFrame: true }, origin, origin)).toBe(true);
    expect(
      allowsAppPermission(permission, { isMainFrame: true }, "https://example.test", origin),
    ).toBe(false);
  }
  expect(
    allowsAppPermission("clipboard-sanitized-write", { isMainFrame: false }, origin, origin),
  ).toBe(true);
  for (const requestingUrl of ["null", "about:srcdoc#document"]) {
    expect(
      allowsAppPermission(
        "clipboard-sanitized-write",
        { isMainFrame: false, embeddingOrigin: origin },
        requestingUrl,
        origin,
      ),
    ).toBe(true);
    expect(
      allowsAppPermission(
        "clipboard-read",
        { isMainFrame: false, embeddingOrigin: origin },
        requestingUrl,
        origin,
      ),
    ).toBe(false);
    expect(
      allowsAppPermission(
        "fullscreen",
        { isMainFrame: false, embeddingOrigin: "https://untrusted.test" },
        requestingUrl,
        origin,
      ),
    ).toBe(false);
  }
});

it("recognizes only the configured app navigation origin", () => {
  expect(isAppRendererUrl("t3://app/thread", "t3://app")).toBe(true);
  expect(isAppRendererUrl("t3://elsewhere/thread", "t3://app")).toBe(false);
  expect(isAppRendererUrl("invalid url", "t3://app")).toBe(false);
  expect(isAppRendererUrl("http://localhost:5173/thread", "http://localhost:5173")).toBe(true);
  expect(isAppRendererUrl("http://localhost:5174/thread", "http://localhost:5173")).toBe(false);
});

it("installs both handlers once per session", () => {
  const calls: string[] = [];
  let request: ((permission: string, isMainFrame: boolean) => boolean) | undefined;
  const session = {
    setPermissionRequestHandler: (
      handler: (
        contents: unknown,
        permission: string,
        callback: (granted: boolean) => void,
        details: { isMainFrame?: boolean; requestingUrl?: string },
      ) => void,
    ) => {
      calls.push("request");
      request = (permission, isMainFrame) => {
        let granted = true;
        handler(null, permission, (value) => (granted = value), {
          isMainFrame,
          requestingUrl: "t3://app",
        });
        return granted;
      };
    },
    setPermissionCheckHandler: () => calls.push("check"),
  };
  installAppFramePermissionPolicy(session, "t3://app");
  installAppFramePermissionPolicy(session, "t3://app");
  expect(calls).toEqual(["request", "check"]);
  expect(request?.("media", false)).toBe(false);
  expect(request?.("media", true)).toBe(true);
});
