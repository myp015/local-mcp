import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import * as XLSX from "@e965/xlsx";
import { buildFfmpegTranscodeArgs } from "../../src/ui/media-preview.js";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";
import { syncAndroidAssets } from "../sync-android-assets.mjs";
import { launchRequiredChromium } from "./playwright-test-helpers.mjs";

const require = createRequire(import.meta.url);

function loadPlaywright() {
  const candidates = [];
  if (process.env.PLAYWRIGHT_MODULE) candidates.push(process.env.PLAYWRIGHT_MODULE);
  candidates.push("playwright");
  for (const mod of candidates) {
    try {
      const pw = require(mod);
      if (pw?.chromium) return pw;
    } catch {}
  }
  return null;
}

function makeMinimalTwoPagePdf() {
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    "4 0 obj\n<< /Length 49 >>\nstream\nBT /F1 20 Tf 72 700 Td (LocalMCP PDF Page 1) Tj ET\nendstream\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    "7 0 obj\n<< /Length 49 >>\nstream\nBT /F1 20 Tf 72 700 Td (LocalMCP PDF Page 2) Tj ET\nendstream\nendobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "utf8"));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, "utf8");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

async function makeDocxWithTrackedChangesBuffer() {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Contract Clause 6.4: </w:t></w:r>
      <w:del w:id="1" w:author="Reviewer"><w:r><w:delText>Legacy delivery terms</w:delText></w:r></w:del>
      <w:ins w:id="2" w:author="Reviewer"><w:r><w:t>Updated acceptance terms</w:t></w:r></w:ins>
    </w:p>
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>
  </w:body>
</w:document>`
  );
  return await zip.generateAsync({ type: "nodebuffer" });
}

function makeMultiSheetXlsxBuffer() {
  const wb = XLSX.utils.book_new();
  const ws1 = XLSX.utils.aoa_to_sheet([
    ["Summary Report", "", ""],
    ["Item", "Qty", "Revenue"],
    ["Widget A", 12, 1980.5],
    ["Widget B", 7, 940.0],
  ]);
  ws1["!merges"] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 2 } }];
  const ws2 = XLSX.utils.aoa_to_sheet([
    ["Region", "Status"],
    ["Shenzhen", "Active"],
  ]);
  XLSX.utils.book_append_sheet(wb, ws1, "Overview");
  XLSX.utils.book_append_sheet(wb, ws2, "Regions");
  return Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

async function makeMinimalTwoSlidePptxBuffer() {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
  );
  zip.file(
    "ppt/presentation.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rId1"/>
    <p:sldId id="257" r:id="rId2"/>
  </p:sldIdLst>
  <p:sldSz cx="9144000" cy="5143500" type="screen16x9"/>
</p:presentation>`
  );
  zip.file(
    "ppt/_rels/presentation.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>`
  );
  const makeSlideXml = (title) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="600000" y="600000"/><a:ext cx="7800000" cy="1200000"/></a:xfrm></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;
  zip.file("ppt/slides/slide1.xml", makeSlideXml("Slide One Title"));
  zip.file("ppt/slides/slide2.xml", makeSlideXml("Slide Two Summary"));
  return await zip.generateAsync({ type: "nodebuffer" });
}

async function makeSampleZipBuffer() {
  const zip = new JSZip();
  zip.folder("docs");
  zip.file("docs/readme.txt", "Inside zip preview text OK\nSecond line");
  zip.file("hello.json", JSON.stringify({ ok: true, count: 3 }, null, 2));
  return await zip.generateAsync({ type: "nodebuffer" });
}

