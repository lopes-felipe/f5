import { expect, it, vi } from "vitest";
import { environmentUrl } from "./environmentUrl";
import { localPathBridge } from "./localPathBridge";
import { visibleEnvironmentId } from "./environmentCapabilities";
import { setVisibleEnvironmentPathReader } from "./environmentRoutePath";
import { useStore } from "./store";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import type { Project, Thread } from "./types";

it("keeps relative assets on their environment's gateway", () => {
  const id = "b".repeat(32);
  expect(environmentUrl(id, "/attachments/abc?download=1", "")).toBe(
    "/env/" + id + "/attachments/abc?download=1",
  );
  expect(environmentUrl("local", "/attachments/abc", "")).toBe("/attachments/abc");
  expect(() => environmentUrl(id, "/%2e%2e/%2e%2e/auth/status", "")).toThrow(
    "URL leaves its environment.",
  );
});

it("refuses a remote path before invoking the desktop bridge", () => {
  const open = vi.fn();
  expect(() =>
    localPathBridge({ environmentId: "b".repeat(32), path: "/repo/file" }, open),
  ).toThrow("requires a path on this computer");
  expect(open).not.toHaveBeenCalled();
});

it("uses the router's thread for desktop hash history and refuses ambiguous local paths", () => {
  const remote = "b".repeat(32);
  const saved = useStore.getState();
  const path = "/repo/shared";
  useStore.setState({
    projects: [
      { id: ProjectId.makeUnsafe("local-project"), cwd: path } as Project,
      { id: ProjectId.makeUnsafe("remote-project"), cwd: path, environmentId: remote } as Project,
    ],
    threads: [{ id: ThreadId.makeUnsafe("remote-thread"), environmentId: remote } as Thread],
  });
  vi.stubGlobal("window", { location: { pathname: "/app/index.html", hash: "#/remote-thread" } });
  const open = vi.fn();
  try {
    setVisibleEnvironmentPathReader(() => window.location.hash.slice(1));
    expect(visibleEnvironmentId()).toBe(remote);
    expect(() => localPathBridge({ environmentId: "local", path: "/etc/hosts" }, open)).toThrow();
    setVisibleEnvironmentPathReader(() => "/local-thread");
    expect(() =>
      localPathBridge({ environmentId: "local", path: path + "/same.txt" }, open),
    ).toThrow();
    expect(open).not.toHaveBeenCalled();
  } finally {
    setVisibleEnvironmentPathReader(undefined);
    vi.unstubAllGlobals();
    useStore.setState({ projects: saved.projects, threads: saved.threads });
  }
});
