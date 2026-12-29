import path from "node:path";
import zlib from "node:zlib";

export const MAX_OFFICE_EXTRACT_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_XML_ENTRY_INFLATED_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_INFLATED_BYTES = 8 * 1024 * 1024;
export const MAX_ZIP_ENTRIES_SCAN = 300;
export const MAX_ZIP_LIST_ENTRIES = 200;

export const OOXML_EXTS = new Set([".docx", ".xlsx", ".xlsm", ".pptx"]);
const LEGACY_OLE2_OFFICE_EXTS = new Set([".doc", ".xls", ".ppt", ".wps", ".et", ".dps"]);
const ARCHIVE_EXTS = new Set([".zip", ".7z", ".rar", ".gz", ".tar", ".bz2", ".xz", ".zst"]);

const EOCD_SIG = 0x06054b50;
const CD_ENTRY_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;
const MAX_EOCD_COMMENT = 65535;

export function isZipMagic(buf) {
  return Boolean(
    Buffer.isBuffer(buf) &&
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      ((buf[2] === 0x03 && buf[3] === 0x04) ||
        (buf[2] === 0x05 && buf[3] === 0x06) ||
        (buf[2] === 0x07 && buf[3] === 0x08))
  );
}

export function parseZipCentralDirectory(buf, { maxEntries = MAX_ZIP_ENTRIES_SCAN } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    return { ok: false, reason: "corrupt_zip_too_short" };
  }
  const minOffset = Math.max(0, buf.length - 22 - MAX_EOCD_COMMENT);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    return { ok: false, reason: "missing_zip_eocd" };
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return { ok: false, reason: "unsupported_zip64_or_corrupt" };
  }
  if (cdOffset + cdSize > eocdOffset) {
    return { ok: false, reason: "corrupt_central_directory_bounds" };
  }

  const entries = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  const limit = Math.max(1, Number(maxEntries) || MAX_ZIP_ENTRIES_SCAN);

  for (let idx = 0; idx < totalEntries && cursor + 46 <= cdEnd; idx += 1) {
    if (buf.readUInt32LE(cursor) !== CD_ENTRY_SIG) {
      return { ok: false, reason: "invalid_central_directory_entry" };
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      return { ok: false, reason: "truncated_central_directory_entry" };
    }
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    if (entries.length < limit) {
      entries.push({
        name,
        method,
        compSize,
        uncompSize,
        localOffset,
        encrypted: (flags & 0x01) !== 0,
      });
    }
    cursor = nextCursor;
  }

  return {
    ok: true,
    entries,
    totalEntries,
    truncated: totalEntries > entries.length,
  };
}

export function extractZipEntry(buf, entry, maxInflatedBytes = MAX_XML_ENTRY_INFLATED_BYTES) {
  if (!entry) return { ok: false, reason: "entry_missing" };
  if (entry.encrypted) return { ok: false, reason: "encrypted" };
  if (entry.uncompSize === 0xffffffff || entry.compSize === 0xffffffff || entry.localOffset === 0xffffffff) {
    return { ok: false, reason: "unsupported_zip64_or_corrupt" };
  }
  if (entry.uncompSize > maxInflatedBytes) {
    return { ok: false, reason: "entry_too_large" };
  }
  if (entry.localOffset + 30 > buf.length || buf.readUInt32LE(entry.localOffset) !== LOCAL_HEADER_SIG) {
    return { ok: false, reason: "invalid_local_header" };
  }
  const localNameLen = buf.readUInt16LE(entry.localOffset + 26);
  const localExtraLen = buf.readUInt16LE(entry.localOffset + 28);
  const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataStart < 0 || dataEnd > buf.length) {
    return { ok: false, reason: "corrupt_entry_bounds" };
  }

  const rawSlice = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    if (rawSlice.length > maxInflatedBytes) return { ok: false, reason: "entry_too_large" };
    return { ok: true, data: Buffer.from(rawSlice) };
  }
  if (entry.method === 8) {
    try {
      const inflated = zlib.inflateRawSync(rawSlice, { maxOutputLength: maxInflatedBytes });
      return { ok: true, data: inflated };
    } catch (err) {
      if (err?.code === "ERR_BUFFER_TOO_LARGE") {
        return { ok: false, reason: "zip_bomb_or_too_large" };
      }
      return { ok: false, reason: "inflate_failed" };
    }
  }
  return { ok: false, reason: "unsupported_compression" };
}