function makeMinimalWavBuffer(durationSec = 0.25, sampleRate = 8000) {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

async function setupDocPreviewServer(t, { allowOpen = true } = {}) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-doc-prev-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const subDir = path.join(repo, "deliverables");
  const outsideDir = path.join(tmpRoot, "outside");
  const runtimeMeta = path.join(tmpRoot, "runtime-meta");
  const sid = "dddd1111-2222-4333-8444-eeeeeeeeeeee";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");

  mkdirSync(agLogs, { recursive: true });
  mkdirSync(subDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(runtimeMeta, { recursive: true });

  const files = {
    pdf: path.join(subDir, "spec.pdf"),
    docx: path.join(subDir, "contract_v1.docx"),
    xlsx: path.join(subDir, "metrics.xlsx"),
    pptx: path.join(subDir, "deck.pptx"),
    zip: path.join(subDir, "bundle.zip"),
    rtf: path.join(subDir, "notes.rtf"),
    wav: path.join(subDir, "tone.wav"),
    flv: path.join(subDir, "clip.flv"),
    m3u8: path.join(subDir, "playlist.m3u8"),
    segTs: path.join(subDir, "seg0.ts"),
    bat: path.join(subDir, "danger.bat"),
    lnk: path.join(subDir, "shortcut.lnk"),
    hta: path.join(subDir, "payload.hta"),
    py: path.join(subDir, "script.py"),
    ampDocx: path.join(subDir, "contract & summary (v1).docx"),
    outside: path.join(outsideDir, "secret.pdf"),
  };

  writeFileSync(files.pdf, makeMinimalTwoPagePdf());
  const docxBuf = await makeDocxWithTrackedChangesBuffer();
  writeFileSync(files.docx, docxBuf);
  writeFileSync(files.ampDocx, docxBuf);
  writeFileSync(files.xlsx, makeMultiSheetXlsxBuffer());
  writeFileSync(files.pptx, await makeMinimalTwoSlidePptxBuffer());
  writeFileSync(files.zip, await makeSampleZipBuffer());
  writeFileSync(files.rtf, "{\\rtf1\\ansi\\ansicpg936 {\\fonttbl{\\f0 Arial;}} Hello RTF \\u27979?\\u35797?\\par Second paragraph.}", "utf8");
  writeFileSync(files.wav, makeMinimalWavBuffer());
  writeFileSync(files.flv, Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]));
  writeFileSync(files.m3u8, "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:2.0,\nseg0.ts\n#EXT-X-ENDLIST\n", "utf8");
  const tsBuf = Buffer.alloc(188 * 3, 0);
  tsBuf[0] = 0x47;
  tsBuf[188] = 0x47;
  tsBuf[376] = 0x47;
  writeFileSync(files.segTs, tsBuf);
  writeFileSync(files.bat, "@echo off\necho hi\n", "utf8");
  writeFileSync(files.lnk, Buffer.alloc(16, 0x4c));
  writeFileSync(files.hta, "<script>alert(1)</script>\n", "utf8");
  writeFileSync(files.py, "print('hi')\n", "utf8");
  writeFileSync(files.outside, makeMinimalTwoPagePdf());

  const mdLinks = [
    `[contract_v1.docx](${files.docx.replace(/\\/g, "/")})`,
    `[spec.pdf](${files.pdf.replace(/\\/g, "/")})`,
    `[metrics.xlsx](${files.xlsx.replace(/\\/g, "/")})`,
    `[deck.pptx](${files.pptx.replace(/\\/g, "/")})`,
    `[bundle.zip](${files.zip.replace(/\\/g, "/")})`,
    `[notes.rtf](${files.rtf.replace(/\\/g, "/")})`,
    `[tone.wav](${files.wav.replace(/\\/g, "/")})`,
  ].join(" · ");

  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", cwd: repo, content: "Preview deliverables" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: `Deliverables ready:\n\n${mdLinks}` }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "doc-preview-secret-key";
  const config = createRuntimeConfig({
    cwd: runtimeMeta,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "0",
      ALLOW_OPEN: allowOpen ? "1" : "0",
      MCP_SERVER_NAME: "DocPreviewHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      ["antigravity", { probe: () => ({ engine: "antigravity", installed: true, available: true, running: true, supportsPush: true, foregroundPush: true }) }],
    ]),
  });

  const router = createUiRouter({ config, auth, audit, agentHub: hub, homeDir: home, dbPath: "" });
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/health") {
      const originHdr = String(req.headers.origin || "");
      res.writeHead(200, {
        "content-type": "application/json",
        ...(originHdr ? { "access-control-allow-origin": originHdr } : {}),
      });
      res.end(JSON.stringify({ ok: true, deviceId: config.state.deviceId }));
      return;
    }
    const handled = await router.handle(req, res, u);
    if (!handled && !res.writableEnded) {
      res.writeHead(404).end("Not Found");
    }
  });
  srv.on("upgrade", (req, socket, head) => router.handleUpgrade(req, socket, head));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));

  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  const bearerToken = String(loginJson?.token || "");
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];
  const sessionUrl = `${origin}/remote/chat/${encodeURIComponent(config.state.deviceId)}/antigravity/session/${sid}`;

  return { origin, secret, bearerToken, cookiePair, deviceId: config.state.deviceId, sid, sessionUrl, repo, subDir, files };
}

