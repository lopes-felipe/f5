import { describe, expect, it } from "vitest";
import {
  HTML_RENDER_GALLERY_MAX_CHARS,
  HTML_RENDER_GALLERY_MAX_IMAGES,
} from "@t3tools/shared/htmlRender";
import { readPageGallery } from "./htmlRenderGallery";

const png = (tag: string) => `data:image/png;base64,${tag}`;
const names = (preview: ReturnType<typeof readPageGallery>) =>
  preview?.images.map((image) => image.name);

describe("readPageGallery", () => {
  it("opens at the clicked image, skipping unsafe sources", () => {
    const preview = readPageGallery(
      {
        images: [
          { src: "javascript:alert(1)", name: "Bad" },
          { src: png("a"), name: "A" },
          { src: png("b"), name: "B" },
        ],
        index: 2,
      },
      "page",
    );
    expect(names(preview)).toEqual(["A", "B"]);
    expect(preview?.images[preview.index]?.name).toBe("B");
  });

  it("leaves out remote images unless the reader allows remote content", () => {
    const value = {
      images: [
        { src: png("a"), name: "Local" },
        { src: "https://example.test/x.png", name: "Remote" },
      ],
      index: 0,
    };
    expect(names(readPageGallery(value, "page"))).toEqual(["Local"]);
    expect(names(readPageGallery(value, "page", true))).toEqual(["Local", "Remote"]);
    expect(readPageGallery({ ...value, index: 1 }, "page")).toBeNull();
  });

  it("keeps the clicked image when the budget runs out, spending it outward", () => {
    const big = "x".repeat(HTML_RENDER_GALLERY_MAX_CHARS / 2);
    const preview = readPageGallery(
      {
        images: [
          { src: png(big), name: "Far" },
          { src: png(big), name: "Near" },
          { src: png("c"), name: "Clicked" },
        ],
        index: 2,
      },
      "page",
    );
    expect(names(preview)).toEqual(["Near", "Clicked"]);
    expect(preview?.images[preview.index]?.name).toBe("Clicked");
  });

  it("refuses lists longer than a page sends, and bad indexes", () => {
    const images = Array.from({ length: HTML_RENDER_GALLERY_MAX_IMAGES }, (_, index) => ({
      src: png(String(index)),
      name: String(index),
    }));
    expect(
      readPageGallery({ images, index: HTML_RENDER_GALLERY_MAX_IMAGES - 1 }, "p"),
    ).not.toBeNull();
    expect(readPageGallery({ images: [...images, images[0]], index: 0 }, "p")).toBeNull();
    for (const index of [1.5, -1, images.length, Number.NaN])
      expect(readPageGallery({ images, index }, "p")).toBeNull();
  });
});
