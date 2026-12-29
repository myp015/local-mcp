import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GO_BUILD_FLAGS = ["-trimpath", "-ldflags=-s -w"];

export const PINNED_SIDECAR_ASSETS = Object.freeze({
  cloudflared: Object.freeze({
    version: "2026.11.2",
    arch: "arm64",
    url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-arm64",
    sha256: "04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281",
    soName: "libcloudflared.so",
  }),
  frpc: Object.freeze({
    version: "0.72.0",
    arch: "arm64",
    url: "https://github.com/fatedier/frp/releases/download/v0.72.0/frp_0.72.0_linux_arm64.tar.gz",
    sha256: "02180b857480302fd934e9ddbd50fe2f73229f99062f88756abc6de9df5e95cf",
    archiveMember: "frp_0.72.0_linux_arm64/frpc",
    soName: "libfrpc.so",
  }),
});

export function computeSha256Hex(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex").toLowerCase();
}

export function verifySha256OrThrow(filePath, expectedHex, label) {
  const actual = computeSha256Hex(filePath);
  const expected = String(expectedHex || "").trim().toLowerCase();
  if (!expected || actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expected || "(empty)"}, got ${actual}`);
  }
  return actual;
}

function collectFilesSorted(rootDir, relPrefix = "", out = []) {
  const dir = relPrefix ? path.join(rootDir, relPrefix) : rootDir;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.name === ".git" || ent.name === "node_modules") continue;
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      collectFilesSorted(rootDir, rel, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export function resolveGoVersionString() {
  try {
    return execFileSync("go", ["version"], { encoding: "utf8", windowsHide: true }).trim();
  } catch {
    return "unknown";
  }
}

export function computeGoModuleSourceDigest(srcDir, { goarch = "arm64", goVersion = "" } = {}) {
  const hash = createHash("sha256");
  hash.update(`goarch=${goarch}\nflags=${GO_BUILD_FLAGS.join(" ")}\ngoversion=${goVersion || "unknown"}\n`);
  const relFiles = collectFilesSorted(srcDir);
  for (const rel of relFiles) {
    const abs = path.join(srcDir, rel);
    const data = readFileSync(abs);
    hash.update(`file:${rel}:${data.length}\n`);
    hash.update(data);
    hash.update("\n");
  }
  return hash.digest("hex");
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { ...opts, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || stdout || err.message || err).trim();
        reject(new Error(`${cmd} ${args.join(" ")} failed: ${msg}`));
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
    if (opts.streamOutput) {
      child.stdout?.pipe(process.stdout);
      child.stderr?.pipe(process.stderr);
    }
  });
}

async function downloadFile(url, outFile) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) for ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync(outFile, buf);
}

async function buildGoAndroidBinary({
  srcDir,
  outFile,
  soName,
  compiledCacheDir,
  goarch = "arm64",
  goVersion = "",
  buildImpl = null,
}) {
  const sourceDigest = computeGoModuleSourceDigest(srcDir, { goarch, goVersion }).slice(0, 24);
  const cachePrefix = `${soName.replace(/\.so$/i, "")}-${goarch}-`;
  const cachedSo = path.join(compiledCacheDir, `${cachePrefix}${sourceDigest}.so`);
  const cachedSha = `${cachedSo}.sha256`;

  if (existsSync(cachedSo) && existsSync(cachedSha)) {
    const expectedSha = readFileSync(cachedSha, "utf8").trim().toLowerCase();
    const actualSha = computeSha256Hex(cachedSo);
    if (expectedSha && actualSha === expectedSha) {
      copyFileSync(cachedSo, outFile);
      chmodSync(outFile, 0o755);
      console.log(`[android-sidecars] Cache hit for ${soName} (src=${sourceDigest}, sha256=${actualSha.slice(0, 12)})`);
      return { name: soName, sha256: actualSha, cached: true };
    }
  }

  console.log(`[android-sidecars] Building ${soName} (GOOS=android GOARCH=${goarch}, src=${sourceDigest})...`);
  if (typeof buildImpl === "function") {
    await buildImpl({ srcDir, outFile, goarch });
  } else {
    await execFileAsync("go", ["build", ...GO_BUILD_FLAGS, "-o", outFile, "."], {
      cwd: srcDir,
      windowsHide: true,
      streamOutput: true,
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: "android",
        GOARCH: goarch,
      },
    });
  }
  chmodSync(outFile, 0o755);
  const sha = computeSha256Hex(outFile);

  // Persist verified compiled binary into dist-android-sidecars and prune stale digests for this sidecar.
  mkdirSync(compiledCacheDir, { recursive: true });
  for (const ent of readdirSync(compiledCacheDir)) {
    if (ent.startsWith(cachePrefix) && ent !== path.basename(cachedSo) && ent !== path.basename(cachedSha)) {
      rmSync(path.join(compiledCacheDir, ent), { force: true });
    }
  }
  copyFileSync(outFile, cachedSo);
  writeFileSync(cachedSha, `${sha}\n`, "utf8");
  return { name: soName, sha256: sha, cached: false };
}

export async function buildAndroidNodeSidecars({
  rootDir = REPO_ROOT,
  goarch = "arm64",
  abi = "arm64-v8a",
  includeTsfunnel = true,
  includeCloudflared = true,
  includeFrpc = true,
  goVersion = resolveGoVersionString(),
  buildGoImpl = null,
} = {}) {
  const cacheDir = path.join(rootDir, "dist-android-sidecars");
  const compiledCacheDir = path.join(cacheDir, `compiled-${abi}`);
  const jniDir = path.join(rootDir, "android", "app", "src", "main", "jniLibs", abi);
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(compiledCacheDir, { recursive: true });
  mkdirSync(jniDir, { recursive: true });

  const tasks = [];

  tasks.push(
    buildGoAndroidBinary({
      srcDir: path.join(rootDir, "tools", "mobile-node"),
      outFile: path.join(jniDir, "liblocalmcp-node.so"),
      soName: "liblocalmcp-node.so",
      compiledCacheDir,
      goarch,
      goVersion,
      buildImpl: buildGoImpl,
    })
  );

  if (includeTsfunnel) {
    tasks.push(
      buildGoAndroidBinary({
        srcDir: path.join(rootDir, "tools", "tsfunnel"),
        outFile: path.join(jniDir, "libtsfunnel.so"),
        soName: "libtsfunnel.so",
        compiledCacheDir,
        goarch,
        goVersion,
        buildImpl: buildGoImpl,
      })
    );
  }

  if (includeCloudflared) {
    tasks.push(
      (async () => {
        const cf = PINNED_SIDECAR_ASSETS.cloudflared;
        const cfCache = path.join(cacheDir, `cloudflared-${cf.version}-linux-${cf.arch}`);
        if (!existsSync(cfCache) || computeSha256Hex(cfCache) !== cf.sha256) {
          await downloadFile(cf.url, cfCache);
        }
        const sha = verifySha256OrThrow(cfCache, cf.sha256, `cloudflared ${cf.version}`);
        const cfOut = path.join(jniDir, cf.soName);
        copyFileSync(cfCache, cfOut);
        chmodSync(cfOut, 0o755);
        return { name: cf.soName, version: cf.version, sha256: sha };
      })()
    );
  }

  if (includeFrpc) {
    tasks.push(
      (async () => {
        const frp = PINNED_SIDECAR_ASSETS.frpc;
        const tgzCache = path.join(cacheDir, `frp_${frp.version}_linux_${frp.arch}.tar.gz`);
        if (!existsSync(tgzCache) || computeSha256Hex(tgzCache) !== frp.sha256) {
          await downloadFile(frp.url, tgzCache);
        }
        const sha = verifySha256OrThrow(tgzCache, frp.sha256, `frp ${frp.version}`);
        const tmpDir = path.join(cacheDir, `frp-extract-tmp-${process.pid}`);
        rmSync(tmpDir, { recursive: true, force: true });
        mkdirSync(tmpDir, { recursive: true });
        try {
          await execFileAsync("tar", ["-xzf", tgzCache, "-C", tmpDir, frp.archiveMember], { windowsHide: true });
          const frpOut = path.join(jniDir, frp.soName);
          copyFileSync(path.join(tmpDir, frp.archiveMember), frpOut);
          chmodSync(frpOut, 0o755);
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
        return { name: frp.soName, version: frp.version, sha256: sha };
      })()
    );
  }

  const built = await Promise.all(tasks);
  const manifestPath = path.join(cacheDir, `sidecars-${abi}.json`);
  writeFileSync(manifestPath, `${JSON.stringify({ abi, goarch, built }, null, 2)}\n`, "utf8");
  return { jniDir, manifestPath, built };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  buildAndroidNodeSidecars({
    includeTsfunnel: !args.has("--no-tsfunnel"),
    includeCloudflared: !args.has("--no-cloudflared"),
    includeFrpc: !args.has("--no-frpc"),
  })
    .then((res) => {
      console.log(`[android-sidecars] Ready in ${res.jniDir}:`);
      for (const item of res.built) {
        console.log(`  - ${item.name} sha256=${item.sha256}`);
      }
    })
    .catch((err) => {
      console.error(`[android-sidecars] Failed: ${err.message}`);
      process.exit(1);
    });
}