test("Backend: document descriptors, FLV/HLS media metadata, HLS segment rewrite, and /api/ui/workspace/reveal security", async (t) => {
  const { origin, cookiePair, repo, subDir, files } = await setupDocPreviewServer(t);
  const getJson = async (urlPath) => {
    const res = await fetch(`${origin}${urlPath}`, { headers: { cookie: cookiePair } });
    return { status: res.status, headers: res.headers, data: await res.json() };
  };

  // Directory listing marks documents and media kinds accurately
  const listRes = await getJson(`/api/ui/workspace/files?cwd=${encodeURIComponent(subDir)}`);
  assert.equal(listRes.status, 200);
  const byName = Object.fromEntries(listRes.data.entries.map((e) => [e.name, e]));
  assert.equal(byName["spec.pdf"]?.mediaKind, "document");
  assert.equal(byName["contract_v1.docx"]?.mediaKind, "document");
  assert.equal(byName["metrics.xlsx"]?.mediaKind, "document");
  assert.equal(byName["deck.pptx"]?.mediaKind, "document");
  assert.equal(byName["bundle.zip"]?.mediaKind, "document");
  assert.equal(byName["notes.rtf"]?.mediaKind, "document");
  assert.equal(byName["clip.flv"]?.mediaKind, "video");
  assert.equal(byName["playlist.m3u8"]?.mediaKind, "video");
  assert.equal(byName["tone.wav"]?.mediaKind, "audio");

  // Document descriptors
  for (const [key, expectedDocType] of [
    ["pdf", "pdf"],
    ["docx", "docx"],
    ["xlsx", "xlsx"],
    ["pptx", "pptx"],
    ["zip", "zip"],
    ["rtf", "rtf"],
  ]) {
    const meta = await getJson(`/api/ui/workspace/file?path=${encodeURIComponent(files[key])}`);
    assert.equal(meta.status, 200);
    assert.equal(meta.data.kind, "document", `${key} should return kind=document`);
    assert.equal(meta.data.documentType, expectedDocType);
    assert.ok(meta.data.rawUrl);
    assert.ok(meta.data.downloadUrl);
  }

  // FLV & HLS descriptors + HLS relative segment URI rewriting
  const flvMeta = await getJson(`/api/ui/workspace/file?path=${encodeURIComponent(files.flv)}`);
  assert.equal(flvMeta.data.kind, "video");
  assert.equal(flvMeta.data.playerEngine, "mpegts-flv");

  const hlsMeta = await getJson(`/api/ui/workspace/file?path=${encodeURIComponent(files.m3u8)}`);
  assert.equal(hlsMeta.data.kind, "video");
  assert.equal(hlsMeta.data.playerEngine, "hls");
  assert.match(hlsMeta.data.streamUrl, /mode=hls/);

  const hlsBody = await (
    await fetch(`${origin}${hlsMeta.data.streamUrl}`, { headers: { cookie: cookiePair } })
  ).text();
  assert.match(hlsBody, /\/api\/ui\/workspace\/file-raw\?path=.*seg0\.ts.*&mode=raw/);

  // /api/ui/workspace/reveal (dryRun) validates roots and downgrades dangerous executable open requests
  const revealOk = await fetch(`${origin}/api/ui/workspace/reveal`, {
    method: "POST",
    headers: { cookie: cookiePair, "content-type": "application/json" },
    body: JSON.stringify({ path: "deliverables/contract_v1.docx", cwd: repo, mode: "reveal", dryRun: true }),
  });
  assert.equal(revealOk.status, 200);
  const revealOkJson = await revealOk.json();
  assert.equal(revealOkJson.ok, true);
  assert.equal(revealOkJson.mode, "reveal");
  assert.equal(revealOkJson.isDir, false);
  assert.ok(revealOkJson.path.endsWith("contract_v1.docx"));

  for (const key of ["bat", "lnk", "hta", "py"]) {
    const revealDanger = await fetch(`${origin}/api/ui/workspace/reveal`, {
      method: "POST",
      headers: { cookie: cookiePair, "content-type": "application/json" },
      body: JSON.stringify({ path: files[key], mode: "open", dryRun: true }),
    });
    assert.equal(revealDanger.status, 200, `${key} should return 200 downgraded`);
    const revealDangerJson = await revealDanger.json();
    assert.equal(revealDangerJson.mode, "reveal", `${key} should downgrade to reveal`);
    assert.equal(revealDangerJson.downgradedToReveal, true, `${key} should flag downgradedToReveal`);
  }

  // Filenames containing '&' and parentheses must resolve safely without shell injection
  const revealAmp = await fetch(`${origin}/api/ui/workspace/reveal`, {
    method: "POST",
    headers: { cookie: cookiePair, "content-type": "application/json" },
    body: JSON.stringify({ path: files.ampDocx, mode: "open", dryRun: true }),
  });
  assert.equal(revealAmp.status, 200);
  const revealAmpJson = await revealAmp.json();
  assert.equal(revealAmpJson.mode, "open");
  assert.equal(revealAmpJson.downgradedToReveal, false);
  assert.ok(revealAmpJson.path.endsWith("contract & summary (v1).docx"));

  // Static hardening assertions for Windows reveal open & ffmpeg transcode
  const apiSrc = readFileSync(path.resolve(process.cwd(), "src/ui/api.js"), "utf8");
  const revealBlockStart = apiSrc.indexOf('pathname === "/api/ui/workspace/reveal"');
  assert.ok(revealBlockStart > 0);
  const revealBlock = apiSrc.slice(revealBlockStart, revealBlockStart + 3600);
  assert.ok(revealBlock.includes("Start-Process -LiteralPath $env:LMCP_OPEN_TARGET"));
  assert.ok(revealBlock.includes("LMCP_OPEN_TARGET: realPath"));
  assert.equal(revealBlock.includes("cmd.exe"), false);

  const mainSrc = readFileSync(path.resolve(process.cwd(), "desktop/main.cjs"), "utf8");
  const openPathStart = mainSrc.indexOf('case "openPath":');
  assert.ok(openPathStart > 0);
  const openPathBlock = mainSrc.slice(openPathStart, openPathStart + 2000);
  for (const ext of ["lnk", "hta", "reg", "py"]) {
    assert.ok(openPathBlock.includes(ext), `desktop/main.cjs openPath must block .${ext}`);
  }
  assert.ok(openPathBlock.includes("ALLOW_OPEN"));

  for (const [sample, kind] of [
    [files.flv, "video"],
    [files.wav, "audio"],
  ]) {
    const args = buildFfmpegTranscodeArgs(sample, kind);
    const wlIdx = args.indexOf("-protocol_whitelist");
    const iIdx = args.indexOf("-i");
    assert.ok(wlIdx >= 0 && wlIdx < iIdx, `${kind} ffmpeg args must place -protocol_whitelist before -i`);
    assert.equal(args[wlIdx + 1], "file,pipe");
  }
  const mediaPreviewSrc = readFileSync(path.resolve(process.cwd(), "src/ui/media-preview.js"), "utf8");
  assert.ok(mediaPreviewSrc.includes('stdio: ["ignore", "pipe", "ignore"]'));
  assert.ok(mediaPreviewSrc.includes("SIGKILL"));

  const revealOutside = await fetch(`${origin}/api/ui/workspace/reveal`, {
    method: "POST",
    headers: { cookie: cookiePair, "content-type": "application/json" },
    body: JSON.stringify({ path: files.outside, mode: "reveal", dryRun: true }),
  });
  assert.equal(revealOutside.status, 403);
});

test("Backend: /api/ui/workspace/reveal enforces ALLOW_OPEN=0", async (t) => {
  const { origin, cookiePair, files } = await setupDocPreviewServer(t, { allowOpen: false });
  const openRes = await fetch(`${origin}/api/ui/workspace/reveal`, {
    method: "POST",
    headers: { cookie: cookiePair, "content-type": "application/json" },
    body: JSON.stringify({ path: files.docx, mode: "open", dryRun: true }),
  });
  assert.equal(openRes.status, 403);
  const openJson = await openRes.json();
  assert.equal(openJson.code, "OPEN_DISABLED");

  const revealRes = await fetch(`${origin}/api/ui/workspace/reveal`, {
    method: "POST",
    headers: { cookie: cookiePair, "content-type": "application/json" },
    body: JSON.stringify({ path: files.docx, mode: "reveal", dryRun: true }),
  });
  assert.equal(revealRes.status, 200);
  const revealJson = await revealRes.json();
  assert.equal(revealJson.mode, "reveal");
});

