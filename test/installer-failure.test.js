import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const fault = vi.hoisted(() => ({ action: null, dest: null, backup: null, hits: 0, publishes: 0, legacy: null }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal();
  return {
    ...fs,
    renameSync: (src, dest) => {
      if (src === fault.dest) fault.backup = dest;
      if (fault.action === "changed-removed" && src === fault.dest ||
          fault.action === "changed-moved-command" && src === fault.legacy) {
        fs.renameSync(src, dest);
        fault.backup = dest;
        fs.appendFileSync(src === fault.legacy ? dest : join(dest, "mine.txt"), "late edit");
        return;
      }
      if (fault.action === "changed-backup" && dest === fault.dest && fault.backup) {
        fs.appendFileSync(join(fault.backup, "mine.txt"), "late edit");
      }
      const publishing = dest === fault.dest && src !== fault.backup;
      if (publishing) fault.publishes++;
      if (fault.action === "legacy" && src === fault.legacy) {
        fault.hits++;
        throw new Error("injected cleanup failure");
      }
      if (fault.action === "changed-legacy" && publishing) {
        fs.renameSync(src, dest);
        fs.writeFileSync(fault.legacy, "user edit");
        fault.hits++;
        return;
      }
      if (fault.action === "publish-timeout" && publishing) {
        fs.renameSync(src, dest);
        fault.hits++;
        throw Object.assign(new Error("simulated timeout after publishing"), { code: "ETIMEDOUT" });
      }
      if ((fault.action === "publish" && publishing) || (fault.action === "backup" && src === fault.dest)) {
        fault.hits++;
        throw new Error("injected rename failure");
      }
      return fs.renameSync(src, dest);
    },
    writeFileSync: (file, ...args) => {
      if (fault.action === "mixed" && file.endsWith("SKILL.md")) {
        const id = args[0].toString().split("\n").at(-1);
        const count = (fault.counts[id] ?? 0) + 1;
        fault.counts[id] = count;
        if (id === "c" || (["b", "d"].includes(id) && count === 1)) {
          throw Object.assign(new Error("temporary"), { code: "EBUSY" });
        }
        if (id === "d" || id === "e") throw Object.assign(new Error("permanent"), { code: "EACCES" });
      }
      if (file.endsWith("SKILL.md") && (fault.action === "retry-all" ||
        (fault.action === "retry" && !fault.hits))) {
        fault.hits++;
        throw Object.assign(new Error("simulated locked file"), { code: "EBUSY" });
      }
      if (fault.action === "stamp" && file.endsWith("SKILL.md")) {
        fault.hits++;
        throw new Error("injected write failure");
      }
      return fs.writeFileSync(file, ...args);
    },
  };
});
const { discoverSkills } = await import("../src/lib/constants.js");
const { skillJob } = await import("../src/lib/operation-plan.js");
const { executeJobs } = await import("../src/lib/executor.js");
const { executeSkill, isolateHome } = await import("./skill-fixture.js");

