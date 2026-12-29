import "../src/core/require-node24.js";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const req = createRequire(import.meta.url);
const vitePath = req.resolve("vite", { paths: [root] });
const viteReq = createRequire(vitePath);
const esbuild = viteReq("esbuild");

const srcDir = path.join(root, "src", "ui", "viewers-src");
const outDir = path.join(root, "src", "ui", "public", "viewers");

const chartStubPlugin = {
  name: "lmcp-chart-stub",
  setup(build) {
    build.onResolve({ filter: /^chart\.js(?:\/auto)?$/ }, () => ({
      path: "chart-stub",
      namespace: "lmcp-stub",
    }));
    build.onLoad({ filter: /.*/, namespace: "lmcp-stub" }, () => ({
      contents: `
        class StubChart {
          constructor(ctx) {
            try {
              const c = ctx?.getContext ? ctx.getContext("2d") : ctx;
              if (c && typeof c.fillText === "function") {
                c.save();
                c.fillStyle = "#888";
                c.font = "14px sans-serif";
                c.fillText("[Chart]", 12, 24);
                c.restore();
              }
            } catch {}
          }
          destroy() {}
          update() {}
          resize() {}
        }
        StubChart.register = () => {};
        export default StubChart;
        export { StubChart as Chart };
      `,
      loader: "js",
    }));
  },
};

export async function buildUiViewers({ silent = false } = {}) {
  fs.mkdirSync(outDir, { recursive: true });

  const entries = [
    {
      name: "pdf-viewer.js",
      entry: path.join(srcDir, "pdf-viewer.js"),
      banner: "// Generated from src/ui/viewers-src/pdf-viewer.js (pdfjs-dist, Apache-2.0). Do not edit directly.",
      plugins: [],
    },
    {
      name: "docx-viewer.js",
      entry: path.join(srcDir, "docx-viewer.js"),
      banner: "// Generated from src/ui/viewers-src/docx-viewer.js (docx-preview + jszip, Apache-2.0 / MIT). Do not edit directly.",
      plugins: [],
    },
    {
      name: "xlsx-viewer.js",
      entry: path.join(srcDir, "xlsx-viewer.js"),
      banner: "// Generated from src/ui/viewers-src/xlsx-viewer.js (@e965/xlsx, Apache-2.0). Do not edit directly.",
      plugins: [],
    },
    {
      name: "pptx-viewer.js",
      entry: path.join(srcDir, "pptx-viewer.js"),
      banner: "// Generated from src/ui/viewers-src/pptx-viewer.js (pptxviewjs + jszip, MIT). Do not edit directly.",
      plugins: [chartStubPlugin],
    },
    {
      name: "zip-viewer.js",
      entry: path.join(srcDir, "zip-viewer.js"),
      banner: "// Generated from src/ui/viewers-src/zip-viewer.js (jszip, MIT). Do not edit directly.",
      plugins: [],
    },
    {
      name: "mpegts-player.js",
      entry: path.join(srcDir, "mpegts-player.js"),
      banner: "// Generated from src/ui/viewers-src/mpegts-player.js (mpegts.js, Apache-2.0). Do not edit directly.",
      plugins: [],
    },
    {
      name: "hls-player.js",
      entry: path.join(srcDir, "hls-player.js"),
      banner: "// Generated from src/ui/viewers-src/hls-player.js (hls.js, Apache-2.0). Do not edit directly.",
      plugins: [],
    },
  ];

  const stats = [];
  for (const item of entries) {
    const outfile = path.join(outDir, item.name);
    const result = await esbuild.build({
      entryPoints: [item.entry],
      outfile,
      bundle: true,
      format: "esm",
      platform: "browser",
      mainFields: ["browser", "module", "main"],
      target: ["es2022"],
      minify: true,
      legalComments: "none",
      metafile: true,
      plugins: item.plugins,
      define: {
        "process.env.NODE_ENV": '"production"',
        global: "globalThis",
      },
      banner: { js: item.banner },
    });
    const outBytes = Object.values(result.metafile.outputs)[0]?.bytes || 0;
    stats.push({ file: item.name, bytes: outBytes });
    if (!silent) {
      console.log(`Built ${path.relative(root, outfile)} (${(outBytes / 1024).toFixed(1)} KB)`);
    }
  }

  // Copy pdfjs-dist legacy worker directly as a standalone lazy asset
  const workerSrc = req.resolve("pdfjs-dist/legacy/build/pdf.worker.min.mjs", { paths: [root] });
  const workerOut = path.join(outDir, "pdf-worker.js");
  fs.copyFileSync(workerSrc, workerOut);
  const workerBytes = fs.statSync(workerOut).size;
  stats.push({ file: "pdf-worker.js", bytes: workerBytes });
  if (!silent) {
    console.log(`Copied ${path.relative(root, workerOut)} (${(workerBytes / 1024).toFixed(1)} KB)`);
  }

  return stats;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  await buildUiViewers();
}