test("UI E2E: DOCX (tracked changes), PDF, XLSX, PPTX, ZIP, RTF, WAV preview, right-click & right-pane dots menu, and 7-viewport matrix", async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip("Playwright not installed");
    return;
  }
  const { origin, cookiePair, sessionUrl, files } = await setupDocPreviewServer(t);
  const browser = await launchRequiredChromium(t, pw);
  t.after(async () => {
    await browser.close().catch(() => {});
  });

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const eqIdx = cookiePair.indexOf("=");
  await ctx.addCookies([{ name: cookiePair.slice(0, eqIdx), value: cookiePair.slice(eqIdx + 1), url: `${origin}/` }]);
  const page = await ctx.newPage();

  const consoleErrors = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  // Intercept /api/ui/workspace/reveal in browser tests so OS Explorer does not pop up during CI
  const revealCalls = [];
  await page.route("**/api/ui/workspace/reveal", async (route) => {
    const postData = route.request().postDataJSON();
    revealCalls.push(postData);
    const response = await route.fetch({
      postData: JSON.stringify({ ...postData, dryRun: true }),
    });
    await route.fulfill({ response });
  });

  await page.goto(sessionUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#detail-header-region", { timeout: 10000 });
  await page.evaluate(() => {
    localStorage.setItem("lmcp_ui_lang", "zh");
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector('.md-file-link[data-file-path*="contract_v1.docx"]', { timeout: 10000 });

  // 1. DOCX preview with tracked changes + Clean View toggle
  await page.locator('.md-file-link[data-file-path*="contract_v1.docx"]').click();
  try {
    await page.waitForSelector("#wb-doc-stage .wb-docx-shadow-host", { timeout: 10000 });
  } catch (err) {
    const diag = await page.evaluate(() => ({
      paneHtml: document.getElementById("right-pane-region")?.innerHTML?.slice(0, 1200),
      docStageHtml: document.getElementById("wb-doc-stage")?.innerHTML?.slice(0, 800),
    }));
    throw new Error(`${err.message}\nconsoleErrors=${JSON.stringify(consoleErrors)}\ndiag=${JSON.stringify(diag)}`);
  }
  await page.waitForSelector('[data-doc-action="toggle-changes"]', { timeout: 10000 });
  const revBadge = await page.locator(".wb-doc-rev-badge").textContent();
  assert.match(revBadge || "", /\+1 \/ -1/);

  // Toggle Clean View -> hides deletions inside Shadow DOM
  await page.locator('[data-doc-action="toggle-changes"]').click();
  const docxCleanState = await page.evaluate(() => {
    const host = document.querySelector("#wb-doc-stage .wb-docx-shadow-host");
    const wrap = host?.shadowRoot?.querySelector(".lmcp-docx-wrap");
    return Boolean(wrap?.classList.contains("hide-changes"));
  });
  assert.equal(docxCleanState, true, "Clicking Clean View must toggle hide-changes class in DOCX Shadow DOM");

  // 2. Right-side open file header "..." button -> menu opens -> Reveal in File Explorer calls backend API
  await page.locator('[data-action="file-header-more"]').click();
  await page.waitForSelector("#file-action-menu-portal .file-action-menu", { timeout: 5000 });
  await page.locator('#file-action-menu-portal [data-action="file-menu-reveal-os"]').click();
  await page.waitForFunction(() => !document.getElementById("file-action-menu-portal"), { timeout: 5000 });
  assert.ok(
    revealCalls.some((c) => c.mode === "reveal" && String(c.path || "").includes("contract_v1.docx")),
    `Expected reveal API call for contract_v1.docx, got: ${JSON.stringify(revealCalls)}`
  );

  // 3. PDF preview (PDF.js + Web Worker -> non-empty canvas + 2 pages + zoom)
  await page.locator('.md-file-link[data-file-path*="spec.pdf"]').click();
  try {
    await page.waitForSelector("#wb-doc-stage .wb-pdf-canvas", { timeout: 10000 });
  } catch (err) {
    const diag = await page.evaluate(() => ({
      docStageHtml: document.getElementById("wb-doc-stage")?.innerHTML?.slice(0, 1000),
      toolbarHtml: document.getElementById("wb-doc-toolbar")?.innerHTML?.slice(0, 600),
    }));
    throw new Error(`${err.message}\nconsoleErrors=${JSON.stringify(consoleErrors)}\ndiag=${JSON.stringify(diag)}`);
  }
  await page.waitForFunction(() => {
    const canvases = document.querySelectorAll("#wb-doc-stage .wb-pdf-canvas");
    return canvases.length === 2 && canvases[0].width > 100 && canvases[0].height > 100;
  }, { timeout: 15000 });
  const pdfToolbarText = await page.locator("#wb-doc-toolbar").textContent();
  assert.match(pdfToolbarText || "", /1 \/ 2/);

  // 4. XLSX multi-sheet preview + merged cells + switching sheets
  await page.locator('.md-file-link[data-file-path*="metrics.xlsx"]').click();
  await page.waitForSelector("#wb-doc-stage .wb-xlsx-table", { timeout: 15000 });
  const sheet1Text = await page.locator("#wb-doc-stage .wb-xlsx-table").textContent();
  assert.ok(sheet1Text?.includes("Summary Report") && sheet1Text?.includes("Widget A"));
  await page.locator('#wb-doc-stage .wb-xlsx-tab:has-text("Regions")').click();
  await page.waitForFunction(() =>
    document.querySelector("#wb-doc-stage .wb-xlsx-table")?.textContent?.includes("Shenzhen")
  );

  // 5. PPTX canvas slides preview + Single mode toggle
  await page.locator('.md-file-link[data-file-path*="deck.pptx"]').click();
  await page.waitForSelector("#wb-doc-stage .wb-pptx-canvas", { timeout: 15000 });
  await page.waitForFunction(() => {
    const canvases = document.querySelectorAll("#wb-doc-stage .wb-pptx-canvas");
    return canvases.length === 2 && canvases[0].width > 100;
  }, { timeout: 15000 });
  await page.locator('[data-doc-action="toggle-slide-mode"]').click();
  assert.equal(await page.locator("#wb-doc-stage .wb-pptx-canvas").count(), 1);

  // 6. ZIP archive preview + inline entry preview
  await page.locator('.md-file-link[data-file-path*="bundle.zip"]').click();
  await page.waitForSelector("#wb-doc-stage .wb-zip-entry-btn", { timeout: 15000 });
  await page.locator('#wb-doc-stage .wb-zip-entry-btn:has-text("docs/readme.txt")').click();
  await page.waitForSelector("#wb-doc-stage .wb-zip-text-pre", { timeout: 10000 });
  const zipEntryText = await page.locator("#wb-doc-stage .wb-zip-text-pre").textContent();
  assert.ok(zipEntryText?.includes("Inside zip preview text OK"));

  // 7. RTF preview (Chinese + English prose)
  await page.locator('.md-file-link[data-file-path*="notes.rtf"]').click();
  await page.waitForSelector("#wb-doc-stage .wb-doc-prose", { timeout: 15000 });
  const rtfText = await page.locator("#wb-doc-stage .wb-doc-prose").textContent();
  assert.ok(rtfText?.includes("Hello RTF") && rtfText?.includes("测试") && rtfText?.includes("Second paragraph"));

  // 8. WAV audio preview + speed/loop controls
  await page.locator('.md-file-link[data-file-path*="tone.wav"]').click();
  await page.waitForSelector('#wb-media-stage audio[data-media-player="audio"]', { timeout: 10000 });
  await page.selectOption('#wb-media-stage [data-media-ctrl="speed"]', "1.5");
  await page.locator('#wb-media-stage [data-media-ctrl="loop"]').click();
  const audioProps = await page.evaluate(() => {
    const a = document.querySelector('#wb-media-stage audio[data-media-player="audio"]');
    return { rate: a?.playbackRate, loop: a?.loop };
  });
  assert.equal(audioProps.rate, 1.5);
  assert.equal(audioProps.loop, true);

  // 9. Right-click file link in chat -> Locate in right-side Files panel -> click row "..." button
  await page.locator('.md-file-link[data-file-path*="spec.pdf"]').click({ button: "right" });
  await page.waitForSelector("#file-action-menu-portal .file-action-menu", { timeout: 5000 });
  await page.locator('#file-action-menu-portal [data-action="file-menu-locate-in-pane"]').click();
  await page.waitForSelector('.wb-file-row-wrap.is-located[data-file-name="spec.pdf"]', { timeout: 10000 });

  // Click the right-side file row "..." button
  await page.locator('.wb-file-row-wrap[data-file-name="spec.pdf"] .wb-file-more-btn').click({ force: true });
  await page.waitForSelector("#file-action-menu-portal .file-action-menu", { timeout: 5000 });
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.getElementById("file-action-menu-portal"), { timeout: 5000 });

  // Right-click a file row in the right-side Files list -> menu opens
  await page.locator('.wb-file-row-wrap[data-file-name="metrics.xlsx"] .wb-file-row').click({ button: "right" });
  await page.waitForSelector("#file-action-menu-portal .file-action-menu", { timeout: 5000 });
  await page.keyboard.press("Escape");

  // 10. 7-viewport responsive check (AGENTS.md Section 2 matrix) with DOCX preview + file menu
  await page.locator('.md-file-link[data-file-path*="contract_v1.docx"]').click();
  await page.waitForSelector("#wb-doc-stage .wb-docx-shadow-host", { timeout: 15000 });

  const viewports = [
    { width: 375, height: 812 },
    { width: 768, height: 1024 },
    { width: 1024, height: 768 },
    { width: 1180, height: 820 },
    { width: 1440, height: 900 },
    { width: 2560, height: 1080 },
    { width: 812, height: 375 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(120);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 2, `Horizontal overflow at ${vp.width}x${vp.height}: ${overflow}px`);

    const moreBtn = page.locator('[data-action="file-header-more"]');
    if (await moreBtn.isVisible()) {
      await moreBtn.click();
      await page.waitForSelector("#file-action-menu-portal .file-action-menu", { timeout: 5000 });
      await page.waitForTimeout(260);
      const box = await page.locator("#file-action-menu-portal .file-action-menu").boundingBox();
      assert.ok(box, `Menu boundingBox missing at ${vp.width}x${vp.height}`);
      assert.ok(
        box.x >= -1 && box.y >= -1 && box.x + box.width <= vp.width + 2 && box.y + box.height <= vp.height + 2,
        `Menu escaped viewport at ${vp.width}x${vp.height}: ${JSON.stringify(box)}`
      );
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.getElementById("file-action-menu-portal"), { timeout: 5000 });
    }
  }

  assert.deepEqual(consoleErrors, [], `Unexpected console/page errors: ${consoleErrors.join(" | ")}`);
});

