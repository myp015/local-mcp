import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILTIN_SKILL_PACKS,
  installSkillPack,
  listSkillPacks,
  uninstallSkillPack,
} from "../../src/core/skill-packs.js";
import { createToolRegistry } from "../../src/tools/registry.js";

const EXPECTED_LOCALES = ["zh", "zh-Hant", "en", "ja", "es", "ko", "fr", "de", "pt"];

test("cloud-continuity pack is opt-in, disabled by default, client-neutral, and covers all 9 locales", () => {
  const pack = BUILTIN_SKILL_PACKS.find((p) => p.id === "cloud-continuity");
  assert.ok(pack, "cloud-continuity pack must be registered in BUILTIN_SKILL_PACKS");
  assert.equal(pack.skillName, "localmcp-cloud-continuity");
  assert.deepEqual(pack.platforms, ["win32", "darwin", "linux"]);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-cc-pack-"));
  try {
    const primarySkillDir = path.join(tmpHome, ".agents", "skills");
    const listed = listSkillPacks({ primarySkillDir, homedir: tmpHome, locale: "en", enabledPackIds: [] });
    const entry = listed.find((p) => p.id === "cloud-continuity");
    assert.ok(entry, "pack must appear in listSkillPacks");
    assert.equal(entry.installed, false, "pack must not be installed by default");
    assert.equal(entry.enabled, false, "pack must be disabled by default (opt-in)");

    for (const locale of EXPECTED_LOCALES) {
      assert.ok(pack.i18n[locale]?.title, `missing title for ${locale}`);
      assert.ok(pack.i18n[locale]?.summary, `missing summary for ${locale}`);
      const files = pack.buildFiles(locale);
      const md = files["SKILL.md"];
      assert.ok(md && md.includes("name: localmcp-cloud-continuity"), `invalid SKILL.md for ${locale}`);
      assert.ok(md.includes(".mcp-artifacts/relay-checkpoint.md"), `isolated checkpoint path missing for ${locale}`);
      assert.ok(!md.includes("gemini_bootstrap"), `vendor tool name leaked in ${locale}`);
      assert.ok(!md.includes("GEMINI_AUTO_RECONNECT"), `vendor env var leaked in ${locale}`);
      assert.ok(!md.includes("GEMINI_CHECKPOINT_RELAY"), `vendor env var leaked in ${locale}`);
      assert.ok(md.includes("ALLOW_WRITES=0"), `write-guard awareness missing in ${locale}`);
    }

    const installed = installSkillPack("cloud-continuity", { primarySkillDir, homedir: tmpHome, locale: "zh" });
    assert.equal(installed.ok, true);
    assert.ok(fs.existsSync(path.join(primarySkillDir, "localmcp-cloud-continuity", "SKILL.md")));

    const removed = uninstallSkillPack("cloud-continuity", { primarySkillDir, homedir: tmpHome });
    assert.equal(removed.ok, true);
    assert.ok(!fs.existsSync(path.join(primarySkillDir, "localmcp-cloud-continuity")));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("core tools/list remains unchanged with no vendor-specific bootstrap tool", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const registry = createToolRegistry({
      config: {
        state: {
          platform,
          permissions: {
            ALLOW_READ: true,
            ALLOW_WRITES: true,
            ALLOW_WRITE: true,
            ALLOW_SHELL: true,
            ALLOW_EXEC: true,
            ALLOW_GUI: true,
            ALLOW_SCREEN: true,
            ALLOW_SCREENSHOT: true,
            ALLOW_OPEN: true,
            ALLOW_AGENT: true,
            ALLOW_AGENTS: true,
            ALLOW_APPLESCRIPT: true,
            ALLOW_BRIDGE: true,
          },
          allowedRoots: [],
        },
      },
      agentHub: {},
      getExternalBotAdapter: async () => null,
    });
    const descriptorNames = registry.descriptorsFor({ kind: "secret-key" }).map((t) => t.name);
    const toolNames = registry.tools.map((t) => t.name);
    assert.ok(descriptorNames.length > 0, `${platform}: descriptorsFor(secret-key) must be non-empty`);
    assert.ok(toolNames.length > 0, `${platform}: registry.tools must be non-empty`);
    assert.ok(!descriptorNames.includes("gemini_bootstrap"), `${platform}: gemini_bootstrap must not be added to descriptorsFor`);
    assert.ok(!toolNames.includes("gemini_bootstrap"), `${platform}: gemini_bootstrap must not be added to registry.tools`);
  }
});
