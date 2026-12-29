import path from "node:path";

const RICH_BINARY_DOC_EXTS = new Set([
  ".docx",
  ".xlsx",
  ".xlsm",
  ".pptx",
  ".doc",
  ".xls",
  ".ppt",
  ".pdf",
  ".zip",
  ".7z",
  ".rar",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
]);

const RICH_BINARY_DOC_MIMES = new Set([
  "application/pdf",
  "application/zip",
  "application/x-zip-compressed",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/gzip",
  "application/x-tar",
  "application/x-bzip2",
  "application/x-xz",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
]);

export function isRichBinaryDocumentAttachment(attachment) {
  if (!attachment || typeof attachment !== "object") return false;
  const mime = String(attachment.mimeType || "").trim().toLowerCase().split(";")[0];
  if (mime) {
    if (RICH_BINARY_DOC_MIMES.has(mime)) return true;
    if (mime.startsWith("application/vnd.openxmlformats-officedocument.")) return true;
  }
  const candidates = [attachment.name, attachment.relativePath, attachment.path];
  for (const raw of candidates) {
    const clean = String(raw || "").trim().replace(/^["'`]+|["'`]+$/g, "");
    if (!clean) continue;
    const ext = path.extname(clean).toLowerCase();
    if (RICH_BINARY_DOC_EXTS.has(ext)) return true;
  }
  return false;
}

export function formatAttachedFilesPromptBlock(cleanAttachments) {
  if (!Array.isArray(cleanAttachments) || cleanAttachments.length === 0) return "";
  const attLines = cleanAttachments.map((a) => {
    const cleanPath = String(a.path || "").trim().replace(/^["'`]+|["'`]+$/g, "");
    const kb = a.size ? `${Math.max(0.1, a.size / 1024).toFixed(1)} KB` : "";
    const meta = [a.mimeType || a.kind, kb].filter(Boolean).join(", ");
    const rel = a.relativePath ? ` [${a.relativePath}]` : "";
    return `- ${a.name}${meta ? ` (${meta})` : ""}${rel}\n  ${cleanPath}`;
  });
  const hasRichBinaryDoc = cleanAttachments.some(isRichBinaryDocumentAttachment);
  const header = hasRichBinaryDoc
    ? "Inspect or read the following attached files/images at their exact paths (use read_file for text/images; for .docx/.xlsx/.pptx/.pdf/.zip avoid host binary/page-image read_file and prefer LocalMCP read_file or plain-text script extraction):"
    : "Inspect or read the following attached files/images using read_file at their exact paths:";
  return `[ATTACHED FILES]\n${header}\n${attLines.join("\n")}`;
}
