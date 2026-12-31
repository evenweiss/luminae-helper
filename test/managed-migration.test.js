import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { discoverSkills, discoverInstalledSkills } from "../src/lib/constants.js";
import { executeSkill, isolateHome } from "./skill-fixture.js";

const fm = header => `---\nname: demo\n${header}\n---\nbody\n`;
const unmanaged = [
  ["same name without marker", fm("description: user")],
  ["body example", fm("description: user") + "managed-by: luminae-helper\n"],
  ["comment", fm("# managed-by: luminae-helper")],
  ["description example", fm("description: |\n  managed-by: luminae-helper")],
  ["different owner", fm("managed-by: other-tool")],
  ["owner prefix", fm("managed-by: luminae-helper-foreign")],
  ["nested different owner", fm("metadata:\n  managed-by: other-tool")],
  ["conflicting owners", fm("managed-by: luminae-helper\nmetadata:\n  managed-by: other-tool")],
  ["reverse conflicting owners", fm("managed-by: other-tool\nmetadata:\n  managed-by: luminae-helper")],
  ["duplicate legacy key", fm("managed-by: luminae-helper\nmanaged-by: luminae-helper")],
  ["duplicate nested key", fm("metadata:\n  managed-by: luminae-helper\n  managed-by: other-tool")],
  ["invalid yaml", fm("managed-by: luminae-helper\nmetadata: [")],
  ["undefined alias", fm("managed-by: luminae-helper\nother: *missing")],
  ["forward alias", fm("managed-by: luminae-helper\nother: *later\nlater: &later value")],
  ["non-map metadata", fm("managed-by: luminae-helper\nmetadata: []")],
  ["nested example", fm('metadata:\n  note: "managed-by: luminae-helper"')],
];
const managed = [
  ["legacy", fm("managed-by: luminae-helper")],
  ["quoted legacy", fm('managed-by: "luminae-helper" # owner')],
  ["metadata", fm("metadata:\n  managed-by: luminae-helper")],
  ["flow metadata", fm('metadata: { managed-by: "luminae-helper", note: keep }')],
  ["matching old and new", fm("managed-by: luminae-helper\nmetadata:\n  managed-by: luminae-helper")],
  ["BOM and CRLF", "\uFEFF" + fm("managed-by: luminae-helper").replaceAll("\n", "\r\n")],
];

