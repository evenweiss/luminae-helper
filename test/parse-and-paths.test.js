import { isolateHome } from "./skill-fixture.js";
import { fixtureSkills } from "./fixture.js";
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { discoverSkills, scanInstalledSkills } from "../src/lib/constants.js";

describe("parseSkillMeta (via discoverSkills)", () => {
  it("parses YAML frontmatter name field", () => {
    const identity = fixtureSkills.find(s => s.id === "identity");
    expect(identity.name).toBe("identity");
  });

  it("preserves metadata in the catalog and installed list after a Windows checkout", () => {
    const root = mkdtempSync(join(tmpdir(), "luminae-test-skills-"));
    isolateHome(root);
    const skillDir = () => join(root, "skills");
    const dir = join(skillDir(), "demo");
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"),
        "\uFEFF--- \r\nname: Display\r\ndescription: 中文描述\r\nmanaged-by: luminae-helper\r\n---\r\n");
      const expected = { name: "Display", description: "中文描述" };
      expect(discoverSkills(root)).toMatchObject([expected]);
      expect(scanInstalledSkills([{ id: "codex", skillDir }]).items).toMatchObject([expected]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("each skill has a name (from frontmatter or derived)", () => {
    for (const skill of fixtureSkills) {
      expect(skill.name).toBeTruthy();
      expect(skill.name.length).toBeGreaterThan(0);
    }
  });

  it("derives name from skillId when frontmatter has no name", () => {
    const root = mkdtempSync(join(tmpdir(), "luminae-test-skills-"));
    mkdirSync(join(root, "commands", "git-commit"), { recursive: true });
    writeFileSync(join(root, "commands", "git-commit", "SKILL.md"), "# git-commit\n\n> No frontmatter here\n");
    try {
      const found = discoverSkills(root).find(s => s.id === "git-commit");
      expect(found.name).toBe("Git Commit");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("frontmatter name wins over skillId derivation: git-push → git-push", () => {
    const gp = fixtureSkills.find(s => s.id === "git-push");
    expect(gp.name).toBe("git-push");
  });

  it("each skill has a description (from frontmatter or blockquote)", () => {
    for (const skill of fixtureSkills) {
      expect(skill.description).toBeTruthy();
    }
  });
});