test("Android shell E2E: DOCX/PDF bundled viewers, cross-origin viewer CORS fallback, error toolbar hide, and transcode media-ticket", async (t) => {
  const pw = loadPlaywright();
  if (!pw) {
    t.skip("Playwright not installed");
    return;
  }

  const { origin, secret, deviceId, sid, subDir, files } = await setupDocPreviewServer(t);
  const brokenDocxPath = path.join(subDir, "broken.docx");
  writeFileSync(
    brokenDocxPath,
    Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("corrupted-docx-payload", "utf8")])
  );

  const appShellOrigin = "https://appassets.androidplatform.net";
  // 1. Backend CORS preflight on /assets/viewers/* + media-ticket for /api/ui/workspace/media-transcode
  const viewerPreflight = await fetch(`${origin}/assets/viewers/docx-viewer.js`, {
    method: "OPTIONS",
    headers: {
      origin: appShellOrigin,
      "access-control-request-method": "GET",
      "access-control-request-private-network": "true",
    },
  });
  assert.equal(viewerPreflight.status, 204);
  assert.equal(viewerPreflight.headers.get("access-control-allow-origin"), appShellOrigin);
  assert.equal(viewerPreflight.headers.get("access-control-allow-private-network"), "true");

  const mobileLogin = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { origin: appShellOrigin, "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(mobileLogin.status, 200);
  const mobileToken = String((await mobileLogin.json())?.token || "");
  assert.ok(mobileToken, "Android login must return Bearer token");

  const transcodeTicketRes = await fetch(`${origin}/api/ui/media-ticket`, {
    method: "POST",
    headers: {
      origin: appShellOrigin,
      authorization: `Bearer ${mobileToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ url: `/api/ui/workspace/media-transcode?path=${encodeURIComponent(files.flv)}` }),
  });
  assert.equal(transcodeTicketRes.status, 200);
  const transcodeTicketJson = await transcodeTicketRes.json();
  assert.ok(transcodeTicketJson?.ticket, "media-ticket must support /api/ui/workspace/media-transcode");

  // 2. Sync Android offline web assets (including assets/viewers/*)
  const androidWebDir = path.resolve(process.cwd(), "android", "app", "src", "main", "assets", "web");
  await syncAndroidAssets({ rootDir: path.resolve(process.cwd()), autoBuild: true, silent: true });
  assert.equal(existsSync(path.join(androidWebDir, "assets", "viewers", "docx-viewer.js")), true);

  const browser = await launchRequiredChromium(t, pw, {
    args: ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults"],
  });
  t.after(async () => {
    await browser.close().catch(() => {});
  });

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();

  const consoleErrors = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  const assetMime = (p) => {
    const l = p.toLowerCase();
    if (l.endsWith(".html")) return "text/html; charset=utf-8";
    if (l.endsWith(".js") || l.endsWith(".mjs")) return "application/javascript; charset=utf-8";
    if (l.endsWith(".css")) return "text/css; charset=utf-8";
    if (l.endsWith(".json")) return "application/json; charset=utf-8";
    if (l.endsWith(".woff2")) return "font/woff2";
    if (l.endsWith(".svg")) return "image/svg+xml; charset=utf-8";
    if (l.endsWith(".png")) return "image/png";
    if (l.endsWith(".ico")) return "image/x-icon";
    if (l.endsWith(".webp")) return "image/webp";
    return "application/octet-stream";
  };

  let forceMissingLocalXlsx = true;
  const localViewerHits = [];
  const remoteViewerHits = [];

  await ctx.route(`${origin}/assets/viewers/**`, async (route) => {
    remoteViewerHits.push(new URL(route.request().url()).pathname);
    await route.continue();
  });

  await ctx.route(`${appShellOrigin}/**`, async (route) => {
    const parsed = new URL(route.request().url());
    const clean = (parsed.pathname || "/").replace(/^\/+/, "");
    if (forceMissingLocalXlsx && clean === "assets/viewers/xlsx-viewer.js") {
      await route.fulfill({ status: 404, body: "Not Found" });
      return;
    }
    const rel =
      !clean || clean === "index.html" || clean === "remote/chat" || clean.startsWith("remote/chat/")
        ? "index.html"
        : clean === "favicon.ico"
        ? "assets/favicon.ico"
        : clean === "favicon.png" || clean === "apple-touch-icon.png"
        ? "assets/favicon.png"
        : clean;
    const diskPath = path.join(androidWebDir, rel);
    if (diskPath.startsWith(androidWebDir) && existsSync(diskPath)) {
      if (clean.startsWith("assets/viewers/")) {
        localViewerHits.push(clean);
      }
      await route.fulfill({
        status: 200,
        contentType: assetMime(diskPath),
        body: readFileSync(diskPath),
      });
      return;
    }
    await route.fulfill({ status: 404, body: "Not Found" });
  });

  await page.addInitScript(
    ({ apiOrigin, authToken, devId }) => {
      const dev = {
        deviceId: devId,
        alias: "Doc-PC",
        origin: apiOrigin,
        publicUrl: apiOrigin,
        lanCandidates: [],
        token: authToken,
        lastActiveAt: Date.now(),
      };
      window.mcpMobile = {
        getPlatform: () => "android",
        getAppVersion: () => "0.3.2",
        getAppVersionCode: () => 30200,
        getApiBaseUrl: () => apiOrigin,
        getAuthToken: () => authToken,
        listDevicesJson: () => JSON.stringify([dev]),
        getActiveDeviceJson: () => JSON.stringify(dev),
        saveAndConnectDevice: () => true,
        selectDevice: () => true,
        removeDevice: () => true,
        startQrScan: () => {},
        startLanDiscovery: () => {},
        stopLanDiscovery: () => {},
        getLanPeersJson: () => "[]",
        openConnectScreen: () => {},
        syncTheme: () => {},
        hapticTick: () => {},
        notify: () => {},
        consumePendingDeepLink: () => "",
        consumePendingRouteJson: () => "",
        peekPendingRouteJson: () => "",
        setPendingRouteJson: () => {},
        getSafeInsetsJson: () => '{"top":0,"bottom":0,"left":0,"right":0,"imeBottom":0}',
        downloadUrl: () => true,
        saveBase64Download: () => true,
      };
      localStorage.setItem("lmcp_ui_lang", "zh");
    },
    { apiOrigin: origin, authToken: mobileToken, devId: deviceId }
  );

  const failedReqs = [];
  page.on("requestfailed", (req) => failedReqs.push(`${req.method()} ${req.url()} -> ${req.failure()?.errorText || ""}`));
  page.on("response", (res) => {
    if (res.status() >= 400) failedReqs.push(`${res.status()} ${res.url()}`);
  });

  await page.goto(
    `${appShellOrigin}/remote/chat/${encodeURIComponent(deviceId)}/antigravity/session/${encodeURIComponent(sid)}`,
    { waitUntil: "domcontentloaded" }
  );
  try {
    await page.waitForSelector('.md-file-link[data-file-path*="contract_v1.docx"]', { timeout: 6000 });
  } catch (err) {
    throw new Error(`failedReqs=${JSON.stringify(failedReqs)} consoleErrors=${JSON.stringify(consoleErrors)}`);
  }

  // 3. DOCX preview loads locally from Android appassets (zero remote viewer fetch) and renders tracked changes
  await page.locator('.md-file-link[data-file-path*="contract_v1.docx"]').click({ timeout: 10000 });
  await page.waitForSelector("#wb-doc-stage .wb-docx-shadow-host", { timeout: 15000 });
  await page.waitForSelector('[data-doc-action="toggle-changes"]', { timeout: 10000 });
  assert.ok(localViewerHits.includes("assets/viewers/docx-viewer.js"), `Expected local docx-viewer.js hit, got ${JSON.stringify(localViewerHits)}`);
  assert.equal(remoteViewerHits.includes("/assets/viewers/docx-viewer.js"), false);

  // 4. PDF preview loads locally (including same-origin pdf-worker.js) and renders 2 pages
  await page.locator('.md-file-link[data-file-path*="spec.pdf"]').click({ timeout: 10000 });
  await page.waitForFunction(() => {
    const canvases = document.querySelectorAll("#wb-doc-stage .wb-pdf-canvas");
    return canvases.length === 2 && canvases[0].width > 100 && canvases[0].height > 100;
  }, { timeout: 15000 });
  assert.ok(localViewerHits.includes("assets/viewers/pdf-viewer.js"));

  // 5. Missing local xlsx-viewer.js (404 on appassets) seamlessly falls back to remote host with CORS
  await page.locator('.md-file-link[data-file-path*="metrics.xlsx"]').click({ timeout: 10000 });
  await page.waitForSelector("#wb-doc-stage .wb-xlsx-table", { timeout: 15000 });
  const xlsxText = await page.locator("#wb-doc-stage .wb-xlsx-table").textContent();
  assert.ok(xlsxText?.includes("Summary Report"));
  assert.ok(
    remoteViewerHits.includes("/assets/viewers/xlsx-viewer.js"),
    `Expected fallback fetch to remote xlsx-viewer.js, got ${JSON.stringify(remoteViewerHits)}`
  );

  // 6. Corrupted DOCX hides #wb-doc-toolbar (no stuck "Loading...") and renders proper Android download attrs
  await page.evaluate((badPath) => {
    const template = document.querySelector('.md-file-link[data-file-path*="contract_v1.docx"]');
    const link = template ? template.cloneNode(true) : document.createElement("button");
    link.dataset.filePath = badPath;
    if (link.hasAttribute("href")) {
      link.setAttribute("href", `file:///${badPath.replace(/\\/g, "/")}`);
    }
    link.textContent = "broken.docx";
    link.id = "test-broken-docx-link";
    (template?.parentElement || document.body).appendChild(link);
    link.click();
  }, brokenDocxPath);
  await page.waitForSelector("#wb-doc-stage .wb-download-card", { timeout: 15000 });
  const errCardState = await page.evaluate(() => {
    const bar = document.getElementById("wb-doc-toolbar");
    const dl = document.querySelector("#wb-doc-stage .wb-download-card a[download]");
    return {
      toolbarHidden: Boolean(bar?.hidden),
      dlName: dl?.dataset?.downloadName || "",
      p2pAttr: dl?.dataset?.p2pFileDownload || "",
    };
  });
  assert.equal(errCardState.toolbarHidden, true, "Toolbar must hide when document preview fails");
  assert.equal(errCardState.dlName, "broken.docx");
  assert.equal(errCardState.p2pAttr, "1");

  // 7. P1 security regression: cross-origin HLS Bearer token stays scoped to allowedAuthOrigin
  const hlsReqHeaders = new Map();
  const thirdPartyOrigin = "https://thirdparty-cdn.invalid";
  const playlistUrl = `${origin}/api/ui/test-hls/playlist.m3u8`;
  const sameHostSegUrl = `${origin}/api/ui/test-hls/same-host-seg.ts`;
  const thirdPartyKeyUrl = `${thirdPartyOrigin}/leak-check/key.bin`;
  const thirdPartySegUrl = `${thirdPartyOrigin}/leak-check/seg0.ts`;
  const thirdPartyPlaylistUrl = `${thirdPartyOrigin}/ext/playlist.m3u8`;

  const tsPacket = Buffer.alloc(188, 0);
  tsPacket[0] = 0x47;
  const keyBytes = Buffer.alloc(16, 0xab);
  const playlistBody = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:0",
    `#EXT-X-KEY:METHOD=AES-128,URI="${thirdPartyKeyUrl}",IV=0x00000000000000000000000000000001`,
    "#EXTINF:1.0,",
    sameHostSegUrl,
    "#EXTINF:1.0,",
    thirdPartySegUrl,
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");

  const handleCorsPreflight = async (route, allowOriginVal) => {
    await route.fulfill({
      status: 204,
      headers: {
        "access-control-allow-origin": allowOriginVal,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, range",
      },
    });
  };

  await ctx.route(`${origin}/api/ui/test-hls/**`, async (route) => {
    const req = route.request();
    const u = req.url();
    if (req.method() === "OPTIONS") {
      await handleCorsPreflight(route, appShellOrigin);
      return;
    }
    hlsReqHeaders.set(u, await req.allHeaders());
    if (u === playlistUrl) {
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
          "access-control-allow-origin": appShellOrigin,
        },
        body: playlistBody,
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: {
        "content-type": "video/mp2t",
        "access-control-allow-origin": appShellOrigin,
      },
      body: tsPacket,
    });
  });

  await ctx.route(`${thirdPartyOrigin}/**`, async (route) => {
    const req = route.request();
    const u = req.url();
    if (req.method() === "OPTIONS") {
      await handleCorsPreflight(route, "*");
      return;
    }
    hlsReqHeaders.set(u, await req.allHeaders());
    if (u === thirdPartyPlaylistUrl) {
      await route.fulfill({
        status: 200,
        headers: {
          "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
          "access-control-allow-origin": "*",
        },
        body: "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-ENDLIST\n",
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: {
        "content-type": u.endsWith(".bin") ? "application/octet-stream" : "video/mp2t",
        "access-control-allow-origin": "*",
      },
      body: u.endsWith(".bin") ? keyBytes : tsPacket,
    });
  });

  await page.evaluate(
    async ({ plUrl, apiOrigin, tok }) => {
      const hlsMod = await import("/assets/viewers/hls-player.js");
      const video = document.createElement("video");
      video.id = "test-hls-scope-video";
      video.muted = true;
      document.body.appendChild(video);
      const handle = hlsMod.attachHlsPlayer(video, {
        url: plUrl,
        headers: { Authorization: `Bearer ${tok}` },
        authOrigin: apiOrigin,
      });
      window.__testHlsHandle = handle;
    },
    { plUrl: playlistUrl, apiOrigin: origin, tok: mobileToken }
  );

  // Wait for playlist, same-host segment, and third-party key/segment requests
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (
      hlsReqHeaders.has(playlistUrl) &&
      hlsReqHeaders.has(sameHostSegUrl) &&
      (hlsReqHeaders.has(thirdPartyKeyUrl) || hlsReqHeaders.has(thirdPartySegUrl))
    ) {
      break;
    }
    await page.waitForTimeout(100);
  }
  await page.evaluate(() => {
    window.__testHlsHandle?.destroy?.();
    delete window.__testHlsHandle;
    document.getElementById("test-hls-scope-video")?.remove();
  });

  assert.equal(
    hlsReqHeaders.get(playlistUrl)?.authorization,
    `Bearer ${mobileToken}`,
    `LocalMCP HLS playlist request must include Bearer token; got headers=${JSON.stringify(hlsReqHeaders.get(playlistUrl))}, all=${JSON.stringify([...hlsReqHeaders.entries()])}`
  );
  assert.equal(
    hlsReqHeaders.get(sameHostSegUrl)?.authorization,
    `Bearer ${mobileToken}`,
    "Same-host LocalMCP HLS segment request must include Bearer token"
  );
  assert.ok(
    hlsReqHeaders.has(thirdPartyKeyUrl) || hlsReqHeaders.has(thirdPartySegUrl),
    `Expected third-party HLS request to fire, recorded keys: ${JSON.stringify([...hlsReqHeaders.keys()])}`
  );
  if (hlsReqHeaders.has(thirdPartyKeyUrl)) {
    assert.equal(
      hlsReqHeaders.get(thirdPartyKeyUrl)?.authorization,
      undefined,
      "Third-party HLS EXT-X-KEY URL must NOT receive LocalMCP Authorization header"
    );
  }
  if (hlsReqHeaders.has(thirdPartySegUrl)) {
    assert.equal(
      hlsReqHeaders.get(thirdPartySegUrl)?.authorization,
      undefined,
      "Third-party HLS segment URL must NOT receive LocalMCP Authorization header"
    );
  }

  // Also verify media-preview.js never forwards auth headers to a third-party HLS playlist origin
  await page.evaluate(async (extPlUrl) => {
    const kit = await import("/assets/workspace-kit.js");
    const stage = document.createElement("div");
    stage.id = "test-ext-hls-stage";
    stage.dataset.mediaEngine = "hls";
    stage.dataset.mediaUrl = extPlUrl;
    const video = document.createElement("video");
    video.setAttribute("data-media-player", "video");
    stage.appendChild(video);
    document.body.appendChild(stage);
    await kit.mountWorkspaceMediaPlayer(stage, { kind: "video", mediaState: {} }, { wb: {} });
  }, thirdPartyPlaylistUrl);

  const extDeadline = Date.now() + 8000;
  while (Date.now() < extDeadline && !hlsReqHeaders.has(thirdPartyPlaylistUrl)) {
    await page.waitForTimeout(100);
  }
  await page.evaluate(async () => {
    const kit = await import("/assets/workspace-kit.js");
    kit.disposeWorkspaceMediaPlayer?.();
    document.getElementById("test-ext-hls-stage")?.remove();
  });

  assert.equal(hlsReqHeaders.has(thirdPartyPlaylistUrl), true, "Third-party playlist request should fire");
  assert.equal(
    hlsReqHeaders.get(thirdPartyPlaylistUrl)?.authorization,
    undefined,
    "media-preview.js must NOT pass Bearer Authorization header to non-LocalMCP HLS origin"
  );

  // Filter out the expected intentional 404 / synthetic HLS parse console noise
  const unexpectedErrors = consoleErrors.filter(
    (e) => !/404|Failed to load resource|media|hls|ERR_FAILED|CORS/i.test(e)
  );
  assert.deepEqual(unexpectedErrors, [], `Unexpected console/page errors: ${unexpectedErrors.join(" | ")}`);
});
