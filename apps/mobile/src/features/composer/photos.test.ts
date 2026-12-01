import { expect, it } from "vitest";
import { draftAttachments, keepsPhotosAfterRejection, photoBudget } from "./photos";

const limits = { maxCount: 2, maxImageBytes: 100, maxImagesBytes: 150 };
const image = (uploadId: string, sizeBytes: number) => ({ uploadId, sizeBytes }) as never;

it("limits the next photo by count, single size and remaining total", () => {
  expect(photoBudget([], limits)).toBe(100);
  expect(photoBudget([image("a", 90)], limits)).toBe(60);
  expect(photoBudget([image("a", 150)], limits)).toBe("no-space");
  expect(photoBudget([image("a", 10), image("b", 10)], limits)).toBe("full");
});

it("turns photos into upload attachments and keeps them only for retryable rejections", () => {
  expect(draftAttachments([image("a", 1)])).toEqual([{ type: "upload", uploadId: "a" }]);
  expect(draftAttachments(undefined)).toEqual([]);
  expect(keepsPhotosAfterRejection("stale-defaults")).toBe(true);
  expect(keepsPhotosAfterRejection("image-unavailable")).toBe(false);
  expect(keepsPhotosAfterRejection("id-conflict")).toBe(false);
});
