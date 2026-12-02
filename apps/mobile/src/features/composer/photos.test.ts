import { expect, it } from "vitest";
import {
  draftAttachments,
  keepsPhotosAfterRejection,
  photoBudget,
  photosFit,
  waitUntil,
} from "./photos";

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
  expect(keepsPhotosAfterRejection("desktop-composer")).toBe(true);
  expect(keepsPhotosAfterRejection("image-unavailable")).toBe(false);
  expect(keepsPhotosAfterRejection("id-conflict")).toBe(false);
});

it("checks kept photos against new limits", () => {
  expect(photosFit([image("a", 90), image("b", 60)], limits)).toBe(true);
  expect(photosFit([image("a", 90), image("b", 61)], limits)).toBe(false);
  expect(photosFit([image("a", 101)], limits)).toBe(false);
  expect(photosFit([image("a", 1), image("b", 1), image("c", 1)], limits)).toBe(false);
});

it("waits for the connection while the caller is still there", async () => {
  let ready = false;
  setTimeout(() => (ready = true), 250);
  await expect(
    waitUntil(
      () => ready,
      () => true,
      2_000,
    ),
  ).resolves.toBe(true);
  await expect(
    waitUntil(
      () => false,
      () => true,
      300,
    ),
  ).resolves.toBe(false);
  await expect(
    waitUntil(
      () => false,
      () => false,
    ),
  ).resolves.toBe(false);
});
