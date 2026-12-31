import { expect, it, beforeEach, afterEach, vi } from "vitest";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, symlinkSync, rmSync, readFileSync } from "node:fs";
import { compareContent, choicesFor, planChange, planSkill } from "../src/lib/operation-plan.js";
import { dataDir, recordPath, targetKey } from "../src/lib/installation-record.js";
import { withManagedBy } from "../src/lib/managed-by.js";

let home, tool, dest, sourceDir, original;
const put = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
const plan = (options = {}) => planSkill({ tool, id: "demo", action: "install", skill: { sourceDir }, ...options });

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "helper-plans-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  tool = { id: "claude-code", skillDir: () => join(home, "skills"), commandDir: () => join(home, "commands") };
  dest = join(home, "skills/demo");
  sourceDir = join(home, "source");
  original = "---\r\nname: demo\r\n---\r\nbody\r\n";
  put(join(sourceDir, "SKILL.md"), original);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it.each([
  ["a", "a", "a", "A1"], ["a", "a", "c", "A2"], ["a", "b", "a", "A3"],
  ["a", "b", "b", "A4"], ["a", "b", "c", "A5"], [null, "b", "b", "A6"], [null, "b", "c", "A7"],
])("has a single decision for %s/%s/%s", (b, l, c, expected) => {
  expect(compareContent(b, l, c)).toBe(expected);
  const p = planChange({ action: "install", local: { fingerprint: l }, candidate: { fingerprint: c },
    baseline: b && { fingerprint: b }, after: ["register"] });
  expect(p.steps.includes("files")).toBe(["A2", "A3", "A5", "A7"].includes(expected));
  expect(p.risks.length > 0).toBe(["A3", "A5", "A7"].includes(expected));
  expect(p.steps.at(-1)).toBe("register");
});

it("compares the actual normalized output but counts extra user files and blocks links", () => {
  put(join(sourceDir, "README.md"), "excluded");
  put(join(dest, "SKILL.md"), withManagedBy(original));
  expect(plan()).toMatchObject({ decision: "A6", steps: [], risks: [] });
  put(join(dest, "README.md"), "mine");
  expect(plan()).toMatchObject({ decision: "A7", extras: ["README.md"] });
  symlinkSync(sourceDir, join(dest, "link"), "junction");
  expect(plan().blocked).toMatch(/链接/);
  expect(readFileSync(join(sourceDir, "SKILL.md"), "utf8")).toBe(original);
  expect(existsSync(dataDir())).toBe(false);
});

it("never writes or trusts unknown records and never interprets a foreign command as migration", () => {
  const initial = plan();
  const path = recordPath("baseline", initial.target);
  put(path, JSON.stringify({ format: 10, target: initial.target }));
  expect(plan().blocked).toMatch(/无法识别/);
  put(path, "{");
  expect(plan().blocked).toBeTruthy();
  expect(readFileSync(path, "utf8")).toBe("{");
  put(join(home, "commands/demo.md"), "mine");
  expect(plan().blocked).toMatch(/冲突/);
});

it("binds confirmation to both matching forms, actual scope, contents and risks", () => {
  put(join(dest, "SKILL.md"), withManagedBy(original));
  const removal = mode => plan({ action: "uninstall", mode });
  const single = choicesFor([removal("dir")])[0];
  put(join(home, "commands/demo.md"), withManagedBy(original));
  const both = () => choicesFor([removal("dir"), removal("file")]).map(c => c.token);
  const tokens = both();
  expect(new Set(tokens).size).toBe(3);
  expect(tokens).not.toContain(single.token);
  const migration = plan();
  expect(migration.steps).toEqual(["legacy"]);
  expect(migration.risks).toContain("迁移后删除旧命令");
  put(join(home, "commands/demo.md"), withManagedBy(original + "edit"));
  expect(both().every(t => !tokens.includes(t))).toBe(true);
  expect(plan().token).not.toBe(migration.token);
});

it("separates market scopes and keeps the same path locked across source changes", () => {
  const target = { mode: "market", toolId: "codex", id: "a", market: "demo", scope: "user" };
  expect(targetKey(target)).not.toBe(targetKey({ ...target, scope: "project" }));
  const file = { mode: "dir", path: dest };
  expect(targetKey(file)).toBe(targetKey({ ...file, source: "another" }));
  const p = planChange({ action: "install", local: { fingerprint: "b", version: "2.0.0" },
    candidate: { fingerprint: "c", version: "1.0.0" }, source: { identity: "new" },
    baseline: { fingerprint: "a", source: { identity: "old" } } });
  expect(p.risks).toEqual(["本地内容已修改", "来源变化", "可能降级"]);
});

it("invalidates identical previews across adapters when contents or a command change", async () => {
  const { skillJob } = await import("../src/lib/operation-plan.js");
  let available = true;
  const input = { tool, id: "demo", action: "install", skill: { sourceDir },
    snapshot: { commit: "abc", tag: "1.2.0" }, available: () => available };
  const job = skillJob(input);
  expect(job.plan.token).toBe(skillJob({ ...input, mode: "dir" }).plan.token);
  expect(job.plan.token).not.toBe(skillJob({ ...input, snapshot: { ...input.snapshot, commit: "def" } }).plan.token);
  put(join(sourceDir, "nested/other.md"), "changed");
  expect(job.refresh().token).not.toBe(job.plan.token);
  available = false;
  expect(job.refresh().blocked).toBeTruthy();
  expect(existsSync(dataDir())).toBe(false);
});

it("rechecks a preview after waiting for the lock and does not adopt a changed target", async () => {
  const { skillJob } = await import("../src/lib/operation-plan.js");
  const { executeJobs } = await import("../src/lib/executor.js");
  const { withTargetLocks } = await import("../src/lib/target-lock.js");
  const job = skillJob({ tool, id: "demo", action: "install", skill: { sourceDir } });
  let pending;
  await withTargetLocks([job], async () => {
    pending = executeJobs([job]);
    put(join(dest, "SKILL.md"), "foreign");
  });
  expect((await pending)[0].success).toBe(false);
  expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("foreign");
});

it("rejects a protected single-form plan if its sibling appeared while waiting", async () => {
  const { skillJob, confirmation } = await import("../src/lib/operation-plan.js");
  const { executeJobs } = await import("../src/lib/executor.js");
  const path = join(home, "commands/demo.md");
  put(path, withManagedBy(original));
  const job = skillJob({ tool, id: "demo", mode: "file", action: "uninstall" });
  const confirm = confirmation([job.plan]);
  put(join(dest, "SKILL.md"), withManagedBy(original));
  expect((await executeJobs([job], { confirm }))[0].success).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(existsSync(dest)).toBe(true);
});