export function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_m, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function escapeMdCell(text) {
  return String(text || "")
    .replace(/\r\n|\r|\n/g, " / ")
    .replace(/\|/g, "\\|")
    .trim();
}

function formatMdTable(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return "";
  const maxCols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (maxCols === 0) return "";
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    const padded = rows[i].slice(0, maxCols);
    while (padded.length < maxCols) padded.push("");
    out.push(`| ${padded.map(escapeMdCell).join(" | ")} |`);
    if (i === 0) {
      out.push(`| ${Array(maxCols).fill("---").join(" | ")} |`);
    }
  }
  return out.join("\n");
}

function extractWordParagraphText(pXml, relMap = null, mediaByName = null, referencedMedia = null) {
  const parts = [];
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)(?:\s[^>]*)?\/>|<a:blip\b([^>]*?)\/?>|<v:imagedata\b([^>]*?)\/?>/gi;
  let m;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      parts.push(decodeXmlEntities(m[1]));
    } else if (m[2] === "tab") {
      parts.push("\t");
    } else if (m[2] !== undefined) {
      parts.push("\n");
    } else {
      const attrs = m[3] || m[4] || "";
      const rId = parseXmlAttr(attrs, "r:embed") || parseXmlAttr(attrs, "r:id");
      const target = (rId && relMap?.get(rId)) || "";
      if (target) {
        const lower = target.toLowerCase();
        const entry = mediaByName?.get(lower);
        const label = entry ? entry.name : target;
        if (referencedMedia) referencedMedia.add(lower);
        parts.push(entry ? `[Embedded Image: ${label}, ${entry.uncompSize} bytes]` : `[Embedded Image: ${label}]`);
      } else {
        parts.push("[Embedded Image]");
      }
    }
  }
  return parts.join("").replace(/[ \t]+\n/g, "\n").trim();
}

function detectWordHeadingPrefix(pXml) {
  const styleMatch = pXml.match(/<w:pStyle\b[^>]*\bw:val="([^"]+)"/i);
  if (!styleMatch) return "";
  const raw = decodeXmlEntities(styleMatch[1]).trim().toLowerCase().replace(/\s+/g, "");
  if (raw === "title") return "# ";
  if (raw === "heading1" || raw === "1") return "# ";
  if (raw === "heading2" || raw === "2") return "## ";
  if (raw === "heading3" || raw === "3") return "### ";
  return "";
}

function extractWordTableRows(tblXml, relMap = null, mediaByName = null, referencedMedia = null) {
  const rows = [];
  const rowRe = /<w:tr\b[^>]*>|<\/w:tr>/g;
  let depth = 0;
  let rowStart = -1;
  let m;
  while ((m = rowRe.exec(tblXml)) !== null) {
    if (m[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0 && rowStart >= 0) {
        const rowXml = tblXml.slice(rowStart, m.index);
        rows.push(extractWordRowCells(rowXml, relMap, mediaByName, referencedMedia));
        rowStart = -1;
      }
    } else {
      if (depth === 0) rowStart = m.index + m[0].length;
      depth += 1;
    }
  }
  return rows.filter((r) => r.length > 0 && r.some((cell) => cell.length > 0));
}

