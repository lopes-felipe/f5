import JSZip from "jszip";
import { expect, it } from "vitest";

import { prepareOffice } from "./officeArchive";

it("applies the Office XML size limit to uppercase extensions", async () => {
  const archive = new JSZip()
    .file("ppt/presentation.xml", "<presentation/>")
    .file("ppt/slides/slide1.XML", "<slide>" + " ".repeat(8 * 1024 * 1024) + "</slide>");

  await expect(
    prepareOffice(await archive.generateAsync({ type: "arraybuffer" }), "pptx"),
  ).rejects.toThrow("The expanded document is too large to preview safely.");
});

it.each(["default", "override"])(
  "keeps referenced Word SVG pictures declared by a content type %s",
  async (declaration) => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    const imagePath = "word/media/picture.svg";
    const unusedPath = "word/media/unused.svg";
    const wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    const relationshipNamespace =
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const drawingNamespace = "http://schemas.openxmlformats.org/drawingml/2006/main";
    const imageContentTypes =
      declaration === "default"
        ? '<Default Extension="svg" ContentType="image/svg+xml"/>'
        : '<Override PartName="/word/media/picture.svg" ContentType="image/svg+xml"/><Override PartName="/word/media/unused.svg" ContentType="image/svg+xml"/>';
    const archive = new JSZip();
    archive.file(
      "[Content_Types].xml",
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${imageContentTypes}</Types>`,
    );
    archive.file(
      "word/document.xml",
      `<w:document xmlns:w="${wordNamespace}" xmlns:r="${relationshipNamespace}" xmlns:a="${drawingNamespace}"><w:body><w:p><w:r><w:t>Before</w:t><w:drawing><a:blip r:embed="picture"/></w:drawing></w:r></w:p></w:body></w:document>`,
    );
    archive.file(
      "word/_rels/document.xml.rels",
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="picture" Type="${relationshipNamespace}/image" Target="media/picture.svg"/><Relationship Id="unused" Type="${relationshipNamespace}/image" Target="media/unused.svg"/></Relationships>`,
    );
    archive.file(imagePath, svg);
    archive.file(unusedPath, svg);

    const result = await prepareOffice(
      await archive.generateAsync({ type: "arraybuffer" }),
      "docx",
    );
    const preview = await JSZip.loadAsync(result.bytes);

    expect(result.truncated).toBe(false);
    expect(await preview.file("word/document.xml")?.async("string")).toContain("Before");
    expect(await preview.file(imagePath)?.async("string")).toBe(svg);
    expect(preview.file(unusedPath)).toBeNull();
  },
);

it.each([
  { behavior: "drops an emoji that would be split", prefixLength: 4095, keptEmoji: "" },
  { behavior: "keeps an emoji that fits exactly", prefixLength: 4094, keptEmoji: "🚀" },
])("$behavior when truncating worksheet text", async ({ prefixLength, keptEmoji }) => {
  const prefix = "a".repeat(prefixLength);
  const archive = new JSZip();
  const ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const relationship = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const sheetPath = "xl/worksheets/sheet1.xml";
  archive.file(
    "xl/workbook.xml",
    `<workbook xmlns="${ns}" xmlns:r="${relationship}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  archive.file(
    "xl/_rels/workbook.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationship}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
  );
  archive.file(
    sheetPath,
    `<worksheet xmlns="${ns}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${prefix}🚀tail</t></is></c></row></sheetData></worksheet>`,
  );

  const result = await prepareOffice(await archive.generateAsync({ type: "arraybuffer" }), "xlsx");
  const preview = await JSZip.loadAsync(result.bytes);
  const sheetBytes = await preview.file(sheetPath)?.async("uint8array");
  const sheet = new TextDecoder("utf-8", { fatal: true }).decode(sheetBytes);

  expect(result.truncated).toBe(true);
  expect(sheet).toContain(`<t>${prefix}${keptEmoji}</t>`);
});
