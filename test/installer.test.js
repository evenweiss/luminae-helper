import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSkills, TOOLS } from "../src/lib/constants.js";
import { executeSkill, isolateHome } from "./skill-fixture.js";

let root, home, skill, destDir;
const tool = TOOLS.find(t => t.id === "claude-code");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "luminae-installer-"));
  home = join(root, "home");
  isolateHome(home);
  const pkg = join(root, "pkg");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(pkg, "skills", "demo-skill"), { recursive: true });
  writeFileSync(join(pkg, "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: 测试用\n---\nbody\n");
  writeFileSync(join(root, "outside.txt"), "SECRET-OUTSIDE\n");
  symlinkSync(join(root, "outside.txt"), join(pkg, "skills", "demo-skill", "leak.md"));
  [skill] = discoverSkills(pkg);
  destDir = join(home, ".claude", "skills", "demo-skill");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("installer 目标目录守卫", () => {
  it("测试环境自检：目标落在临时 HOME 内", () => {
    expect(skill).toBeTruthy();
    expect(join(tool.skillDir(), skill.id)).toBe(destDir);
  });

  it("非本工具安装的同名目录：跳过且不破坏原内容", async () => {
    mkdirSync(destDir, { recursive: true });
    writeFileSync(join(destDir, "SKILL.md"), "---\nname: demo-skill\n---\n用户自己写的\n");
    writeFileSync(join(destDir, "mine.txt"), "keep me\n");

    const res = await executeSkill(skill, tool);
    expect(res.success).toBe(false);
    expect(res.attempts).toBe(0);
    expect(readFileSync(join(destDir, "SKILL.md"), "utf-8")).toContain("用户自己写的");
    expect(existsSync(join(destDir, "mine.txt"))).toBe(true);
  });

  it("干净目标：安装成功，注入 managed-by，软链不被复制", async () => {
    const res = await executeSkill(skill, tool);
    expect(res.success).toBe(true);
    expect(readFileSync(join(destDir, "SKILL.md"), "utf-8")).toContain("managed-by: luminae-helper");
    expect(existsSync(join(destDir, "leak.md"))).toBe(false);
  });

  it("已由本工具安装：允许覆盖升级", async () => {
    expect((await executeSkill(skill, tool)).success).toBe(true);
    writeFileSync(join(skill.sourceDir, "SKILL.md"), "---\nname: demo-skill\n---\nupdated\n");
    const res = await executeSkill(skill, tool);
    expect(res.success).toBe(true);
    expect(readFileSync(join(destDir, "SKILL.md"), "utf-8")).toContain("managed-by: luminae-helper");
    expect(readFileSync(join(destDir, "SKILL.md"), "utf-8")).toContain("updated");
  });

  it("卸载：删掉本工具安装的目录", async () => {
    expect((await executeSkill(skill, tool)).success).toBe(true);
    const res = await executeSkill(skill, tool, "uninstall");
    expect(res.success).toBe(true);
    expect(existsSync(destDir)).toBe(false);
  });
});
