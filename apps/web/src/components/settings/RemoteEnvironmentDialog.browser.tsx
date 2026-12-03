import "../../index.css";
import { WS_METHODS, type RemoteEnvironmentTestResult } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const request = vi.hoisted(() => vi.fn<(method: string, input?: unknown) => Promise<unknown>>());
vi.mock("../../remoteEnvironments", () => ({ remoteEnvironmentRequest: request }));

const { RemoteEnvironmentDialog } = await import("./RemoteEnvironmentDialog");

const consentRequired: RemoteEnvironmentTestResult = {
  checks: [
    { id: "openssh", status: "ok" },
    {
      id: "host-key",
      status: "fail",
      detail: "This SSH host disables host-key checking. Explicit consent is required.",
    },
    { id: "sign-in", status: "skipped" },
    { id: "platform", status: "skipped" },
    { id: "glibc", status: "skipped" },
    { id: "disk", status: "skipped" },
    { id: "runtime", status: "skipped" },
  ],
  hostKeyConsentRequired: true,
  command: "ssh devbox",
};
const passing: RemoteEnvironmentTestResult = {
  checks: consentRequired.checks.map((check) => ({ id: check.id, status: "ok" })),
  hostKeyConsentRequired: false,
};

afterEach(() => {
  request.mockReset();
});

