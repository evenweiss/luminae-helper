import { fixtureSkills } from "./fixture.js";
import { afterEach, describe, it, expect } from "vitest";
import { join } from "path";
import { tmpdir } from "os";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { TOOLS, detectInstalledTools } from "../src/lib/constants.js";
import { executeSkill, isolateHome } from "./skill-fixture.js";
import { commandExists } from "../src/utils/platform.js";

let home;
function withTempTarget(skill) {
  home = mkdtempSync(join(tmpdir(), "luminae-helper-test-"));
  isolateHome(home);
  const tool = TOOLS.find(t => t.id === "codex");
  return { skill, tool, destPath: join(tool.skillDir(), skill.id) };
}
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

describe("constants.js", () => {
  describe("TOOLS", () => {
    it("should have at least 1 tool", () => {
      expect(TOOLS.length).toBeGreaterThan(0);
    });

    it("each tool has required fields", () => {
      for (const tool of TOOLS) {
        expect(tool).toHaveProperty("id");
        expect(tool).toHaveProperty("name");
        expect(tool).toHaveProperty("command");
        expect(tool).toHaveProperty("commandDir");
        expect(tool).toHaveProperty("skillDir");
        expect(tool).toHaveProperty("installHint");
        expect(tool.commandDir || tool.skillDir).toBeTruthy();
      }
    });
  });

  describe("discoverSkills", () => {
    it("should find entries from bundled commands/ or skills/ directories", () => {
      expect(fixtureSkills.length).toBeGreaterThan(0);
      expect(fixtureSkills.map(s => s.id)).toEqual(expect.arrayContaining(["git-push", "identity"]));
    });

    it("each skill has id, name, description, installTargets", () => {
      for (const skill of fixtureSkills) {
        expect(skill).toHaveProperty("id");
        expect(skill).toHaveProperty("name");
        expect(skill).toHaveProperty("description");
        expect(skill).toHaveProperty("installTargets");
        expect(skill.installTargets.length).toBe(TOOLS.length);
      }
    });

    it("skill with YAML frontmatter should parse name and description", () => {
      const identity = fixtureSkills.find(s => s.id === "identity");
      expect(identity).toBeDefined();
      // frontmatter 中的 name 优先于 skillId 推导
      expect(identity.name).toBe("identity");
    });

    it("installTargets destPath should be a function returning a string", () => {
      for (const skill of fixtureSkills) {
        for (const target of skill.installTargets) {
          expect(typeof target.destPath).toBe("function");
          expect(typeof target.destPath()).toBe("string");
        }
      }
    });

    it("routes every source entry to Skill directories for all supported tools", () => {
      for (const skill of fixtureSkills) {
        for (const target of skill.installTargets) {
          const tool = TOOLS.find(t => t.id === target.toolId);
          expect(target.installMode).toBe("dir");
          expect(target.destPath()).toBe(join(tool.skillDir(), skill.id));
        }
      }
    });
  });

  describe("detectInstalledTools", () => {
    it("returns all tools with installed boolean", () => {
      const result = detectInstalledTools();
      expect(result.length).toBe(TOOLS.length);
      for (const tool of result) {
        expect(typeof tool.installed).toBe("boolean");
      }
    });
  });

});

// ── installer.js ──
describe("installer.js", () => {
  describe("skill install", () => {
    it("should install a skill in dir mode", async () => {
      const { skill, tool, destPath } = withTempTarget(fixtureSkills.find(s => s.id === "identity"));
      const result = await executeSkill(skill, tool);
      expect(result.success).toBe(true);
      expect(existsSync(destPath)).toBe(true);
    });

    it("should fail if skill source not found", async () => {
      const { skill, tool } = withTempTarget({ id: "nonexistent" });
      const result = await executeSkill(skill, tool);
      expect(result.success).toBe(false);
      expect(result.message).toContain("找不到 nonexistent 的技能源");
    });
  });

  describe("skill uninstall", () => {
    it("should uninstall a dir-mode skill after installing", async () => {
      const { skill, tool } = withTempTarget(fixtureSkills.find(s => s.id === "identity"));

      const installResult = await executeSkill(skill, tool);
      expect(installResult.success).toBe(true);

      const result = await executeSkill(skill, tool, "uninstall");
      expect(result.success).toBe(true);
    });

    it("should return failure if not installed", async () => {
      const { skill, tool } = withTempTarget(fixtureSkills.find(s => s.id === "git-push"));

      const result = await executeSkill(skill, tool, "uninstall");
      expect(result.success).toBe(false);
      expect(result.message).toContain("未安装");
    });
  });

  describe("install then verify content", () => {
    it("installed SKILL.md content includes source plus managed-by marker", async () => {
      const { skill, tool, destPath } = withTempTarget(fixtureSkills.find(s => s.id === "git-push"));

      await executeSkill(skill, tool);
      const srcPath = join(skill.sourceDir, "SKILL.md");

      const destContent = readFileSync(join(destPath, "SKILL.md"), "utf-8");
      const srcContent = readFileSync(srcPath, "utf-8");
      // 安装后的文件包含 managed-by 标识（注入进已有 frontmatter）
      expect(destContent).toContain("managed-by: luminae-helper");
      // 移除新增 metadata 后与源一致
      expect(destContent.replace("metadata:\n  managed-by: luminae-helper\n", "")).toBe(srcContent);
    });

    it("dir mode should copy all files from skill directory", async () => {
      const { skill, tool, destPath } = withTempTarget(fixtureSkills.find(s => s.id === "identity"));

      await executeSkill(skill, tool);
      expect(existsSync(join(destPath, "SKILL.md"))).toBe(true);
    });
  });
});

// ── platform.js ──
describe("platform.js", () => {
  describe("commandExists", () => {
    it("returns true for existing command (node)", () => {
      expect(commandExists("node")).toBe(true);
    });

    it("returns false for non-existent command", () => {
      expect(commandExists("definitely-not-a-real-command-xyz123")).toBe(false);
    });
  });
});
