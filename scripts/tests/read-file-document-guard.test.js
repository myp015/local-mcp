import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { formatAttachedFilesPromptBlock, isRichBinaryDocumentAttachment } from "../../src/core/attachment-prompt.js";
import { extractStructuredDocumentText } from "../../src/tools/document-extract.js";
import { createFilesystemTools } from "../../src/tools/filesystem.js";
import { extractAttachmentsFromTextMetadata, foldTimelineItems } from "../../src/ui/sessions/io-cache.js";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const raw = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data), "utf8");
    const method = item.method === 0 ? 0 : 8;
    const comp = method === 0 ? raw : zlib.deflateRawSync(raw);
    const flags = item.encrypted ? 0x0801 : 0x0800;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeTestHarness(dir) {
  const config = {
    state: { maxReadBytes: 1048576 },
    async resolveAllowedPath(input, options) {
      assert.equal(options.accessMode, "read");
      return realpath(path.resolve(dir, input));
    },
  };
  const auth = {
    requireReadAuth(context) {
      if (!context?.allowed) throw new Error("denied");
    },
  };
  const tool = createFilesystemTools({ config, auth }).find((entry) => entry.name === "read_file");
  const call = (args) => tool.handler(args, { authContext: { allowed: true } });
  return { tool, call };
}

test("read_file metadata stays concise, ends with a period, and has no internal periods", () => {
  const config = { state: { maxReadBytes: 1048576 }, async resolveAllowedPath(p) { return p; } };
  const auth = { requireReadAuth() {} };
  const tool = createFilesystemTools({ config, auth }).find((entry) => entry.name === "read_file");
  assert.ok(tool.description.length <= 140, `description too long: ${tool.description.length}`);
  assert.ok(tool.description.endsWith("."));
  assert.equal(tool.description.slice(0, -1).includes("."), false, `internal period in: ${tool.description}`);
});

test("read_file auto-extracts .docx paragraphs, headings, entities, tables, and paginates", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-doc-guard-docx-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call } = makeTestHarness(dir);

  const docxBuf = buildZip([
    {
      name: "word/document.xml",
      data: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Contract &amp; Scope</w:t></w:r></w:p>
    <w:p><w:r><w:t>Amount: &lt;300k&gt; &#x4e2d;&#x6587;</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Phase</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Step 1</w:t></w:r></w:p><w:p><w:r><w:t>SOP</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Client | Lead</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:r><w:t>Final note</w:t></w:r></w:p>
  </w:body>
</w:document>`,
    },
  ]);
  const docxPath = path.join(dir, "contract.docx");
  await writeFile(docxPath, docxBuf);

  const full = await call({ path: "contract.docx" });
  const text = full.structuredContent.content;
  assert.equal(full.structuredContent.extractedText, true);
  assert.equal(full.structuredContent.extractedFormat, "DOCX");
  assert.equal(full.structuredContent.extractedKind, "office_text");
  assert.equal(full.structuredContent.rawSize, docxBuf.length);
  assert.ok(text.includes("# Contract & Scope"));
  assert.ok(text.includes("Amount: <300k> 中文"));
  assert.ok(text.includes("| Phase | Owner |"));
  assert.ok(text.includes("| Step 1 / SOP | Client \\| Lead |"));
  assert.equal(text.split("Step 1").length - 1, 1, "table cell text must not be duplicated outside the table");
  assert.ok(text.includes("Final note"));

  const paged = await call({ path: "contract.docx", startLine: 1, endLine: 2, withLineNumbers: true });
  assert.equal(paged.structuredContent.extractedText, true);
  assert.equal(paged.structuredContent.linesRead, 2);
  assert.equal(paged.structuredContent.content, "1: # Contract & Scope\n2: Amount: <300k> 中文");

  const dshSlice = await call({ path: "contract.docx", offset: 2, limit: 1 });
  assert.equal(dshSlice.structuredContent.content, "2: Amount: <300k> 中文");

  const rawBase64 = await call({ path: "contract.docx", encoding: "base64" });
  assert.equal(rawBase64.structuredContent.extractedText, undefined);
  assert.equal(rawBase64.structuredContent.content, docxBuf.toString("base64"));

  const docxWithImg = buildZip([
    {
      name: "word/_rels/document.xml.rels",
      data: `<Relationships><Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/flow.png"/></Relationships>`,
    },
    {
      name: "word/media/flow.png",
      data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
    },
    {
      name: "word/media/header-logo.jpg",
      data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]),
    },
    {
      name: "word/document.xml",
      data: `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>Diagram:</w:t></w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:p></w:body></w:document>`,
    },
  ]);
  await writeFile(path.join(dir, "with-img.docx"), docxWithImg);
  const imgDocRes = await call({ path: "with-img.docx" });
  assert.equal(imgDocRes.structuredContent.embeddedMediaCount, 2);
  assert.ok(imgDocRes.structuredContent.content.includes("[Embedded Image: word/media/flow.png, 12 bytes]"));
  assert.ok(imgDocRes.structuredContent.content.includes("## Embedded Media (2)"));
  assert.ok(imgDocRes.structuredContent.content.includes("word/media/header-logo.jpg (6 bytes, unreferenced/header/footer)"));
});