it("tests an alias, asks for host-key consent inline and saves without navigating", async () => {
  request.mockImplementation(async (method, input) => {
    if (method === WS_METHODS.environmentsSuggestHosts) return { hosts: ["devbox", "build-vm"] };
    if (method === WS_METHODS.environmentsTest)
      return (input as { allowUnverifiedHostKey?: boolean }).allowUnverifiedHostKey
        ? passing
        : consentRequired;
    if (method === WS_METHODS.environmentsAdd) return { id: "a".repeat(32), ...(input as object) };
    throw new Error("unexpected " + method);
  });
  const onSaved = vi.fn();
  const onOpenChange = vi.fn();
  await render(<RemoteEnvironmentDialog open onOpenChange={onOpenChange} onSaved={onSaved} />);
  // No consent switch until a test shows the alias needs it.
  expect(page.getByRole("switch", { name: "Allow an unverified host key" }).query()).toBeNull();
  await page.getByRole("combobox", { name: "SSH host" }).fill("devbox");
  await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("devbox");
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect.element(page.getByText("Fix it in a terminal:")).toBeVisible();
  await expect.element(page.getByText("ssh devbox", { exact: true })).toBeVisible();
  // Each check speaks its status, since the icons are hidden from assistive technology.
  expect(document.querySelector('[data-check="host-key"]')?.textContent).toContain(
    "Host key: Failed",
  );
  expect(document.querySelector('[data-check="sign-in"]')?.textContent).toContain(
    "Non-interactive sign-in: Skipped",
  );
  // The server refuses this alias without consent, so it cannot be saved yet.
  await expect.element(page.getByRole("button", { name: "Add remote" })).toBeDisabled();
  const consent = page.getByRole("switch", { name: "Allow an unverified host key" });
  await consent.click();
  await expect.element(page.getByRole("button", { name: "Add remote" })).toBeEnabled();
  // Changing consent invalidates the earlier result.
  await expect.element(page.getByText("Fix it in a terminal:")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect.element(page.getByRole("list", { name: "Connection check results" })).toBeVisible();
  expect(
    request.mock.calls.filter(([method]) => method === WS_METHODS.environmentsTest).at(-1)?.[1],
  ).toEqual({ host: "devbox", allowUnverifiedHostKey: true });
  await page.getByRole("switch", { name: "Update the runtime automatically" }).click();
  await page.getByRole("button", { name: "Add remote" }).click();
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(request).toHaveBeenCalledWith(WS_METHODS.environmentsAdd, {
    name: "devbox",
    routes: [{ kind: "ssh", host: "devbox", allowUnverifiedHostKey: true }],
    keepRunning: true,
    stayConnected: false,
    autoUpdate: "off",
  });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it("drops consent when an edited remote points at another alias", async () => {
  request.mockImplementation(async (method, input) => {
    if (method === WS_METHODS.environmentsSuggestHosts) return { hosts: [] };
    if (method === WS_METHODS.environmentsUpdate) return (input as { settings: object }).settings;
    throw new Error("unexpected " + method);
  });
  const editing = {
    id: "b".repeat(32),
    name: "vm",
    routes: [{ kind: "ssh", host: "vm", allowUnverifiedHostKey: true }],
    status: "disconnected",
  } as never;
  await render(<RemoteEnvironmentDialog open onOpenChange={() => {}} editing={editing} />);
  const host = page.getByRole("combobox", { name: "SSH host" });
  await expect.element(host).toHaveValue("vm");
  await expect
    .element(page.getByRole("switch", { name: "Allow an unverified host key" }))
    .toBeChecked();
  await host.fill("other-vm");
  // Consent was given for "vm", not for the new alias, so the switch is gone.
  expect(page.getByRole("switch", { name: "Allow an unverified host key" }).query()).toBeNull();
  await page.getByRole("button", { name: "Save" }).click();
  await vi.waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      WS_METHODS.environmentsUpdate,
      expect.objectContaining({
        settings: expect.objectContaining({
          routes: [{ kind: "ssh", host: "other-vm", allowUnverifiedHostKey: false }],
        }),
      }),
    ),
  );
});

it("ignores a test result that arrives after the host changed and reads aliases on each open", async () => {
  let answer!: (result: RemoteEnvironmentTestResult) => void;
  request.mockImplementation(async (method) => {
    if (method === WS_METHODS.environmentsSuggestHosts) return { hosts: ["devbox"] };
    if (method === WS_METHODS.environmentsTest)
      return new Promise<RemoteEnvironmentTestResult>((resolve) => (answer = resolve));
    throw new Error("unexpected " + method);
  });
  const screen = await render(<RemoteEnvironmentDialog open onOpenChange={() => {}} />);
  await page.getByRole("combobox", { name: "SSH host" }).fill("devbox");
  await page.getByRole("button", { name: "Test connection" }).click();
  await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
  await page.getByRole("combobox", { name: "SSH host" }).fill("build-vm");
  answer(consentRequired);
  // The late answer describes devbox, so nothing about it appears under build-vm.
  await expect.element(page.getByRole("button", { name: "Test connection" })).toBeEnabled();
  expect(page.getByText("Fix it in a terminal:").query()).toBeNull();
  expect(page.getByRole("switch", { name: "Allow an unverified host key" }).query()).toBeNull();
  await screen.rerender(<RemoteEnvironmentDialog open={false} onOpenChange={() => {}} />);
  await screen.rerender(<RemoteEnvironmentDialog open onOpenChange={() => {}} />);
  await vi.waitFor(() =>
    expect(
      request.mock.calls.filter(([method]) => method === WS_METHODS.environmentsSuggestHosts),
    ).toHaveLength(2),
  );
});

it("keeps a save that finishes after Cancel out of the next dialog session", async () => {
  const answers: Array<{ resolve: (row: unknown) => void; reject: (error: Error) => void }> = [];
  request.mockImplementation(async (method, input) => {
    if (method === WS_METHODS.environmentsSuggestHosts) return { hosts: [] };
    if (method === WS_METHODS.environmentsAdd)
      return new Promise((resolve, reject) =>
        answers.push({
          resolve: () => resolve({ id: "c".repeat(32), ...(input as object) }),
          reject,
        }),
      );
    throw new Error("unexpected " + method);
  });
  const onSaved = vi.fn();
  const onOpenChange = vi.fn();
  const screen = await render(
    <RemoteEnvironmentDialog open onOpenChange={onOpenChange} onSaved={onSaved} />,
  );
  await page.getByRole("combobox", { name: "SSH host" }).fill("first");
  await page.getByRole("button", { name: "Add remote" }).click();
  await vi.waitFor(() => expect(answers).toHaveLength(1));
  // Cancel while the save runs, then start adding another remote.
  await screen.rerender(
    <RemoteEnvironmentDialog open={false} onOpenChange={onOpenChange} onSaved={onSaved} />,
  );
  await screen.rerender(
    <RemoteEnvironmentDialog open onOpenChange={onOpenChange} onSaved={onSaved} />,
  );
  await page.getByRole("combobox", { name: "SSH host" }).fill("second");
  await expect.element(page.getByRole("button", { name: "Add remote" })).toBeEnabled();
  answers[0]!.reject(new Error("first failed"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(page.getByRole("alert").query()).toBeNull();
  await page.getByRole("button", { name: "Add remote" }).click();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  await screen.rerender(
    <RemoteEnvironmentDialog open={false} onOpenChange={onOpenChange} onSaved={onSaved} />,
  );
  await screen.rerender(
    <RemoteEnvironmentDialog open onOpenChange={onOpenChange} onSaved={onSaved} />,
  );
  answers[1]!.resolve(undefined);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The old success neither closes the new session nor reports into it.
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
  expect(onSaved).not.toHaveBeenCalled();
  await expect.element(page.getByRole("combobox", { name: "SSH host" })).toHaveValue("");
});

it("keeps the dialog open with the error when saving fails", async () => {
  request.mockImplementation(async (method) => {
    if (method === WS_METHODS.environmentsSuggestHosts) return { hosts: [] };
    throw new Error("A remote with this name exists.");
  });
  const onOpenChange = vi.fn();
  await render(<RemoteEnvironmentDialog open onOpenChange={onOpenChange} />);
  await page.getByRole("combobox", { name: "SSH host" }).fill("devbox");
  await page.getByRole("button", { name: "Add remote" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("A remote with this name exists.");
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
});
