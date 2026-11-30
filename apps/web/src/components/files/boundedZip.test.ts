import JSZip from "jszip";
import { expect, it } from "vitest";

import { boundedZip } from "./boundedZip";

it.each(["xml", "XML", "XmL"])("enforces the XML size limit for .%s ZIP entries", async (ext) => {
  const path = "document." + ext;
  const zip = new JSZip().file(path, "<document/>");
  const bytes = await zip.generateAsync({ type: "arraybuffer" });

  await expect(boundedZip(bytes, 100, { xmlLimit: 11 })).resolves.toHaveProperty("size", 1);
  await expect(boundedZip(bytes, 100, { xmlLimit: 10 })).rejects.toThrow(
    "The expanded archive exceeds the preview size or compression ratio limit.",
  );
});
