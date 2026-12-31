import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverSkills, TOOLS, discoverInstalledSkills } from "../src/lib/constants.js";
import { executeSkill, isolateHome } from "./skill-fixture.js";

let root;
const tool = TOOLS.find(t => t.id === "codex");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "source-integration-"));
  isolateHome(join(root, "home"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function source(name, text) {
  const dir = join(root, name);
  mkdirSync(join(dir, "skills", "demo"), { recursive: true });
  writeFileSync(join(dir, "skills/demo/SKILL.md"), `---\nname: demo\ndescription: test\n---\n${text}`);
  return discoverSkills(dir)[0];
}

describe("runtime source integration", () => {
  it("refreshes discovery and copy source together", async () => {
    const first = source("first", "old");
    const second = source("second", "new");
    expect((await executeSkill(first, tool)).success).toBe(true);
    expect((await executeSkill(second, tool)).success).toBe(true);
    expect(readFileSync(join(tool.skillDir(), "demo/SKILL.md"), "utf8")).toContain("new");
  });
  it("discovers and uninstalls managed content offline after all sources disappear, preserving user files and links", async () => {
    expect((await executeSkill(source("only", "body"), tool)).success).toBe(true);
    mkdirSync(join(tool.skillDir(), "user"));
    writeFileSync(join(tool.skillDir(), "user/SKILL.md"), "user content");
    symlinkSync(join(tool.skillDir(), "demo"), join(tool.skillDir(), "linked"));
    rmSync(join(root, "only"), { recursive: true });
    const found = discoverInstalledSkills([tool]);
    expect(found.map(s => s.name)).toEqual(["demo"]);
    expect((await executeSkill(found[0], tool, "uninstall")).success).toBe(true);
    expect(existsSync(join(tool.skillDir(), "demo"))).toBe(false);
    expect(readFileSync(join(tool.skillDir(), "user/SKILL.md"), "utf8")).toBe("user content");
  });
});