test("read_file auto-extracts .xlsx sheets, sharedStrings, inlineStr, sparse columns, and skips empty rows", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-doc-guard-xlsx-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call } = makeTestHarness(dir);

  const xlsxBuf = buildZip([
    {
      name: "xl/workbook.xml",
      data: `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Overview" sheetId="1" r:id="rId1"/>
    <sheet name="Metrics" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships>
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet2.xml"/>
</Relationships>`,
    },
    {
      name: "xl/sharedStrings.xml",
      data: `<sst>
  <si><t>Module</t></si>
  <si><r><t>AI </t></r><r><t>Ops</t></r><rPh><t>ruby</t></rPh></si>
  <si><t>Done</t></si>
</sst>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: `<worksheet><sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>Status</t></is></c></row>
  <row r="2"></row>
  <row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" t="b"><v>1</v></c><c r="C3" t="s"><v>2</v></c></row>
</sheetData></worksheet>`,
    },
    {
      name: "xl/worksheets/sheet2.xml",
      data: `<worksheet><sheetData>
  <row r="1"><c r="A1" t="inlineStr"><is><t>Budget</t></is></c><c r="B1"><v>300000</v></c></row>
</sheetData></worksheet>`,
    },
  ]);
  await writeFile(path.join(dir, "plan.xlsx"), xlsxBuf);

  const res = await call({ path: "plan.xlsx" });
  const text = res.structuredContent.content;
  assert.equal(res.structuredContent.extractedFormat, "XLSX");
  assert.ok(text.includes("## Sheet: Overview"));
  assert.ok(text.includes("| Module |  | Status |"));
  assert.ok(text.includes("| AI Ops | TRUE | Done |"));
  assert.equal(text.includes("ruby"), false, "phonetic rPh ruby text must be stripped");
  assert.ok(text.includes("## Sheet: Metrics"));
  assert.ok(text.includes("| Budget | 300000 |"));
});

test("read_file auto-extracts .pptx slides in numeric order and lists .zip archives cleanly", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-doc-guard-pptx-zip-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call } = makeTestHarness(dir);

  const pptxBuf = buildZip([
    { name: "ppt/slides/slide10.xml", data: `<p:sld><a:p><a:r><a:t>Slide Ten</a:t></a:r></a:p></p:sld>` },
    { name: "ppt/slides/slide2.xml", data: `<p:sld><a:p><a:r><a:t>Slide Two</a:t></a:r></a:p></p:sld>` },
    { name: "ppt/slides/slide1.xml", data: `<p:sld><a:p><a:r><a:t>Slide One</a:t></a:r></a:p></p:sld>` },
    {
      name: "ppt/slides/_rels/slide1.xml.rels",
      data: `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/chart.png"/></Relationships>`,
    },
    { name: "ppt/media/chart.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]) },
  ]);
  await writeFile(path.join(dir, "deck.pptx"), pptxBuf);

  const pptRes = await call({ path: "deck.pptx" });
  const pptText = pptRes.structuredContent.content;
  assert.equal(pptRes.structuredContent.extractedFormat, "PPTX");
  assert.equal(pptRes.structuredContent.embeddedMediaCount, 1);
  assert.ok(pptText.indexOf("## Slide 1") < pptText.indexOf("[Embedded Image: ppt/media/chart.png, 8 bytes]"));
  assert.ok(pptText.indexOf("[Embedded Image: ppt/media/chart.png, 8 bytes]") < pptText.indexOf("## Slide 2"));
  assert.ok(pptText.indexOf("## Slide 2") < pptText.indexOf("## Slide 10"));
  assert.ok(pptText.includes("## Embedded Media (1)"));

  const zipBuf = buildZip([
    { name: "notes/readme.txt", data: "hello" },
    { name: "docs/spec.docx", data: Buffer.alloc(64, 1) },
  ]);
  await writeFile(path.join(dir, "bundle.zip"), zipBuf);
  const zipRes = await call({ path: "bundle.zip" });
  assert.equal(zipRes.structuredContent.extractedFormat, "ZIP");
  assert.equal(zipRes.structuredContent.extractedKind, "zip_index");
  assert.ok(zipRes.structuredContent.content.includes("notes/readme.txt"));
  assert.ok(zipRes.structuredContent.content.includes("docs/spec.docx"));
  assert.equal(zipRes.structuredContent.content.includes("PK\u0003\u0004"), false);
});

