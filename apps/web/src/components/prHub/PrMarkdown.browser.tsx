import { expect, it } from "vitest";
import { render } from "vitest-browser-react";
import { PrMarkdown } from "./PrMarkdown";

it("creates no third-party media elements before consent", async () => {
  const view = await render(
    <PrMarkdown
      host="github.com"
      body={
        "![Image](https://media.example.invalid/image.png)\n\n[Video](https://media.example.invalid/video.mp4)"
      }
    />,
  );
  try {
    expect(view.container.querySelector("img, video")).toBeNull();
    await view.getByRole("button", { name: "Load image from media.example.invalid" }).click();
    await expect
      .element(view.getByRole("img", { name: "Image" }))
      .toHaveAttribute("src", "https://media.example.invalid/image.png");
    expect(view.container.querySelector("video")).toBeNull();
    await expect
      .element(view.getByRole("button", { name: "Load video from media.example.invalid" }))
      .toBeVisible();
  } finally {
    await view.unmount();
  }
});