describe("managed Skill migration", () => {
  let root, dest, source, skill, tool;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "managed-migration-"));
    isolateHome(root);
    source = join(root, "source/skills/demo/SKILL.md");
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, fm("description: source\nmetadata:\n  note: keep"));
    [skill] = discoverSkills(join(root, "source"));
    tool = { id: "fixture", skillDir: () => join(root, "skills"), commandDir: () => join(root, "commands") };
    dest = join(tool.skillDir(), "demo");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const contentFile = dest => join(dest, "SKILL.md");
  function put(text) {
    const file = contentFile(dest);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    writeFileSync(join(dest, "user.txt"), "user sentinel");
  }

  it.each(unmanaged)("preserves %s during discovery/install/uninstall", async (_, text) => {
    put(text);
    expect(discoverInstalledSkills([tool])).toEqual([]);
    expect(readFileSync(contentFile(dest), "utf8")).toBe(text);
    expect((await executeSkill(skill, tool)).success).toBe(false);
    expect((await executeSkill(skill, tool, "uninstall")).success).toBe(false);
    expect(readFileSync(contentFile(dest), "utf8")).toBe(text);
    expect(readFileSync(join(dest, "user.txt"), "utf8")).toBe("user sentinel");
  });

  it.each(managed)("updates and removes %s without changing source", async (_, text) => {
    put(text);
    expect(discoverInstalledSkills([tool])).toHaveLength(1);
    expect(readFileSync(contentFile(dest), "utf8")).toBe(text);
    const sourceText = readFileSync(source, "utf8");
    expect((await executeSkill(skill, tool)).success).toBe(false);
    expect(readFileSync(contentFile(dest), "utf8")).toBe(text);
    expect(readFileSync(join(dest, "user.txt"), "utf8")).toBe("user sentinel");
    expect((await executeSkill(skill, tool, "install", true)).success).toBe(true);
    const updated = readFileSync(contentFile(dest), "utf8");
    const header = parse(updated.split("---\n")[1]);
    expect(header["managed-by"]).toBeUndefined();
    expect(header.metadata).toEqual({ note: "keep", "managed-by": "luminae-helper" });
    expect(updated.slice(updated.indexOf("\n---\n") + 5)).toBe("body\n");
    expect(readFileSync(source, "utf8")).toBe(sourceText);
    expect((await executeSkill(skill, tool)).success).toBe(true);
    expect(readFileSync(contentFile(dest), "utf8")).toBe(updated);
    expect((await executeSkill(discoverInstalledSkills([tool])[0], tool, "uninstall")).success).toBe(true);
    expect(existsSync(dest)).toBe(false);
  });

  it("normalizes legacy source on new install, preserving metadata/comments/body", async () => {
    const text = fm("# retained comment\nmanaged-by: luminae-helper\nmetadata: { note: keep }");
    writeFileSync(source, text);
    expect((await executeSkill(skill, tool)).success).toBe(true);
    const installed = readFileSync(contentFile(dest), "utf8");
    const header = parse(installed.split("---\n")[1]);
    expect(header["managed-by"]).toBeUndefined();
    expect(header.metadata).toEqual({ note: "keep", "managed-by": "luminae-helper" });
    expect(installed).toContain("# retained comment");
    expect(installed.slice(installed.indexOf("\n---\n") + 5)).toBe("body\n");
    expect(readFileSync(source, "utf8")).toBe(text);
  });

  it.each([false, true])("migrates anchored legacy source without breaking aliases (update=%s)", async update => {
    const text = fm("managed-by: &owner luminae-helper\nother: *owner\nmetadata: { note: keep }");
    writeFileSync(source, text);
    if (update) put(fm("managed-by: luminae-helper"));
    expect((await executeSkill(skill, tool, "install", update)).success).toBe(true);
    const installed = readFileSync(contentFile(dest), "utf8");
    const header = parse(installed.split("---\n")[1]);
    expect(header.other).toBe("luminae-helper");
    expect(header["managed-by"]).toBeUndefined();
    expect(header.metadata).toEqual({ note: "keep", "managed-by": "luminae-helper" });
    expect(readFileSync(source, "utf8")).toBe(text);
  });

  it("preserves references to an anchored legacy key during migration", async () => {
    writeFileSync(source, fm("&owner managed-by: luminae-helper\nother: *owner"));
    expect((await executeSkill(skill, tool)).success).toBe(true);
    const header = parse(readFileSync(contentFile(dest), "utf8").split("---\n")[1]);
    expect(header.other).toBe("managed-by");
    expect(header.metadata["managed-by"]).toBe("luminae-helper");
  });

  it.each([fm("metadata: ["), fm("managed-by: other-tool"), fm("managed-by: luminae-helper\nmetadata: { managed-by: other-tool }")])("invalid/conflicting source preserves existing managed target", async text => {
    const original = fm("managed-by: luminae-helper");
    put(original);
    writeFileSync(source, text);
    expect((await executeSkill(skill, tool)).success).toBe(false);
    expect(readFileSync(contentFile(dest), "utf8")).toBe(original);
    expect(readFileSync(join(dest, "user.txt"), "utf8")).toBe("user sentinel");
  });

  it.each([false, true])("preserves foreign symbolic links (dangling=%s)", async dangling => {
    const outside = join(root, "outside");
    const outsideFile = join(outside, "SKILL.md");
    if (!dangling) {
      mkdirSync(dirname(outsideFile), { recursive: true });
      writeFileSync(outsideFile, fm("managed-by: luminae-helper"));
    }
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(outside, dest);
    expect(discoverInstalledSkills([tool])).toEqual([]);
    expect((await executeSkill(skill, tool)).success).toBe(false);
    expect((await executeSkill(skill, tool, "uninstall")).success).toBe(false);
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    if (!dangling) expect(readFileSync(outsideFile, "utf8")).toBe(fm("managed-by: luminae-helper"));
  });

  it("preserves directory with a linked SKILL.md", async () => {
    const outside = join(root, "outside.md");
    writeFileSync(outside, fm("managed-by: luminae-helper"));
    mkdirSync(dest, { recursive: true });
    symlinkSync(outside, join(dest, "SKILL.md"));
    expect(discoverInstalledSkills([tool])).toEqual([]);
    expect((await executeSkill(skill, tool)).success).toBe(false);
    expect((await executeSkill(skill, tool, "uninstall")).success).toBe(false);
    expect(lstatSync(join(dest, "SKILL.md")).isSymbolicLink()).toBe(true);
  });

  it("does not delete pre-existing adjacent staging or backup content", async () => {
    for (const suffix of [".__tmp__", ".__bak__"]) {
      mkdirSync(dest + suffix, { recursive: true });
      writeFileSync(join(dest + suffix, "mine.txt"), "keep adjacent");
    }
    expect((await executeSkill(skill, tool)).success).toBe(true);
    expect((await executeSkill(skill, tool)).success).toBe(true);
    for (const suffix of [".__tmp__", ".__bak__"]) expect(readFileSync(join(dest + suffix, "mine.txt"), "utf8")).toBe("keep adjacent");
  });
});


describe("legacy command discovery and uninstall", () => {
  let root, tool, command;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "legacy-uninstall-"));
    isolateHome(root);
    tool = { id: "fixture", commandDir: () => root };
    command = join(root, "demo.md");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each(managed)("removes %s from the old layout", async (_, text) => {
    writeFileSync(command, text);
    const [entry] = discoverInstalledSkills([tool]);
    expect(entry.legacyCommand).toBe(true);
    expect((await executeSkill(entry, tool, "uninstall")).success).toBe(false);
    expect(readFileSync(command, "utf8")).toBe(text);
    expect((await executeSkill(entry, tool, "uninstall", true)).success).toBe(true);
    expect(existsSync(command)).toBe(false);
  });

  it.each(unmanaged)("does not claim %s in the old layout", (_, text) => {
    writeFileSync(command, text);
    expect(discoverInstalledSkills([tool])).toEqual([]);
    expect(readFileSync(command, "utf8")).toBe(text);
  });
});