test("read_file guards encrypted/corrupt/zip-bomb Office files and non-text binaries", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-doc-guard-bin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { call } = makeTestHarness(dir);

  const encryptedDocx = buildZip([
    { name: "word/document.xml", data: "<w:body/>", encrypted: true },
  ]);
  await writeFile(path.join(dir, "enc.docx"), encryptedDocx);
  const encRes = await call({ path: "enc.docx" });
  assert.equal(encRes.structuredContent.binary, true);
  assert.equal(encRes.structuredContent.extractError, "encrypted");

  // Corrupt docx with PK header but truncated body
  await writeFile(path.join(dir, "bad.docx"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02]));
  const badRes = await call({ path: "bad.docx" });
  assert.equal(badRes.structuredContent.binary, true);
  assert.ok(badRes.structuredContent.extractError);

  // Zip bomb simulation: entry inflates to 5 MiB (> 4 MiB entry cap)
  const bombData = Buffer.alloc(5 * 1024 * 1024, 0x41);
  const bombZip = buildZip([{ name: "word/document.xml", data: bombData }]);
  // Spoof small uncompSize in central directory so inflateRawSync maxOutputLength catches it
  const bombPatched = Buffer.from(bombZip);
  const cdPos = bombPatched.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(cdPos >= 0);
  bombPatched.writeUInt32LE(100, cdPos + 24);
  const bombCheck = extractStructuredDocumentText("bomb.docx", bombPatched, { ext: ".docx", size: bombPatched.length });
  assert.equal(bombCheck.ok, false);
  assert.equal(bombCheck.reason, "zip_bomb_or_too_large");

  // PDF, PNG, legacy OLE2 .doc, SQLite, and NUL .bin
  const pdfBuf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");
  const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const oleBuf = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
  const sqliteBuf = Buffer.concat([Buffer.from("SQLite format 3\0", "ascii"), Buffer.alloc(32)]);
  const nulBin = Buffer.from([0x61, 0x00, 0xff, 0xfe]);

  await writeFile(path.join(dir, "doc.pdf"), pdfBuf);
  await writeFile(path.join(dir, "img.png"), pngBuf);
  await writeFile(path.join(dir, "legacy.doc"), oleBuf);
  await writeFile(path.join(dir, "data.sqlite"), sqliteBuf);
  await writeFile(path.join(dir, "raw.bin"), nulBin);

  const pdfRes = await call({ path: "doc.pdf" });
  assert.equal(pdfRes.structuredContent.binary, true);
  assert.equal(pdfRes.structuredContent.format, "PDF");
  assert.ok(pdfRes.structuredContent.hint.includes("pypdf"));

  const pngRes = await call({ path: "img.png" });
  assert.equal(pngRes.structuredContent.binary, true);
  assert.equal(pngRes.structuredContent.category, "image");

  const oleRes = await call({ path: "legacy.doc" });
  assert.equal(oleRes.structuredContent.binary, true);
  assert.ok(oleRes.structuredContent.hint.includes("OLE2"));

  const sqliteRes = await call({ path: "data.sqlite" });
  assert.equal(sqliteRes.structuredContent.binary, true);
  assert.equal(sqliteRes.structuredContent.format, "SQLITE");

  const binRes = await call({ path: "raw.bin" });
  assert.equal(binRes.structuredContent.binary, true);

  // Explicit base64 and explicit byteOffset remain raw
  const binB64 = await call({ path: "raw.bin", encoding: "base64" });
  assert.equal(binB64.structuredContent.binary, undefined);
  assert.equal(binB64.structuredContent.content, nulBin.toString("base64"));

  const binSlice = await call({ path: "raw.bin", byteOffset: 0, maxBytes: 2, encoding: "base64" });
  assert.equal(binSlice.structuredContent.content, nulBin.subarray(0, 2).toString("base64"));
});

