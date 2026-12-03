import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../../index.css";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { ThreadId } from "@t3tools/contracts";
import { updateAppSettings } from "../../appSettings";
import { HtmlRenderThemeProvider } from "../../hooks/useHtmlRenderTheme";
import { OpenLinkThread } from "../../hooks/useOpenLink";
import { BUILTIN_THEME_PALETTES } from "../../themePalette";
import { useRightPanelStore } from "../../rightPanelStore";
import { TooltipProvider } from "../ui/tooltip";
import { HtmlRenderFrame } from "./HtmlRenderFrame";

const api = vi.hoisted(() => ({
  bindings: [] as import("@t3tools/contracts").ResolvedKeybindingsConfig,
  openExternal: vi.fn(async () => undefined),
  interactive: false,
  updateModelContext: vi.fn(async (_input: unknown) => undefined),
  submit: vi.fn(async (_threadId: unknown, _text: string) => "sent" as const),
}));
vi.mock("../../nativeApi", async () => {
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  const nativeApi = () => ({
    shell: api,
    server: {
      getConfig: async () => ({
        keybindings: api.bindings,
        settings: { ...DEFAULT_SERVER_SETTINGS, htmlRenderInteractivity: api.interactive },
      }),
    },
    htmlRender: { updateModelContext: api.updateModelContext },
  });
  return { readNativeApi: nativeApi, ensureNativeApi: nativeApi };
});
vi.mock("./hostApproval", async (original) => ({
  ...(await original<typeof import("./hostApproval")>()),
  submitThreadMessage: api.submit,
}));
const reference = { attachmentId: "html-page", title: "HTML widget", height: 120 };
const originalFetch = globalThis.fetch;
let source = "";
let active: Awaited<ReturnType<typeof render>> | undefined;
beforeEach(() => {
  source = "<p>Hello</p>";
  api.bindings = [];
  api.openExternal.mockClear();
  api.interactive = false;
  api.updateModelContext.mockClear();
  api.submit.mockClear();
  localStorage.clear();
  window.desktopBridge = {
    openExternal: api.openExternal,
    setTheme: async () => undefined,
  } as never;
  useRightPanelStore.setState({ byThreadId: {}, closedHistory: [] });
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
    String(input).includes("/attachments/html-")
      ? Promise.resolve(new Response(source, { headers: { "content-type": "text/html" } }))
      : originalFetch(input, init),
  );
});
afterEach(async () => {
  await active?.unmount();
  active = undefined;
  delete window.desktopBridge;
  vi.restoreAllMocks();
});
async function mount(onImageExpand = vi.fn(), owner?: ThreadId, threadId?: ThreadId) {
  active = await render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <OpenLinkThread.Provider value={owner}>
        <TooltipProvider>
          <HtmlRenderFrame
            reference={reference}
            threadId={threadId}
            onImageExpand={onImageExpand}
          />
        </TooltipProvider>
      </OpenLinkThread.Provider>
    </QueryClientProvider>,
  );
  await expect
    .poll(() => document.querySelector<HTMLIFrameElement>('iframe[title="HTML widget"]')?.srcdoc)
    .toContain("Hello");
}
it("runs JavaScript in an opaque sandbox that cannot access the parent or Node", async () => {
  const reports: unknown[] = [];
  const receive = (event: MessageEvent) => {
    if (event.data?.probe) reports.push(event.data);
  };
  window.addEventListener("message", receive);
  source =
    '<p>Hello</p><script>let parentAccess=false;try{parentAccess=!!parent.document.body}catch{}parent.postMessage({probe:true,parentAccess,node:typeof process,require:typeof require},"*");</script>';
  try {
    await mount();
    await expect
      .poll(() => reports)
      .toEqual([{ probe: true, parentAccess: false, node: "undefined", require: "undefined" }]);
    expect(document.querySelector('iframe[title="HTML widget"]')?.getAttribute("sandbox")).toBe(
      "allow-scripts",
    );
    expect(
      document.querySelector<HTMLIFrameElement>('iframe[title="HTML widget"]')?.srcdoc,
    ).toContain("default-src 'none'");
  } finally {
    window.removeEventListener("message", receive);
  }
});
it("opens links externally without navigating the parent", async () => {
  source =
    '<a style="display:block;height:120px;width:100%" href="https://example.test/review">Hello</a>';
  await mount();
  await page.getByTitle("HTML widget", { exact: true }).click();
  await expect.poll(() => api.openExternal.mock.calls).toEqual([["https://example.test/review"]]);
});
it("opens pull request links beside the thread, like chat links", async () => {
  const thread = ThreadId.makeUnsafe("html-render-owner");
  source =
    '<a style="display:block;height:120px;width:100%" href="https://github.com/org/repo/pull/7">Hello</a>';
  await mount(vi.fn(), thread);
  await page.getByTitle("HTML widget", { exact: true }).click();
  await expect
    .poll(() => useRightPanelStore.getState().byThreadId[thread]?.activeSurfaceId)
    .toBe("pr:github:github.com/org/repo#7");
  expect(api.openExternal).not.toHaveBeenCalled();
});
it.each([
  [
    "image/png",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ],
  [
    "image/svg+xml",
    "data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%3E%3C%2Fsvg%3E",
  ],
])("opens rendered %s images through the existing image viewer", async (mimeType, src) => {
  const image = vi.fn();
  source = `<p style="display:none">Hello</p><img alt="Diagram" style="display:block;height:120px;width:100%" src="${src}">`;
  await mount(image);
  await page.getByTitle("HTML widget", { exact: true }).click();
  await expect.poll(() => image.mock.calls.length).toBe(1);
  expect(image.mock.calls[0]![0].images[0]).toMatchObject({
    src,
    name: "Diagram",
    mimeType,
  });
});
it("supports fullscreen zoom and returns inline when Escape is pressed inside the frame", async () => {
  await mount();
  // The page shows bare on the thread, with no title bar of its own.
  expect(page.getByText("HTML widget", { exact: true }).query()).toBeNull();
  await page.getByRole("figure", { name: "HTML render: HTML widget" }).hover();
  await page.getByRole("button", { name: "Open full screen", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("HTML widget", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "Reset zoom", exact: true }))
    .toHaveTextContent("125%");
  for (let step = 0; step < 3; step++)
    await page.getByRole("button", { name: "Zoom out", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Zoom out", exact: true })).toBeDisabled();
  await expect
    .element(page.getByRole("button", { name: "Reset zoom", exact: true }))
    .toHaveTextContent("50%");
  await page.getByRole("button", { name: "Reset zoom", exact: true }).click();
  await expect
    .element(page.getByRole("button", { name: "Reset zoom", exact: true }))
    .toHaveTextContent("100%");
  await dialog.getByTitle("HTML widget", { exact: true }).click();
  await userEvent.keyboard("{Escape}");
  await expect.poll(() => page.getByRole("dialog").query()).toBeNull();
});

it("ignores forged page commands and extra channel handshakes", async () => {
  source = `<p>Hello</p><script>parent.postMessage({f5HtmlRender:__f5Bridge,type:'link',value:'https://forged.test/'},'*');const fake=new MessageChannel();parent.postMessage({f5HtmlRender:__f5Bridge,type:'connect'},'*',[fake.port2]);fake.port1.postMessage({f5HtmlRender:__f5Bridge,type:'link',value:'https://forged.test/'});</script>`;
  await mount();
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  expect(api.openExternal).not.toHaveBeenCalled();
});

it("forwards configured trusted shortcuts using captured native key getters", async () => {
  api.bindings = [
    {
      command: "commandPalette.toggle",
      shortcut: {
        key: "k",
        ctrlKey: true,
        metaKey: false,
        modKey: false,
        shiftKey: false,
        altKey: false,
      },
    },
  ];
  source = `<p>Hello</p><script>Object.defineProperty(KeyboardEvent.prototype,'key',{get(){return 'Delete'}});</script>`;
  const keys: string[] = [];
  const receive = (event: KeyboardEvent) => {
    if (!event.isTrusted) keys.push(event.key);
  };
  window.addEventListener("keydown", receive);
  try {
    await mount();
    await page.getByTitle("HTML widget", { exact: true }).click();
    await userEvent.keyboard("{Control>}k{/Control}");
    await expect.poll(() => keys).toContain("k");
    expect(keys).not.toContain("Delete");
  } finally {
    window.removeEventListener("keydown", receive);
  }
});
it("scrolls the thread when the wheel turns over an inline page", async () => {
  source = '<p style="height:300px;margin:0">Hello</p>';
  active = await render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <div data-testid="thread" style={{ height: "500px", overflowY: "auto" }}>
          <HtmlRenderFrame reference={reference} onImageExpand={vi.fn()} />
          <div style={{ height: "1000px" }} />
        </div>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const thread = page.getByTestId("thread").element();
  const frame = page.getByTitle("HTML widget", { exact: true });
  // The reported height shows the page's script is connected and handling the wheel.
  // The page's 300px plus the 8px gutter on each side.
  await expect.poll(() => frame.query()?.getBoundingClientRect().height).toBe(316);
  await userEvent.wheel(frame, { delta: { y: 100 } });
  await expect.poll(() => thread.scrollTop).toBeGreaterThan(0);
});
it("holds the page's height with an empty busy box, not a skeleton, while it loads", async () => {
  vi.mocked(globalThis.fetch).mockImplementation(() => new Promise<Response>(() => undefined));
  active = await render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <HtmlRenderFrame
          reference={{ ...reference, attachmentId: "html-loading", height: 400 }}
          onImageExpand={vi.fn()}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await expect.poll(() => document.querySelector('[aria-busy="true"]')).not.toBeNull();
  const loading = document.querySelector<HTMLElement>('[aria-busy="true"]')!;
  expect(loading.getBoundingClientRect().height).toBe(400);
  expect(loading.childElementCount).toBe(0);
  expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
});

let nextPage = 0;
/** A fresh attachment id, so no test starts from another test's remembered height. */
const freshReference = (height = 120) => ({
  attachmentId: `html-fresh-${++nextPage}`,
  title: "HTML widget",
  height,
});
function Harness(props: {
  reference: { attachmentId: string; title: string; height: number };
  appearance?: "light" | "dark";
  wrap?: (children: React.ReactNode) => React.ReactNode;
}) {
  const frame = <HtmlRenderFrame reference={props.reference} onImageExpand={vi.fn()} />;
  return (
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <HtmlRenderThemeProvider
          palette={BUILTIN_THEME_PALETTES[0]!}
          settings={{ uiFontFamily: "", monoFontFamily: "" }}
          appearance={props.appearance ?? "dark"}
        >
          {props.wrap ? props.wrap(frame) : frame}
        </HtmlRenderThemeProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
const inlineFrame = () => document.querySelector<HTMLIFrameElement>('iframe[title="HTML widget"]')!;
const frameHeight = () => inlineFrame()?.getBoundingClientRect().height;
function probes() {
  const reports: Array<{ source: MessageEventSource | null; data: Record<string, unknown> }> = [];
  const receive = (event: MessageEvent) => {
    if (event.data?.probe) reports.push({ source: event.source, data: event.data });
  };
  window.addEventListener("message", receive);
  return { reports, stop: () => window.removeEventListener("message", receive) };
}

it("fits a tall page inline and caps a very tall one, which scrolls inside", async () => {
  source = '<div style="height:3500px">Tall</div>';
  active = await render(<Harness reference={freshReference()} />);
  await expect.poll(frameHeight).toBe(3516);
  await active.unmount();
  source =
    '<div style="height:25000px">Very tall</div><script>setInterval(()=>parent.postMessage({probe:true,overflow:getComputedStyle(document.documentElement).overflow},"*"),50)</script>';
  const { reports, stop } = probes();
  try {
    active = await render(<Harness reference={freshReference()} />);
    await expect.poll(frameHeight).toBe(20_000);
    await expect.element(page.getByText(/This page is taller than 20,000px/)).toBeVisible();
    await expect.poll(() => reports.at(-1)?.data.overflow).toBe("auto");
    await page.getByRole("button", { name: "Open full screen", exact: true }).click();
    const fullscreen = page.getByRole("dialog").getByTitle("HTML widget", { exact: true });
    await expect.poll(() => fullscreen.query()?.getBoundingClientRect().height).toBe(25_016);
  } finally {
    stop();
  }
});

it("pauses a page that grows with its frame, and Retry sizing fits it again", async () => {
  // A CSSOM edit changes the page without a DOM mutation, so only Retry resumes it.
  source =
    "<style>body{min-height:100vh}</style><p>Grows</p><script>document.addEventListener('click',()=>{const sheets=document.styleSheets;sheets[sheets.length-1].cssRules[0].style.minHeight='0'})</script>";
  active = await render(<Harness reference={freshReference(300)} />);
  await expect.element(page.getByText(/Automatic sizing paused/)).toBeVisible();
  // Frozen where the run started, a round or two past the initial 300px.
  expect(frameHeight()).toBeLessThan(400);
  await page.getByTitle("HTML widget", { exact: true }).click();
  await page.getByRole("button", { name: "Retry sizing", exact: true }).click();
  await expect.poll(frameHeight).toBe(120);
  expect(page.getByText(/Automatic sizing paused/).query()).toBeNull();
});

it("resumes fitting a paused page once its content changes", async () => {
  source =
    "<style>body{min-height:100vh}</style><p>Grows</p><script>document.addEventListener('click',()=>{document.body.style.minHeight='0';document.body.insertAdjacentHTML('beforeend','<div style=\"height:900px\"></div>')})</script>";
  active = await render(<Harness reference={freshReference(300)} />);
  await expect.element(page.getByText(/Automatic sizing paused/)).toBeVisible();
  await page.getByTitle("HTML widget", { exact: true }).click();
  await expect.poll(frameHeight).toBeGreaterThan(900);
  expect(page.getByText(/Automatic sizing paused/).query()).toBeNull();
});

it("keeps fitting a page that grows steadily, as rows on a timer do", async () => {
  source =
    "<div id=rows></div><script>let n=0;const t=setInterval(()=>{document.getElementById('rows').insertAdjacentHTML('beforeend','<div style=\"height:20px\">row</div>');if(++n>=60)clearInterval(t)},25)</script>";
  active = await render(<Harness reference={freshReference(120)} />);
  await expect.poll(frameHeight, { timeout: 5000 }).toBe(60 * 20 + 16);
  expect(page.getByText(/Automatic sizing paused/).query()).toBeNull();
});

it("remounts a paused page at its frozen height without replaying the loop", async () => {
  source = "<style>body{min-height:100vh}</style><p>Grows</p>";
  const looping = freshReference(300);
  active = await render(<Harness reference={looping} />);
  await expect.element(page.getByText(/Automatic sizing paused/)).toBeVisible();
  const frozen = frameHeight()!;
  await active.unmount();
  for (let remount = 0; remount < 2; remount++) {
    const heights = new Set<number>();
    const sample = setInterval(() => {
      const height = frameHeight();
      if (height !== undefined) heights.add(height);
    }, 5);
    try {
      active = await render(<Harness reference={looping} />);
      await expect.element(page.getByText(/Automatic sizing paused/)).toBeVisible();
      await new Promise((resolve) => setTimeout(resolve, 400));
    } finally {
      clearInterval(sample);
    }
    expect([...heights]).toEqual([frozen]);
    await active.unmount();
  }
});

it("keeps a paused page still while the window resizes", async () => {
  source = "<style>body{min-height:100vh}</style><p>Grows</p>";
  active = await render(<Harness reference={freshReference(300)} />);
  await expect.element(page.getByText(/Automatic sizing paused/)).toBeVisible();
  const frozen = frameHeight()!;
  const heights = new Set<number>();
  const sample = setInterval(() => {
    const height = frameHeight();
    if (height !== undefined) heights.add(height);
  }, 5);
  try {
    for (const width of [900, 760, 620]) {
      await page.viewport(width, 800);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  } finally {
    clearInterval(sample);
  }
  expect([...heights]).toEqual([frozen]);
  expect(page.getByText(/Automatic sizing paused/).query()).not.toBeNull();
});

it("sends the wheel to the thread over a capped page instead of scrolling inside it", async () => {
  source =
    '<div style="height:25000px">Very tall</div><script>addEventListener("message",e=>{if(e.data==="scroll-inside")document.scrollingElement.scrollTop=1000});setInterval(()=>parent.postMessage({probe:true,top:document.scrollingElement.scrollTop},"*"),50)</script>';
  const { reports, stop } = probes();
  try {
    active = await render(
      <Harness
        reference={freshReference()}
        wrap={(frame) => (
          <div data-testid="thread" style={{ height: "500px", overflowY: "auto" }}>
            {frame}
            <div style={{ height: "1000px" }} />
          </div>
        )}
      />,
    );
    const thread = page.getByTestId("thread").element();
    await expect.poll(frameHeight).toBe(20_000);
    await userEvent.wheel(page.getByTitle("HTML widget", { exact: true }), { delta: { y: 300 } });
    await expect.poll(() => thread.scrollTop).toBeGreaterThan(0);
    const after = reports.length;
    await expect.poll(() => reports.length).toBeGreaterThan(after);
    expect(reports.at(-1)?.data.top).toBe(0);
    // Scrolled inside (by its scrollbar or keyboard), a wheel up still moves the thread,
    // so the timeline's own listener sees it and stops following the end.
    inlineFrame().contentWindow!.postMessage("scroll-inside", "*");
    await expect.poll(() => reports.at(-1)?.data.top).toBe(1000);
    const threadTop = thread.scrollTop;
    await userEvent.wheel(page.getByTitle("HTML widget", { exact: true }), { delta: { y: -200 } });
    await expect.poll(() => thread.scrollTop).toBeLessThan(threadTop);
    expect(reports.at(-1)?.data.top).toBe(1000);
  } finally {
    stop();
  }
});

it("lets a scroll box inside the page take the wheel, still telling the thread about wheels up", async () => {
  source =
    '<div id="box" style="height:200px;overflow:auto"><div style="width:3000px;height:2000px">Log</div></div><script>const box=document.getElementById("box");setInterval(()=>parent.postMessage({probe:true,top:box.scrollTop,left:box.scrollLeft},"*"),50)</script>';
  const { reports, stop } = probes();
  const wheels: number[] = [];
  try {
    active = await render(
      <Harness
        reference={freshReference()}
        wrap={(frame) => (
          <div data-testid="thread" style={{ height: "500px", overflowY: "auto" }}>
            <div style={{ height: "200px" }} />
            {frame}
            <div style={{ height: "1000px" }} />
          </div>
        )}
      />,
    );
    const thread = page.getByTestId("thread").element() as HTMLElement;
    thread.addEventListener("wheel", (event) => wheels.push(event.deltaY));
    await expect.poll(frameHeight).toBe(216);
    const widget = page.getByTitle("HTML widget", { exact: true });
    await userEvent.wheel(widget, { delta: { y: 300 } });
    await expect.poll(() => reports.at(-1)?.data.top).toBe(300);
    await userEvent.wheel(widget, { delta: { x: 400 } });
    await expect.poll(() => reports.at(-1)?.data.left).toBe(400);
    await userEvent.wheel(widget, { delta: { y: -100 } });
    await expect.poll(() => reports.at(-1)?.data.top).toBe(200);
    expect(thread.scrollTop).toBe(0);
    // Only the wheel up reached the thread, without scrolling it, so live follow stops.
    expect(wheels).toEqual([-100]);
  } finally {
    stop();
  }
});

it("restyles a mounted page over the bridge without rebuilding its document", async () => {
  source =
    '<input aria-label="Name" style="display:block;width:100%;height:150px"><script>setInterval(()=>parent.postMessage({probe:true,scheme:getComputedStyle(document.documentElement).colorScheme,value:document.querySelector("input").value},"*"),50)</script>';
  const reference = freshReference();
  const { reports, stop } = probes();
  try {
    active = await render(<Harness reference={reference} appearance="dark" />);
    await expect.poll(frameHeight).toBeGreaterThan(150);
    const element = inlineFrame();
    const srcdoc = element.srcdoc;
    await page.getByTitle("HTML widget", { exact: true }).click();
    await userEvent.keyboard("kept");
    await active.rerender(<Harness reference={reference} appearance="light" />);
    await expect.poll(() => reports.at(-1)?.data.scheme).toBe("light");
    expect(reports.at(-1)?.data.value).toBe("kept");
    expect(inlineFrame() === element).toBe(true);
    expect(inlineFrame().srcdoc).toBe(srcdoc);
  } finally {
    stop();
  }
});

it("pauses a looping page in full screen too, with Retry sizing there", async () => {
  source = "<style>body{min-height:100vh}</style><p>Grows</p>";
  active = await render(<Harness reference={freshReference(300)} />);
  await expect.element(page.getByText(/Automatic sizing paused/)).toBeVisible();
  await page.getByRole("button", { name: "Open full screen", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText(/Automatic sizing paused/)).toBeVisible();
  await expect
    .element(dialog.getByRole("button", { name: "Retry sizing", exact: true }))
    .toBeVisible();
});

it("starts a remounted page at its last measured height", async () => {
  const remembered = freshReference();
  source = '<div style="height:600px">Remembered</div>';
  active = await render(<Harness reference={remembered} />);
  await expect.poll(frameHeight).toBe(616);
  await active.unmount();
  vi.mocked(globalThis.fetch).mockImplementation(() => new Promise<Response>(() => undefined));
  active = await render(<Harness reference={remembered} />);
  await expect.poll(() => document.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(document.querySelector('[aria-busy="true"]')!.getBoundingClientRect().height).toBe(616);
});

it("reconnects a replaced document with the current theme and ignores the retired one", async () => {
  updateAppSettings({ loadRemoteImagesInChat: false });
  source =
    '<a style="display:block;height:200px" href="https://example.test/after">Link</a><script>parent.postMessage({probe:true,scheme:getComputedStyle(document.documentElement).colorScheme,background:getComputedStyle(document.documentElement).getPropertyValue("--background")},"*")</script>';
  const reference = freshReference();
  const { reports, stop } = probes();
  try {
    active = await render(<Harness reference={reference} appearance="dark" />);
    await expect.poll(frameHeight).toBe(216);
    await active.rerender(<Harness reference={reference} appearance="light" />);
    const retired = inlineFrame();
    updateAppSettings({ loadRemoteImagesInChat: true });
    await expect.poll(() => inlineFrame() !== retired).toBe(true);
    const fromFresh = () =>
      reports.filter((report) => report.source === inlineFrame().contentWindow).length;
    await expect.poll(fromFresh).toBe(1);
    const fresh = reports.find((report) => report.source === inlineFrame().contentWindow)!;
    expect(fresh.data.scheme).toBe("light");
    expect(fresh.data.background).toMatch(/^#[0-9a-f]{6}$/);
    expect(inlineFrame().srcdoc).toContain("img-src data: https:");
    await expect.poll(frameHeight).toBe(216);
    await page.getByTitle("HTML widget", { exact: true }).click();
    await expect.poll(() => api.openExternal.mock.calls).toEqual([["https://example.test/after"]]);
  } finally {
    stop();
    updateAppSettings({ loadRemoteImagesInChat: false });
  }
});

it("keeps typed input in the inline page across opening and closing full screen", async () => {
  source =
    '<input aria-label="Name" style="display:block;width:100%;height:150px"><script>setInterval(()=>parent.postMessage({probe:true,value:document.querySelector("input").value},"*"),50)</script>';
  const { reports, stop } = probes();
  try {
    active = await render(<Harness reference={freshReference()} />);
    await expect.poll(frameHeight).toBeGreaterThan(150);
    const inlineElement = inlineFrame();
    const inline = inlineElement.contentWindow;
    await page.getByTitle("HTML widget", { exact: true }).click();
    await userEvent.keyboard("kept");
    await expect
      .poll(() => reports.findLast((report) => report.source === inline)?.data.value)
      .toBe("kept");
    await page.getByRole("button", { name: "Open full screen", exact: true }).click();
    await expect.element(page.getByRole("dialog")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => page.getByRole("dialog").query()).toBeNull();
    expect(inlineFrame() === inlineElement).toBe(true);
    const after = reports.length;
    await expect.poll(() => reports.length).toBeGreaterThan(after);
    expect(reports.findLast((report) => report.source === inline)?.data.value).toBe("kept");
  } finally {
    stop();
  }
});

it("scrolls the thread sideways when the wheel turns horizontally over a page", async () => {
  source = '<p style="height:300px;margin:0">Hello</p>';
  active = await render(
    <Harness
      reference={freshReference()}
      wrap={(frame) => (
        <div data-testid="thread" style={{ height: "500px", width: "400px", overflow: "auto" }}>
          {frame}
          <div style={{ height: "1000px", width: "1200px" }} />
        </div>
      )}
    />,
  );
  const thread = page.getByTestId("thread").element();
  await expect.poll(frameHeight).toBe(316);
  await userEvent.wheel(page.getByTitle("HTML widget", { exact: true }), { delta: { x: 120 } });
  await expect.poll(() => thread.scrollLeft).toBeGreaterThan(0);
});

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function pageMessages() {
  const received: unknown[] = [];
  const listener = (event: MessageEvent) => {
    if (event.data?.test) received.push(event.data.test);
  };
  window.addEventListener("message", listener);
  return { received, [Symbol.dispose]: () => window.removeEventListener("message", listener) };
}

async function mountInThread(height = 400) {
  active = await render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <div data-testid="thread" style={{ height: `${height}px`, overflowY: "auto" }}>
          <div style={{ height: "100px" }} />
          <HtmlRenderFrame reference={reference} onImageExpand={vi.fn()} />
          <div style={{ height: "100px" }} />
        </div>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return page.getByTestId("thread").element();
}

it("opens a clicked image with the rest of the page's images, skipping linked and button images", async () => {
  const image = vi.fn();
  source = `<p style="display:none">Hello</p>
    <img alt="First" style="display:block;height:40px;width:40px" src="${PIXEL}">
    <a href="https://example.test/"><img alt="Linked" src="${PIXEL}"></a>
    <button><img alt="Button" src="${PIXEL}"></button>
    <img id="second" title="Second" style="display:block;height:40px;width:40px" src="${PIXEL}#2">`;
  await mount(image);
  const frame = page.frameLocator(page.getByTitle("HTML widget", { exact: true }));
  await frame.getByTitle("Second", { exact: true }).click();
  await expect.poll(() => image.mock.calls.length).toBe(1);
  const preview = image.mock.calls[0]![0];
  expect(preview.images.map((entry: { name: string }) => entry.name)).toEqual(["First", "Second"]);
  expect(preview.index).toBe(1);
});

it("keeps the chat in place when a label far from its hidden radio is clicked", async () => {
  source = `<p style="display:none">Hello</p><style>.r>input{position:absolute;opacity:0;pointer-events:none}</style>
    <div class="r"><input type="radio" name="o" id="a" checked><input type="radio" name="o" id="b">
    <label for="a">Top A</label><div style="height:1400px"></div><label for="b">Bottom B</label></div>
    <script>document.getElementById('b').addEventListener('change',()=>parent.postMessage({test:'changed'},'*'))</script>`;
  using messages = pageMessages();
  const thread = await mountInThread();
  const frame = page.getByTitle("HTML widget", { exact: true });
  await expect.poll(() => frame.query()?.getBoundingClientRect().height).toBeGreaterThan(1400);
  thread.scrollTop = thread.scrollHeight;
  const scrollTop = thread.scrollTop;
  await page.frameLocator(frame).getByText("Bottom B", { exact: true }).click();
  await expect.poll(() => messages.received).toContain("changed");
  expect(thread.scrollTop).toBe(scrollTop);
});

it("leaves a label's control alone when the page cancels the click", async () => {
  source = `<p>Hello</p><input id="field" aria-label="Field"><label for="field">Label</label>
    <script>addEventListener('click',e=>e.preventDefault());
    document.querySelector('label').addEventListener('click',()=>setTimeout(()=>parent.postMessage({test:'active:'+document.activeElement.id},'*'),50))</script>`;
  using messages = pageMessages();
  await mount();
  const frame = page.frameLocator(page.getByTitle("HTML widget", { exact: true }));
  await frame.getByText("Label", { exact: true }).click();
  await expect.poll(() => messages.received).toContain("active:");
});

it("scrolls a slot that holds the target when a page calls scrollIntoView", async () => {
  source = `<p>Hello</p><div id="host"><div style="height:500px"></div><p id="target">Target</p></div>
    <script>const root=document.getElementById('host').attachShadow({mode:'open'});
    root.innerHTML='<slot id="slot" style="display:block;height:100px;overflow:auto"></slot>';
    setTimeout(()=>{document.getElementById('target').scrollIntoView();parent.postMessage({test:'slot:'+root.getElementById('slot').scrollTop},'*')},300)</script>`;
  using messages = pageMessages();
  await mountInThread();
  await expect.poll(() => String(messages.received.at(-1) ?? "")).toMatch(/^slot:[1-9]/);
});

it("keeps a page's scrollIntoView inside an inline frame", async () => {
  source = `<p>Hello</p><div style="height:800px"></div><div id="box" style="height:100px;overflow:auto"><div style="height:500px"></div><p id="target">Target</p></div>
    <script>setTimeout(()=>{document.getElementById('target').scrollIntoView();parent.postMessage({test:'box:'+document.getElementById('box').scrollTop},'*')},300)</script>`;
  using messages = pageMessages();
  const thread = await mountInThread();
  await expect.poll(() => String(messages.received.at(-1) ?? "")).toMatch(/^box:[1-9]/);
  expect(thread.scrollTop).toBe(0);
});

it("reflows a full-screen page to the zoomed width instead of magnifying it", async () => {
  await mount();
  await page.getByRole("figure", { name: "HTML render: HTML widget" }).hover();
  await page.getByRole("button", { name: "Open full screen", exact: true }).click();
  const fullscreen = () =>
    page.getByRole("dialog").getByTitle("HTML widget", { exact: true }).element() as HTMLElement;
  await expect.poll(() => fullscreen().offsetWidth).toBeGreaterThan(100);
  const width = fullscreen().offsetWidth;
  const box = fullscreen().parentElement!.parentElement!;
  const contentWidth = () => {
    const style = getComputedStyle(box);
    return box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  };
  const zoom = async (button: "Zoom in" | "Zoom out", times: number) => {
    for (let index = 0; index < times; index++)
      await page.getByRole("button", { name: button, exact: true }).click();
  };
  // At 200% the page lays out at half the width and still fills the box.
  await zoom("Zoom in", 4);
  await expect.poll(() => Math.abs(fullscreen().offsetWidth - width / 2)).toBeLessThanOrEqual(2);
  expect(Math.abs(fullscreen().getBoundingClientRect().width - contentWidth())).toBeLessThanOrEqual(
    2,
  );
  // At 50% it lays out at twice the width, without overflowing the box.
  await page.getByRole("button", { name: "Reset zoom", exact: true }).click();
  await zoom("Zoom out", 2);
  await expect.poll(() => Math.abs(fullscreen().offsetWidth - width * 2)).toBeLessThanOrEqual(2);
  expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1);
  expect(Math.abs(fullscreen().getBoundingClientRect().width - contentWidth())).toBeLessThanOrEqual(
    2,
  );
});

it("lets a page's own video load and take the screen", async () => {
  source = `<p>Hello</p><video src="data:video/mp4;base64,AAAAIGZ0eXBpc29t"></video><script>
    addEventListener('securitypolicyviolation',(e)=>parent.postMessage({test:'blocked:'+e.violatedDirective},'*'));
    parent.postMessage({test:'fullscreen:'+document.fullscreenEnabled},'*');
    setTimeout(()=>parent.postMessage({test:'settled'},'*'),300);
  </script>`;
  using messages = pageMessages();
  await mount();
  const frame = document.querySelector<HTMLIFrameElement>('iframe[title="HTML widget"]')!;
  expect(frame.allow).toBe("fullscreen");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  await expect.poll(() => messages.received).toContain("settled");
  expect(messages.received).toContain("fullscreen:true");
  expect(messages.received.filter((entry) => String(entry).startsWith("blocked:"))).toEqual([]);
});

const INTERACTIVE_PAGE = `<p>Hello</p><button id="go">Book</button><script>
  const post=(test)=>parent.postMessage({test},'*');
  post('f5:'+typeof window.f5);
  if(window.f5){
    f5.sendMessage('Too early').catch((e)=>post('early:'+e.message));
    f5.setState({day:1}).catch((e)=>post('state-early:'+e.message));
    document.getElementById('go').addEventListener('click',()=>f5.setState({day:2}).then(()=>post('state'),(e)=>post('state-error:'+e.message)));
    document.getElementById('go').addEventListener('click',()=>post('click'));document.getElementById('go').addEventListener('click',()=>f5.sendMessage('Book it').then((r)=>post('sent:'+r),(e)=>post('error:'+e.message)));
  }
</script>`;

it("keeps a page display-only while interactive pages are off", async () => {
  source = INTERACTIVE_PAGE;
  using messages = pageMessages();
  await mount(vi.fn(), undefined, ThreadId.makeUnsafe("thread-1"));
  await expect.poll(() => messages.received).toContain("f5:undefined");
  expect(api.updateModelContext).not.toHaveBeenCalled();
});

it("lets an interactive page tell the agent its state and send a message the user confirms", async () => {
  api.interactive = true;
  source = INTERACTIVE_PAGE;
  using messages = pageMessages();
  const threadId = ThreadId.makeUnsafe("thread-1");
  await mount(vi.fn(), undefined, threadId);
  // Without a click in the page, nothing reaches the user or the agent.
  await expect
    .poll(() => messages.received)
    .toContain("state-early:State can only be saved from a click or key press.");
  expect(messages.received).toContain("early:Messages can only be sent from a click or key press.");
  expect(api.updateModelContext).not.toHaveBeenCalled();
  const frame = page.frameLocator(page.getByTitle("HTML widget", { exact: true }));
  // A dialog that just closed still takes clicks for a moment; retry until the page sees one.
  const clicks = () => messages.received.filter((entry) => entry === "click").length;
  const clickBook = async () => {
    const before = clicks();
    await expect
      .poll(async () => {
        if (clicks() === before) await frame.getByRole("button", { name: "Book" }).click();
        return clicks();
      })
      .toBeGreaterThan(before);
  };
  await clickBook();
  // A click lets the page tell the agent its state.
  await expect.poll(() => messages.received).toContain("state");
  expect(api.updateModelContext).toHaveBeenCalledWith({
    threadId,
    attachmentId: "html-page",
    structuredContent: { day: 2 },
  });
  const dialog = page.getByRole("dialog", { name: "Send this message from “HTML widget”?" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByText("Book it")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => messages.received).toContain("sent:false");
  await expect.element(dialog).not.toBeInTheDocument();
  expect(api.submit).not.toHaveBeenCalled();
  // Input in F5 itself also activates the page, so a click right after one does not count.
  await clickBook();
  await expect
    .poll(() => messages.received)
    .toContain("error:Messages can only be sent from a click or key press in the page.");
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + 6_000);
  await clickBook();
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Allow", exact: true }).click();
  await expect.poll(() => messages.received).toContain("sent:true");
  expect(api.submit).toHaveBeenCalledWith(threadId, "Book it");
});
