import { describe, expect, it, vi } from "vitest";

vi.mock("../../nativeApi", () => ({ ensureNativeApi: () => ({}) }));
vi.mock("./hostApproval", () => ({ submitThreadMessage: vi.fn(), useHostApproval: vi.fn() }));

const { queueStateWrite } = await import("./htmlRenderRequests");
type StateWrites = import("./htmlRenderRequests").StateWrites;

const writes = (): StateWrites => ({ sending: false, queued: null, closed: false });

describe("queueStateWrite", () => {
  it("sends in order and replaces a write that is still waiting", async () => {
    const box = writes();
    const sent: string[] = [];
    let release: () => void = () => {};
    const first = queueStateWrite(box, async () => {
      sent.push("a");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const second = queueStateWrite(box, async () => sent.push("b"));
    const third = queueStateWrite(box, async () => sent.push("c"));
    await second;
    release();
    await Promise.all([first, third]);
    expect(sent).toEqual(["a", "c"]);
  });

  it("reports a failed write to its caller only", async () => {
    const box = writes();
    await expect(queueStateWrite(box, () => Promise.reject(new Error("offline")))).rejects.toThrow(
      "offline",
    );
    await expect(queueStateWrite(box, async () => undefined)).resolves.toBeUndefined();
  });

  it("drops writes not yet sent once the page is gone", async () => {
    const box = writes();
    const sent: string[] = [];
    let release: () => void = () => {};
    const first = queueStateWrite(box, async () => {
      sent.push("a");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const waiting = queueStateWrite(box, async () => sent.push("b"));
    box.closed = true;
    box.queued?.settle();
    box.queued = null;
    release();
    await Promise.all([first, waiting]);
    await queueStateWrite(box, async () => sent.push("c"));
    expect(sent).toEqual(["a"]);
  });
});