describe("failed update preserves owned Skill and legacy command", () => {
  let root, dest, file, legacy, skill, tool;
  const original = "---\nname: demo\nmanaged-by: luminae-helper\n---\nold body\n";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "installer-failure-"));
    isolateHome(root);
    const source = join(root, "source/skills/demo");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "SKILL.md"), "---\nname: demo\n---\nnew body\n");
    [skill] = discoverSkills(join(root, "source"));
    dest = join(root, "target/demo");
    file = join(dest, "SKILL.md");
    legacy = join(root, "commands/demo.md");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, original);
    writeFileSync(join(dest, "mine.txt"), "old sentinel");
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, original);
    tool = { id: "fault-test", commandDir: () => dirname(legacy), skillDir: () => dirname(dest) };
    fault.hits = 0;
    fault.backup = null;
    fault.dest = dest;
    fault.legacy = legacy;
    fault.publishes = 0;
  });
  afterEach(() => { fault.action = null; fault.dest = null; rmSync(root, { recursive: true, force: true }); });

  it("retries only temporary failures and preserves final outcomes in a mixed batch", async () => {
    const jobs = ["a", "b", "c", "d", "e"].map(id => {
      const sourceDir = join(root, "mix", id);
      mkdirSync(sourceDir, { recursive: true });
      writeFileSync(join(sourceDir, "SKILL.md"), "---\nname: " + id + "\n---\n" + id);
      return skillJob({ tool, id, action: "install", skill: { id, sourceDir } });
    });
    fault.action = "mixed";
    fault.counts = {};
    const results = await executeJobs(jobs);
    expect(fault.counts).toEqual({ a: 1, b: 2, c: 3, d: 2, e: 1 });
    expect(results.map(row => [row.target.id, row.status, row.attempts])).toEqual([
      ["a", "success", 1], ["b", "success", 2], ["c", "failed", 3], ["d", "failed", 2], ["e", "failed", 1],
    ]);
    expect(readdirSync(tool.skillDir()).sort()).toEqual(["a", "b", "demo"]);
  });

  it.each(["changed-removed", "changed-moved-command", "changed-backup"])(
    "never cleans a quarantined original that changed after rename (%s)", async action => {
      fault.action = action;
      const mode = action === "changed-removed" ? "uninstall" : "install";
      const first = await executeSkill(skill, tool, mode, true);
      expect(first.status).toBe("unknown");
      const updated = action === "changed-moved-command" ? fault.backup : join(fault.backup, "mine.txt");
      expect(readFileSync(updated, "utf8")).toContain("late edit");
      fault.action = null;
      expect((await executeSkill(skill, tool, mode)).success).toBe(false);
      expect(readFileSync(updated, "utf8")).toContain("late edit");
    },
  );

  it.each(["stamp", "backup", "publish"])("preserves old bytes and files when %s fails", async action => {
    fault.action = action;
    expect((await executeSkill(skill, tool, "install", true)).success).toBe(false);
    expect(fault.hits).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(readFileSync(join(dest, "mine.txt"), "utf8")).toBe("old sentinel");
    expect(readFileSync(legacy, "utf8")).toBe(original);
    expect(readdirSync(dirname(dest))).toEqual(["demo"]);
  });

  it.each([["retry", 2, true], ["retry-all", 3, false], ["publish-timeout", 1, true]])(
    "checks effects before retrying %s",
    async (action, attempts, expected) => {
      fault.action = action;
      const result = await executeSkill(skill, tool, "install", true);
      expect(result.success).toBe(expected);
      expect(result.attempts).toBe(attempts);
      expect(fault.hits).toBe(action === "retry-all" ? 3 : 1);
      expect(fault.publishes).toBe(expected ? 1 : 0);
      expect(readFileSync(file, "utf8")).toContain(expected ? "new body" : "old body");
    },
  );

  it("preserves a concurrent edit to the legacy file between publishing and removing it", async () => {
    fault.action = "changed-legacy";
    const result = await executeSkill(skill, tool, "install", true);
    expect(result.status).toBe("partial");
    expect(fault.hits).toBe(1);
    expect(readFileSync(file, "utf8")).toContain("new body");
    expect(readFileSync(legacy, "utf8")).toBe("user edit");
    fault.action = null;
    expect((await executeSkill(skill, tool)).success).toBe(false);
    expect(fault.publishes).toBe(1);
    expect(readFileSync(legacy, "utf8")).toBe("user edit");
  });

  it("resumes legacy cleanup after partial migration without publishing the new skill twice", async () => {
    fault.action = "legacy";
    const result = await executeSkill(skill, tool, "install", true);
    expect(result.status).toBe("partial");
    expect(fault.hits).toBe(1);
    expect(readFileSync(file, "utf8")).toContain("new body");
    expect(readFileSync(legacy, "utf8")).toBe(original);
    fault.action = null;
    expect((await executeSkill(skill, tool)).success).toBe(true);
    expect(fault.publishes).toBe(1);
    expect(readdirSync(dirname(legacy))).toEqual([]);
  });
});
