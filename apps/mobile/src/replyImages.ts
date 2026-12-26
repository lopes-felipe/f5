import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { keepPhotoFile } from "./core/photoFiles";

/** A photo to attach: taken, chosen, or already on disk (shared from another app). */
export type ReplyImageSource = "camera" | "library" | { readonly uri: string };

async function pickedAsset(source: ReplyImageSource) {
  if (typeof source !== "string") {
    const probe = await ImageManipulator.manipulate(source.uri).renderAsync();
    try {
      return { uri: source.uri, width: probe.width, height: probe.height };
    } finally {
      probe.release();
    }
  }
  if (source === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted)
    throw new Error("Allow camera access in iOS Settings to take a photo.");
  const pick =
    source === "camera" ? ImagePicker.launchCameraAsync : ImagePicker.launchImageLibraryAsync;
  const result = await pick({ mediaTypes: ["images"] });
  if (result.canceled) return null;
  return result.assets[0] ?? null;
}

/**
 * Prepares a photo for upload: at most 2048px, JPEG. Also keeps a small thumbnail in protected
 * storage for the composer; it is deleted with the photo, or after a week.
 */
export async function prepareReplyImage(source: ReplyImageSource, maxBytes: number) {
  const asset = await pickedAsset(source);
  if (!asset) return null;
  const editor = ImageManipulator.manipulate(asset.uri);
  try {
    if (Math.max(asset.width, asset.height) > 2048)
      editor.resize(asset.width >= asset.height ? { width: 2048 } : { height: 2048 });
    const image = await editor.renderAsync();
    try {
      const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.8 });
      const file = new File(saved.uri);
      let thumbnailUri: string | undefined;
      try {
        const thumbnail = ImageManipulator.manipulate(saved.uri);
        try {
          thumbnail.resize(asset.width >= asset.height ? { height: 160 } : { width: 160 });
          const rendered = await thumbnail.renderAsync();
          try {
            thumbnailUri = await keepPhotoFile(
              (await rendered.saveAsync({ format: SaveFormat.JPEG, compress: 0.6 })).uri,
            );
          } finally {
            rendered.release();
          }
        } finally {
          thumbnail.release();
        }
      } catch {
        // A missing thumbnail only changes how the composer shows the photo.
      }
      try {
        if (file.size < 1 || file.size > maxBytes)
          throw new Error("The photo exceeds the size limit.");
        return { bytes: await file.arrayBuffer(), thumbnailUri };
      } finally {
        if (file.exists) file.delete();
      }
    } finally {
      image.release();
    }
  } finally {
    editor.release();
  }
}
