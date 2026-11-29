import { File } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";

export async function prepareReplyImage(source: "camera" | "library", maxBytes: number) {
  if (source === "camera" && !(await ImagePicker.requestCameraPermissionsAsync()).granted)
    throw new Error("Allow camera access in iOS Settings to take a photo.");

  const pick =
    source === "camera" ? ImagePicker.launchCameraAsync : ImagePicker.launchImageLibraryAsync;
  const result = await pick({ mediaTypes: ["images"] });
  if (result.canceled) return null;
  const asset = result.assets[0];
  if (!asset) return null;
  const editor = ImageManipulator.manipulate(asset.uri);
  try {
    if (Math.max(asset.width, asset.height) > 2048)
      editor.resize(asset.width >= asset.height ? { width: 2048 } : { height: 2048 });
    const image = await editor.renderAsync();
    try {
      const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: 0.8 });
      const file = new File(saved.uri);
      try {
        if (file.size < 1 || file.size > maxBytes)
          throw new Error("The photo exceeds the size limit.");
        return await file.arrayBuffer();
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