function extractWordRowCells(rowXml, relMap = null, mediaByName = null, referencedMedia = null) {
  const cells = [];
  const cellRe = /<w:tc\b[^>]*>|<\/w:tc>/g;
  let depth = 0;
  let cellStart = -1;
  let m;
  while ((m = cellRe.exec(rowXml)) !== null) {
    if (m[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0 && cellStart >= 0) {
        const cellXml = rowXml.slice(cellStart, m.index);
        const paras = [];
        const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
        let pm;
        while ((pm = pRe.exec(cellXml)) !== null) {
          const text = extractWordParagraphText(pm[1], relMap, mediaByName, referencedMedia);
          if (text) paras.push(text.replace(/\n+/g, " / "));
        }
        cells.push(paras.join(" / ").trim());
        cellStart = -1;
      }
    } else {
      if (depth === 0) cellStart = m.index + m[0].length;
      depth += 1;
    }
  }
  return cells;
}

function findEntryCaseInsensitive(entries, targetName) {
  const wanted = String(targetName || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  return entries.find((entry) => entry.name.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase() === wanted) || null;
}

function collectMediaEntries(entries, prefix) {
  const normPrefix = String(prefix || "").toLowerCase();
  return entries
    .filter((entry) => {
      const name = entry.name.replace(/\\/g, "/").toLowerCase();
      return name.startsWith(normPrefix) && !name.endsWith("/");
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function parseRelationshipMap(buf, entries, relsPath, baseDir, typeFilter = "") {
  const relsEntry = findEntryCaseInsensitive(entries, relsPath);
  const relMap = new Map();
  if (!relsEntry) return relMap;
  const relRes = extractZipEntry(buf, relsEntry, MAX_XML_ENTRY_INFLATED_BYTES);
  if (!relRes.ok) return relMap;
  const relXml = relRes.data.toString("utf8");
  const relTagRe = /<Relationship\b([^>]*?)\/?>/gi;
  let rm;
  while ((rm = relTagRe.exec(relXml)) !== null) {
    const id = parseXmlAttr(rm[1], "Id");
    const target = parseXmlAttr(rm[1], "Target");
    const type = parseXmlAttr(rm[1], "Type").toLowerCase();
    const targetMode = parseXmlAttr(rm[1], "TargetMode").toLowerCase();
    if (!id || !target || targetMode === "external") continue;
    if (typeFilter && type && !type.includes(typeFilter)) continue;
    relMap.set(id, normalizeZipTargetPath(baseDir, target));
  }
  return relMap;
}

function formatEmbeddedMediaSummary(mediaEntries, referencedLowerSet = null) {
  if (!Array.isArray(mediaEntries) || mediaEntries.length === 0) return "";
  const shown = mediaEntries.slice(0, 50);
  const lines = [
    `## Embedded Media (${mediaEntries.length})`,
    "Note: Embedded images/media are binary assets and were not OCR/vision decoded. Extract them from this Office zip with a script if visual inspection is needed.",
  ];
  for (const entry of shown) {
    const norm = entry.name.replace(/\\/g, "/").toLowerCase();
    const tag = referencedLowerSet ? (referencedLowerSet.has(norm) ? "inline" : "unreferenced/header/footer") : "embedded";
    lines.push(`- ${entry.name} (${entry.uncompSize} bytes, ${tag})`);
  }
  if (mediaEntries.length > shown.length) {
    lines.push(`- ... (${mediaEntries.length - shown.length} more media files omitted)`);
  }
  return lines.join("\n");
}

function buildMediaMetadata(mediaEntries) {
  return {
    embeddedMediaCount: mediaEntries.length,
    embeddedMedia: mediaEntries.slice(0, 50).map((entry) => ({
      name: entry.name,
      size: entry.uncompSize,
    })),
  };
}

export function extractDocxMarkdown(buf, entries) {
  const docEntry = findEntryCaseInsensitive(entries, "word/document.xml");
  if (!docEntry) return { ok: false, reason: "missing_word_document_xml" };
  const inflated = extractZipEntry(buf, docEntry, MAX_XML_ENTRY_INFLATED_BYTES);
  if (!inflated.ok) return { ok: false, reason: inflated.reason };

  const mediaEntries = collectMediaEntries(entries, "word/media/");
  const mediaByName = new Map(mediaEntries.map((entry) => [entry.name.replace(/\\/g, "/").toLowerCase(), entry]));
  const relMap = mediaEntries.length > 0 ? parseRelationshipMap(buf, entries, "word/_rels/document.xml.rels", "word") : new Map();
  const referencedMedia = new Set();

  const xml = inflated.data.toString("utf8");
  const bodyMatch = xml.match(/<w:body(?:\s[^>]*)?>([\s\S]*)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;

  const lines = [];
  const blockRe = /<w:tbl(?:\s[^>]*)?>|<\/w:tbl>|<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>|<\/w:p>/g;
  let tblDepth = 0;
  let tblStart = -1;
  let pDepth = 0;
  let pStart = -1;
  let tableCount = 0;
  let paragraphCount = 0;
  let m;

  while ((m = blockRe.exec(bodyXml)) !== null) {
    const tag = m[0];
    if (tag.startsWith("<w:tbl")) {
      if (tblDepth === 0) tblStart = m.index + tag.length;
      tblDepth += 1;
    } else if (tag === "</w:tbl>") {
      tblDepth = Math.max(0, tblDepth - 1);
      if (tblDepth === 0 && tblStart >= 0) {
        const rows = extractWordTableRows(bodyXml.slice(tblStart, m.index), relMap, mediaByName, referencedMedia);
        const mdTable = formatMdTable(rows);
        if (mdTable) {
          lines.push("");
          lines.push(mdTable);
          lines.push("");
          tableCount += 1;
        }
        tblStart = -1;
      }
    } else if (tblDepth === 0) {
      if (tag.endsWith("/>")) continue;
      if (tag.startsWith("<w:p")) {
        if (pDepth === 0) pStart = m.index + tag.length;
        pDepth += 1;
      } else if (tag === "</w:p>") {
        pDepth = Math.max(0, pDepth - 1);
        if (pDepth === 0 && pStart >= 0) {
          const pXml = bodyXml.slice(pStart, m.index);
          const text = extractWordParagraphText(pXml, relMap, mediaByName, referencedMedia);
          if (text) {
            const prefix = detectWordHeadingPrefix(pXml);
            lines.push(prefix ? `${prefix}${text.replace(/\n+/g, " ")}` : text);
            paragraphCount += 1;
          }
          pStart = -1;
        }
      }
    }
  }

  const mediaSummary = formatEmbeddedMediaSummary(mediaEntries, referencedMedia);
  if (mediaSummary) {
    lines.push("");
    lines.push(mediaSummary);
  }
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return {
    ok: true,
    format: "DOCX",
    text: text ? `${text}\n` : "",
    metadata: { paragraphCount, tableCount, ...buildMediaMetadata(mediaEntries) },
  };
}

function parseSharedStrings(xml) {
  const strings = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const cleaned = m[1].replace(/<rPh(?:\s[^>]*)?>[\s\S]*?<\/rPh>/g, "");
    const parts = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(cleaned)) !== null) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

function excelColLettersToIndex(cellRef) {
  const m = String(cellRef || "").match(/^([A-Za-z]+)/);
  if (!m) return -1;
  const letters = m[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function parseXmlAttr(attrText, attrName) {
  const re = new RegExp(`(?:^|\\s)${attrName}="([^"]*)"`, "i");
  const m = String(attrText || "").match(re);
  return m ? decodeXmlEntities(m[1]) : "";
}

function normalizeZipTargetPath(baseDir, rawTarget) {
  const target = String(rawTarget || "").replace(/\\/g, "/").trim();
  if (!target) return "";
  if (target.startsWith("/")) return path.posix.normalize(target.slice(1));
  return path.posix.normalize(path.posix.join(baseDir, target));
}

function resolveWorkbookSheets(buf, entries, budget) {
  const wbEntry = findEntryCaseInsensitive(entries, "xl/workbook.xml");
  const relsEntry = findEntryCaseInsensitive(entries, "xl/_rels/workbook.xml.rels");
  if (wbEntry) {
    const wbRes = extractZipEntry(buf, wbEntry, Math.min(MAX_XML_ENTRY_INFLATED_BYTES, budget.remaining));
    if (wbRes.ok) {
      budget.remaining -= wbRes.data.length;
      const relMap = new Map();
      if (relsEntry && budget.remaining > 0) {
        const relRes = extractZipEntry(buf, relsEntry, Math.min(MAX_XML_ENTRY_INFLATED_BYTES, budget.remaining));
        if (relRes.ok) {
          budget.remaining -= relRes.data.length;
          const relXml = relRes.data.toString("utf8");
          const relTagRe = /<Relationship\b([^>]*?)\/?>/gi;
          let rm;
          while ((rm = relTagRe.exec(relXml)) !== null) {
            const id = parseXmlAttr(rm[1], "Id");
            const target = parseXmlAttr(rm[1], "Target");
            const type = parseXmlAttr(rm[1], "Type").toLowerCase();
            if (id && target && (!type || type.includes("worksheet"))) {
              relMap.set(id, normalizeZipTargetPath("xl", target));
            }
          }
        }
      }
      const sheets = [];
      const wbXml = wbRes.data.toString("utf8");
      const sheetTagRe = /<sheet\b([^>]*?)\/?>/gi;
      let sm;
      while ((sm = sheetTagRe.exec(wbXml)) !== null) {
        const name = parseXmlAttr(sm[1], "name") || `Sheet${sheets.length + 1}`;
        const rId = parseXmlAttr(sm[1], "r:id") || parseXmlAttr(sm[1], "id");
        const target = rId ? relMap.get(rId) : "";
        const entry = target ? findEntryCaseInsensitive(entries, target) : null;
        if (entry) sheets.push({ name, entry });
      }
      if (sheets.length > 0) return sheets;
    }
  }

  return entries
    .filter((entry) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(entry.name.replace(/\\/g, "/")))
    .sort((a, b) => {
      const na = Number((a.name.match(/sheet(\d+)\.xml$/i) || [])[1] || 0);
      const nb = Number((b.name.match(/sheet(\d+)\.xml$/i) || [])[1] || 0);
      return na - nb;
    })
    .map((entry, idx) => ({ name: `Sheet${idx + 1}`, entry }));
}

function parseWorksheetRows(xml, sharedStrings) {
  const rawRows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowXml = rm[1];
    const rowCells = [];
    let nextCol = 0;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cm;
    while ((cm = cellRe.exec(rowXml)) !== null) {
      const attrs = cm[1] || "";
      const inner = cm[2] || "";
      const ref = parseXmlAttr(attrs, "r");
      const colIdx = excelColLettersToIndex(ref);
      const actualCol = colIdx >= 0 ? colIdx : nextCol;
      nextCol = actualCol + 1;
      if (!inner) continue;

      const type = parseXmlAttr(attrs, "t");
      let value = "";
      if (type === "s") {
        const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i);
        const idx = vMatch ? parseInt(decodeXmlEntities(vMatch[1]).trim(), 10) : -1;
        value = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
      } else if (type === "inlineStr") {
        const isMatch = inner.match(/<is(?:\s[^>]*)?>([\s\S]*?)<\/is>/i);
        const scope = isMatch ? isMatch[1] : inner;
        const cleaned = scope.replace(/<rPh(?:\s[^>]*)?>[\s\S]*?<\/rPh>/g, "");
        const parts = [];
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
        let tm;
        while ((tm = tRe.exec(cleaned)) !== null) parts.push(decodeXmlEntities(tm[1]));
        value = parts.join("");
      } else if (type === "b") {
        const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i);
        const raw = vMatch ? decodeXmlEntities(vMatch[1]).trim() : "";
        value = raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw;
      } else {
        const vMatch = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i);
        value = vMatch ? decodeXmlEntities(vMatch[1]) : "";
      }

      const normalizedVal = String(value).replace(/\r\n|\r|\n/g, " / ").trim();
      while (rowCells.length <= actualCol) rowCells.push("");
      rowCells[actualCol] = normalizedVal;
    }
    if (rowCells.some((cell) => cell.length > 0)) {
      rawRows.push(rowCells);
    }
  }

  let maxCol = 0;
  for (const row of rawRows) {
    for (let i = row.length - 1; i >= 0; i -= 1) {
      if (row[i]) {
        maxCol = Math.max(maxCol, i + 1);
        break;
      }
    }
  }
  if (maxCol === 0) return [];
  return rawRows.map((row) => {
    const trimmed = row.slice(0, maxCol);
    while (trimmed.length < maxCol) trimmed.push("");
    return trimmed;
  });
}

export function extractXlsxMarkdown(buf, entries) {
  const budget = { remaining: MAX_TOTAL_INFLATED_BYTES };
  let sharedStrings = [];
  const ssEntry = findEntryCaseInsensitive(entries, "xl/sharedStrings.xml");
  if (ssEntry) {
    const ssRes = extractZipEntry(buf, ssEntry, Math.min(MAX_XML_ENTRY_INFLATED_BYTES, budget.remaining));
    if (!ssRes.ok) return { ok: false, reason: ssRes.reason };
    budget.remaining -= ssRes.data.length;
    sharedStrings = parseSharedStrings(ssRes.data.toString("utf8"));
  }

  const sheets = resolveWorkbookSheets(buf, entries, budget);
  if (sheets.length === 0) return { ok: false, reason: "missing_worksheets" };

  const sections = [];
  let truncatedByBudget = false;
  for (const sheet of sheets) {
    if (budget.remaining <= 0) {
      truncatedByBudget = true;
      break;
    }
    const wsRes = extractZipEntry(buf, sheet.entry, Math.min(MAX_XML_ENTRY_INFLATED_BYTES, budget.remaining));
    if (!wsRes.ok) {
      if (wsRes.reason === "zip_bomb_or_too_large" || wsRes.reason === "entry_too_large") {
        if (sections.length === 0) return { ok: false, reason: wsRes.reason };
        truncatedByBudget = true;
        break;
      }
      return { ok: false, reason: wsRes.reason };
    }
    budget.remaining -= wsRes.data.length;
    const rows = parseWorksheetRows(wsRes.data.toString("utf8"), sharedStrings);
    if (rows.length === 0) continue;
    sections.push(`## Sheet: ${sheet.name}\n\n${formatMdTable(rows)}`);
  }

  const mediaEntries = collectMediaEntries(entries, "xl/media/");
  const mediaSummary = formatEmbeddedMediaSummary(mediaEntries, null);
  if (mediaSummary) {
    sections.push(mediaSummary);
  }
  if (truncatedByBudget) {
    sections.push("\n[Note: remaining sheets omitted due to extraction byte budget.]");
  }
  const text = sections.join("\n\n").trim();
  return {
    ok: true,
    format: "XLSX",
    text: text ? `${text}\n` : "",
    metadata: { sheetCount: sheets.length, truncatedByBudget, ...buildMediaMetadata(mediaEntries) },
  };
}

export function extractPptxMarkdown(buf, entries) {
  const slideEntries = entries
    .map((entry) => {
      const m = entry.name.replace(/\\/g, "/").match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      return m ? { entry, num: Number(m[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.num - b.num);

  if (slideEntries.length === 0) return { ok: false, reason: "missing_slides" };

  const budget = { remaining: MAX_TOTAL_INFLATED_BYTES };
  const sections = [];
  let truncatedByBudget = false;
  const mediaEntries = collectMediaEntries(entries, "ppt/media/");
  const mediaByName = new Map(mediaEntries.map((entry) => [entry.name.replace(/\\/g, "/").toLowerCase(), entry]));
  const referencedMedia = new Set();

  for (const slide of slideEntries) {
    if (budget.remaining <= 0) {
      truncatedByBudget = true;
      break;
    }
    const res = extractZipEntry(buf, slide.entry, Math.min(MAX_XML_ENTRY_INFLATED_BYTES, budget.remaining));
    if (!res.ok) {
      if ((res.reason === "zip_bomb_or_too_large" || res.reason === "entry_too_large") && sections.length > 0) {
        truncatedByBudget = true;
        break;
      }
      return { ok: false, reason: res.reason };
    }
    budget.remaining -= res.data.length;
    const xml = res.data.toString("utf8");
    const paras = [];
    const pRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/gi;
    let pm;
    while ((pm = pRe.exec(xml)) !== null) {
      const parts = [];
      const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gi;
      let tm;
      while ((tm = tRe.exec(pm[1])) !== null) {
        parts.push(decodeXmlEntities(tm[1]));
      }
      const line = parts.join("").trim();
      if (line) paras.push(line);
    }
    if (mediaEntries.length > 0) {
      const slideRelsPath = `ppt/slides/_rels/slide${slide.num}.xml.rels`;
      const relMap = parseRelationshipMap(buf, entries, slideRelsPath, "ppt/slides", "image");
      for (const target of relMap.values()) {
        const lower = target.toLowerCase();
        const entry = mediaByName.get(lower);
        if (entry) {
          referencedMedia.add(lower);
          paras.push(`[Embedded Image: ${entry.name}, ${entry.uncompSize} bytes]`);
        }
      }
    }
    sections.push(`## Slide ${slide.num}${paras.length ? `\n\n${paras.join("\n")}` : ""}`);
  }

  const mediaSummary = formatEmbeddedMediaSummary(mediaEntries, referencedMedia);
  if (mediaSummary) {
    sections.push(mediaSummary);
  }
  if (truncatedByBudget) {
    sections.push("\n[Note: remaining slides omitted due to extraction byte budget.]");
  }
  const text = sections.join("\n\n").trim();
  return {
    ok: true,
    format: "PPTX",
    text: text ? `${text}\n` : "",
    metadata: { slideCount: slideEntries.length, truncatedByBudget, ...buildMediaMetadata(mediaEntries) },
  };
}

export function formatZipListing(entries, totalEntries, fileSize) {
  const shown = entries.slice(0, MAX_ZIP_LIST_ENTRIES);
  const header = [
    `[ZIP archive listing: ${totalEntries} entries, ${fileSize} bytes]`,
    "Hint: Raw ZIP bytes were not decoded as UTF-8. Extract individual files with a script/CLI, or pass encoding=\"base64\" for raw bytes.",
  ];
  if (shown.length > 0) {
    const rows = [["Entry", "Size", "Compressed"]];
    for (const entry of shown) {
      rows.push([entry.name, String(entry.uncompSize), String(entry.compSize)]);
    }
    header.push("");
    header.push(formatMdTable(rows));
  }
  if (totalEntries > shown.length) {
    header.push("");
    header.push(`... (${totalEntries - shown.length} more entries omitted)`);
  }
  return `${header.join("\n")}\n`;
}

export function extractStructuredDocumentText(filePath, fileBuffer, { ext = "", size = fileBuffer?.length ?? 0 } = {}) {
  const normExt = String(ext || path.extname(String(filePath || ""))).toLowerCase();
  const isOoxml = OOXML_EXTS.has(normExt);
  const isZip = normExt === ".zip";
  if (!isOoxml && !isZip) {
    return { matched: false };
  }
  const format = normExt === ".xlsm" ? "XLSX" : normExt.slice(1).toUpperCase();
  if (!isZipMagic(fileBuffer)) {
    return { matched: true, ok: false, format, reason: "invalid_zip_magic" };
  }

  const parsed = parseZipCentralDirectory(fileBuffer, { maxEntries: MAX_ZIP_ENTRIES_SCAN });
  if (!parsed.ok) {
    return { matched: true, ok: false, format, reason: parsed.reason };
  }

  if (isZip) {
    return {
      matched: true,
      ok: true,
      format: "ZIP",
      extractedKind: "zip_index",
      text: formatZipListing(parsed.entries, parsed.totalEntries, size),
      notice: `Auto-listed ${parsed.totalEntries} ZIP entries instead of dumping raw binary bytes.`,
    };
  }

  const result =
    normExt === ".docx"
      ? extractDocxMarkdown(fileBuffer, parsed.entries)
      : normExt === ".pptx"
        ? extractPptxMarkdown(fileBuffer, parsed.entries)
        : extractXlsxMarkdown(fileBuffer, parsed.entries);

  if (!result.ok) {
    return { matched: true, ok: false, format, reason: result.reason };
  }
  const embeddedMediaCount = result.metadata?.embeddedMediaCount || 0;
  const embeddedMedia = result.metadata?.embeddedMedia || [];
  const mediaNote = embeddedMediaCount > 0 ? `; ${embeddedMediaCount} embedded media file(s) marked` : "";
  return {
    matched: true,
    ok: true,
    format: result.format,
    extractedKind: "office_text",
    text: result.text,
    ...(embeddedMediaCount > 0 ? { embeddedMediaCount, embeddedMedia } : {}),
    notice: `Auto-extracted pure UTF-8 text from ${result.format} (${size} bytes${mediaNote}).`,
  };
}

export function buildBinaryReadNotice({ filePath, sniff, size, extractError = "" }) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const category = String(sniff?.category || "binary");
  const format = String(sniff?.format || (ext ? ext.slice(1).toUpperCase() : "BINARY"));
  const mime = String(sniff?.mime || "application/octet-stream");

  let hint;
  if (extractError) {
    hint = `Auto-extraction failed (${extractError}). Extract text with Python/script tools or pass encoding="base64" for raw bytes.`;
  } else if (category === "pdf" || ext === ".pdf") {
    hint = "Extract PDF text using Python/CLI tools (e.g., pypdf or pdftotext), avoid host binary page-image reads, or pass encoding=\"base64\" for raw bytes.";
  } else if (LEGACY_OLE2_OFFICE_EXTS.has(ext) || mime === "application/x-ole-storage") {
    hint = "Legacy binary Office format (OLE2) cannot be decoded as UTF-8. Convert to .docx/.xlsx/.pptx, use script extraction, or pass encoding=\"base64\".";
  } else if (category === "image" || category === "video" || category === "audio" || category === "unsupported_media") {
    hint = `Binary ${category} media cannot be decoded as UTF-8 text. Use a multimodal/vision tool if needed, or pass encoding="base64" for raw bytes.`;
  } else if (ARCHIVE_EXTS.has(ext)) {
    hint = "Compressed archive cannot be decoded as UTF-8 text. Extract with archive CLI/script tools, or pass encoding=\"base64\" for raw bytes.";
  } else {
    hint = "Binary file cannot be safely decoded as UTF-8 text. Use a dedicated parser/script, or pass encoding=\"base64\" or explicit byteOffset for raw bytes.";
  }

  const lines = [
    `[Binary file not decoded as UTF-8: ${path.basename(String(filePath || ""))}]`,
    `Format: ${format} (${mime}), Size: ${size} bytes`,
    ...(extractError ? [`Extraction error: ${extractError}`] : []),
    `Hint: ${hint}`,
  ];
  return {
    content: lines.join("\n"),
    format,
    mime,
    category,
    hint,
  };
}