test("attachment prompt warns host agents for Office/PDF/ZIP and parses cleanly in io-cache", () => {
  assert.equal(isRichBinaryDocumentAttachment({ name: "notes.txt", mimeType: "text/plain" }), false);
  assert.equal(isRichBinaryDocumentAttachment({ name: "shot.png", mimeType: "image/png" }), false);
  assert.equal(isRichBinaryDocumentAttachment({ name: "contract.docx" }), true);
  assert.equal(isRichBinaryDocumentAttachment({ name: "sheet.xlsx" }), true);
  assert.equal(isRichBinaryDocumentAttachment({ name: "archive", mimeType: "application/x-zip-compressed" }), true);

  const plainBlock = formatAttachedFilesPromptBlock([
    {
      name: "shot.webp",
      mimeType: "image/webp",
      size: 2048,
      relativePath: ".local-mcp-uploads/att_1111222233334444-shot.webp",
      path: "C:\\demo\\.local-mcp-uploads\\att_1111222233334444-shot.webp",
    },
  ]);
  assert.ok(plainBlock.includes("Inspect or read the following attached files/images using read_file at their exact paths:"));

  const officeBlock = formatAttachedFilesPromptBlock([
    {
      name: "records.zip",
      mimeType: "application/x-zip-compressed",
      size: 137000,
      relativePath: ".local-mcp-uploads/att_aaaabbbbccccdddd-records.zip",
      path: "C:\\demo\\.local-mcp-uploads\\att_aaaabbbbccccdddd-records.zip",
    },
  ]);
  assert.ok(officeBlock.includes("avoid host binary/page-image read_file"));
  assert.ok(officeBlock.includes("prefer LocalMCP read_file or plain-text script extraction"));

  const combined = `${officeBlock}\n\n请整理这份压缩包里的合同边界。`;
  const parsed = extractAttachmentsFromTextMetadata(combined);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "records.zip");
  assert.equal(parsed[0].url, "/api/ui/attachments/file?id=att_aaaabbbbccccdddd");

  const folded = foldTimelineItems([{ kind: "user", text: combined, time: "2026-12-29T02:00:00.000Z" }]);
  assert.equal(folded.length, 1);
  assert.equal(folded[0].text, "请整理这份压缩包里的合同边界。");
  assert.equal(folded[0].attachments?.length, 1);
});
