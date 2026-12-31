import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const fixture = vi.hoisted(() => ({ home: "", refresh: vi.fn(), release: vi.fn(), commandExists: vi.fn(), cleanupFaults: 0, moves: 0 }));
vi.mock("node:fs", async original => {
  const fs = await original();
  return {
    ...fs,
    renameSync(from, to) {
      if (to.endsWith("/removed") || to.endsWith("\\removed")) fixture.moves++;
      return fs.renameSync(from, to);
    },
    rmSync(path, options) {
      if (fixture.cleanupFaults && options?.recursive && /[/\\]work[/\\][a-f0-9-]{36}$/.test(path)) {
        fixture.cleanupFaults--;
        throw new Error("injected cleanup failure");
      }
      return fs.rmSync(path, options);
    },
  };
});
vi.mock("os", async original => ({ ...await original(), homedir: () => fixture.home }));
vi.mock("../src/lib/public-source.js", () => ({ refreshPublicSource: fixture.refresh }));
vi.mock("../src/utils/platform.js", () => ({ commandExists: fixture.commandExists }));
const { runCli } = await import("../src/index.js");
const { discoverInstalledSkills } = await import("../src/lib/constants.js");

let root, source, oldCommand, installed;
const managed = "---\nname: git-push\nmanaged-by: luminae-helper\n---\nlegacy copy\n";
function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function install(skillId = "git-push", tool = "claude-code") {
  return runCli(["skill", "install", skillId, "--tool", tool]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "luminae-skill-command-"));
  source = join(root, "source");
  fixture.home = join(root, "home");
  oldCommand = join(fixture.home, ".claude", "commands", "git-push.md");
  installed = join(fixture.home, ".claude", "skills", "git-push", "SKILL.md");
  fixture.cleanupFaults = 0;
  fixture.moves = 0;
  vi.resetAllMocks();
  fixture.refresh.mockResolvedValue({ root: source, tag: "0.8.0", commit: "abc", release: fixture.release });
  fixture.commandExists.mockReturnValue(true);
  put(join(source, "commands/git-push/SKILL.md"), "---\nname: git-push\n---\nfrom legacy source\n");
  put(join(source, "commands/git-push/references/guide.md"), "include this reference\n");
  put(join(source, "skills/identity/SKILL.md"), "---\nname: identity\n---\nsource\n");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("uses the verified skill catalog for this request only", async () => {
  const { discoverSkills } = await import("../src/lib/constants.js");
  const skills = discoverSkills(source).filter(item => item.id === "identity");
  fixture.refresh.mockResolvedValueOnce({ root: source, tag: "0.8.0", skills, release: fixture.release });
  expect(await install()).toBe(1);
  expect(console.error.mock.calls.flat().join(" ")).toContain("可安装：identity");
  expect(existsSync(installed)).toBe(false);
  expect(await install()).toBe(0);
  expect(readFileSync(installed, "utf8")).toContain("from legacy source");
  expect(fixture.release).toHaveBeenCalledTimes(2);
});

it("installs only the chosen current skill and migrates its owned legacy command after success", async () => {
  put(oldCommand, managed);
  expect(await install()).toBe(1);
  expect(readFileSync(oldCommand, "utf8")).toBe(managed);
  expect(existsSync(installed)).toBe(false);
  const [confirm] = tokens();
  expect(confirm).toBeDefined();
  expect(await skillCommand("install", "git-push", confirm)).toBe(0);
  expect(readFileSync(installed, "utf8")).toContain("from legacy source");
  expect(readFileSync(join(dirname(installed), "references/guide.md"), "utf8")).toBe("include this reference\n");
  expect(readdirSync(dirname(dirname(installed)))).toEqual(["git-push"]);
  expect(existsSync(oldCommand)).toBe(false);
  expect(existsSync(join(fixture.home, ".codex"))).toBe(false);
  expect(fixture.release).toHaveBeenCalledTimes(2);
});

it("prefers the canonical skill if both source layouts contain the same ID", async () => {
  put(join(source, "skills/git-push/SKILL.md"), "---\nname: git-push\n---\ncanonical skill\n");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await install()).toBe(0);
  expect(readFileSync(installed, "utf8")).toContain("canonical skill");
  expect(warn).toHaveBeenCalledOnce();
});

it("protects an unmanaged same-name command and leaves it out of uninstall", async () => {
  put(oldCommand, "user content\n");
  expect(await install()).toBe(1);
  expect(readFileSync(oldCommand, "utf8")).toBe("user content\n");
  expect(existsSync(installed)).toBe(false);
  expect(discoverInstalledSkills()).toEqual([]);
});

it("keeps an owned legacy command if the Skill install fails and can uninstall it offline", async () => {
  put(oldCommand, managed);
  put(installed, "another user's skill\n");
  expect(await install()).toBe(1);
  expect(readFileSync(oldCommand, "utf8")).toBe(managed);
  const [legacy] = discoverInstalledSkills();
  expect(legacy.legacyCommand).toBe(true);
  fixture.refresh.mockClear();
  console.error.mockClear();
  fixture.commandExists.mockReturnValue(false);
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  const [confirm] = tokens();
  expect(confirm).toBeDefined();
  expect(await skillCommand("uninstall", "git-push", confirm)).toBe(0);
  expect(fixture.refresh).not.toHaveBeenCalled();
  expect(existsSync(oldCommand)).toBe(false);
  expect(readFileSync(installed, "utf8")).toBe("another user's skill\n");
});

it("rejects an unknown ID from the actual catalog and releases its snapshot", async () => {
  expect(await install("missing")).toBe(1);
  expect(console.error.mock.calls.flat().join(" ")).toMatch(/git-push.*identity|identity.*git-push/);
  expect(existsSync(fixture.home)).toBe(false);
  expect(fixture.release).toHaveBeenCalledOnce();
});

it("rejects an unsupported or unavailable host before fetching the source", async () => {
  expect(await install("identity", "unknown-tool")).toBe(1);
  fixture.commandExists.mockReturnValue(false);
  expect(await install("identity", "codex")).toBe(1);
  expect(fixture.refresh).not.toHaveBeenCalled();
});

it("installs several skills in one command", async () => {
  expect(await runCli(["skill", "install", "git-push", "identity", "--tool", "claude-code"])).toBe(0);
  expect(existsSync(join(fixture.home, ".claude/skills/git-push/SKILL.md"))).toBe(true);
  expect(existsSync(join(fixture.home, ".claude/skills/identity/SKILL.md"))).toBe(true);
});

it("installs every catalog skill with --all", async () => {
  expect(await runCli(["skill", "install", "--all", "--tool", "claude-code"])).toBe(0);
  expect(readdirSync(join(fixture.home, ".claude/skills")).sort()).toEqual(["git-push", "identity"]);
});

it("uninstalls a managed skill without refreshing the source", async () => {
  await install("git-push");
  fixture.refresh.mockClear();
  expect(await runCli(["skill", "uninstall", "git-push", "--tool", "claude-code"])).toBe(0);
  expect(existsSync(join(fixture.home, ".claude/skills/git-push"))).toBe(false);
  expect(fixture.refresh).not.toHaveBeenCalled();
});

it("uninstalls every managed skill from the host with --all", async () => {
  await install("git-push");
  await install("identity");
  expect(await runCli(["skill", "uninstall", "--all", "--tool", "claude-code"])).toBe(0);
  expect(discoverInstalledSkills()).toEqual([]);
});

it("reports a skill that was not installed and exits 1", async () => {
  expect(await runCli(["skill", "uninstall", "identity", "--tool", "claude-code"])).toBe(1);
  expect(console.error.mock.calls.flat().join(" ")).toContain("没有 Helper 安装的技能");
});

it("rejects malformed batch arguments and keeps --tool required", async () => {
  expect(await runCli(["skill", "install", "git-push", "--tool"])).toBe(1);
  expect(await runCli(["skill", "install", "--all", "identity", "--tool", "codex"])).toBe(1);
  expect(fixture.refresh).not.toHaveBeenCalled();
});

it("reports a failed refresh without installing from an older catalog", async () => {
  fixture.refresh.mockRejectedValueOnce(new Error("offline"));
  expect(await install()).toBe(1);
  expect(console.error.mock.calls.flat().join(" ")).toContain("offline");
  expect(existsSync(installed)).toBe(false);
});

function tokens() {
  return [...console.error.mock.calls.flat().join("\n").matchAll(/--confirm-change\s+([a-f\d]{64})/g)].map(match => match[1]);
}

function skillCommand(action, id, confirm) {
  return runCli(["skill", action, id, "--tool", "claude-code", ...(confirm ? ["--confirm-change", confirm] : [])]);
}

it("rejects empty IDs, invalid mixed batches and malformed confirmations before refreshing", async () => {
  const digest = "a".repeat(64);
  for (const args of [
    ["git-push", "--all", "--tool", "codex"],
    ["--all", "git-push", "--tool", "codex"],
    ["", "--tool", "codex"],
    ["git-push", "--tool", ""],
    ["git-push", "--tool", "codex", "--tool", "codex"],
    ["git-push", "--tool", "codex", "--confirm-change"],
    ["git-push", "--tool", "codex", "--confirm-change", "bad"],
    ["--all", "--tool", "codex", "--confirm-change", digest],
    ["git-push", "identity", "--tool", "codex", "--confirm-change", digest],
    ["git-push", "--tool", "codex", "--confirm-change", digest, "--confirm-change", digest],
    ["git-push", "--source", source, "--tool", "codex"],
  ]) expect(await runCli(["skill", "install", ...args])).toBe(1);
  expect(fixture.refresh).not.toHaveBeenCalled();
  expect(existsSync(fixture.home)).toBe(false);
});

it("preflights the entire explicit catalog and deduplicates valid IDs in their original order", async () => {
  expect(await runCli(["skill", "install", "git-push", "missing", "--tool", "claude-code"])).toBe(1);
  expect(existsSync(installed)).toBe(false);
  for (const id of ["0", "1.2", "null"]) put(join(source, "skills", id, "SKILL.md"), "source");
  expect(await runCli(["skill", "install", "null", "0", "null", "1.2", "--tool", "claude-code"])).toBe(0);
  const results = console.log.mock.calls.map(args => args.join(" "));
  expect(results.filter(line => line.includes("null"))).toHaveLength(1);
  expect(results[0]).toContain("null");
  expect(results[1]).toContain("0");
  expect(results[2]).toContain("1.2");
  expect(readdirSync(join(fixture.home, ".claude/skills")).sort()).toEqual(["0", "1.2", "null"]);
});

it.each(["install", "uninstall"])("protects changed files during %s and binds confirmation to the actual contents", async action => {
  expect(await install()).toBe(0);
  const extra = join(dirname(installed), "README.md");
  put(extra, "user data");
  fixture.refresh.mockClear();
  expect(await skillCommand(action, "git-push")).toBe(1);
  expect(readFileSync(extra, "utf8")).toBe("user data");
  const [first] = tokens();
  expect(first).toBeDefined();
  put(extra, "later edit");
  expect(await skillCommand(action, "git-push", first)).toBe(1);
  expect(readFileSync(extra, "utf8")).toBe("later edit");
  console.error.mockClear();
  expect(await skillCommand(action, "git-push")).toBe(1);
  const [second] = tokens();
  expect(second).not.toBe(first);
  expect(await skillCommand(action, "git-push", second)).toBe(0);
  expect(existsSync(extra)).toBe(false);
  expect(existsSync(installed)).toBe(action === "install");
  if (action === "uninstall") expect(fixture.refresh).not.toHaveBeenCalled();
});

it.each(["install", "uninstall"])("protects a historical copy before %s without inventing a baseline", async action => {
  put(installed, managed);
  expect(await skillCommand(action, "git-push")).toBe(1);
  expect(readFileSync(installed, "utf8")).toBe(managed);
  const [confirm] = tokens();
  expect(confirm).toBeDefined();
  expect(await skillCommand(action, "git-push", confirm)).toBe(0);
  expect(existsSync(installed)).toBe(action === "install");
  if (action === "uninstall") expect(fixture.refresh).not.toHaveBeenCalled();
});

it.each([["file", false, true], ["dir", true, false], ["both", false, false]])(
  "confirms only the selected scope for historical files with a shared id (%s)",
  async (scope, keepFile, keepDir) => {
    put(installed, managed);
    put(oldCommand, managed);
    expect(await skillCommand("uninstall", "git-push")).toBe(1);
    expect(readFileSync(installed, "utf8")).toBe(managed);
    expect(readFileSync(oldCommand, "utf8")).toBe(managed);
    const choices = tokens();
    expect(new Set(choices).size).toBe(3);
    const index = { file: 0, dir: 1, both: 2 }[scope];
    expect(await skillCommand("uninstall", "git-push", choices[index])).toBe(0);
    expect(existsSync(oldCommand)).toBe(keepFile);
    expect(existsSync(installed)).toBe(keepDir);
    expect(fixture.refresh).not.toHaveBeenCalled();
  },
);

it("rejects the old confirmation when another target with the same name appears", async () => {
  put(oldCommand, managed);
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  const [confirm] = tokens();
  expect(confirm).toBeDefined();
  put(installed, managed);
  expect(await skillCommand("uninstall", "git-push", confirm)).toBe(1);
  expect(readFileSync(oldCommand, "utf8")).toBe(managed);
  expect(readFileSync(installed, "utf8")).toBe(managed);
  expect(fixture.refresh).not.toHaveBeenCalled();
});

it("skips a protected selection and completes an independent item in the same batch", async () => {
  put(installed, managed);
  expect(await runCli(["skill", "install", "--all", "--tool", "claude-code"])).toBe(1);
  expect(readFileSync(installed, "utf8")).toBe(managed);
  expect(existsSync(join(fixture.home, ".claude/skills/identity/SKILL.md"))).toBe(true);
  expect(tokens()).toHaveLength(1);
  const diagnostic = console.error.mock.calls.flat().join("\n");
  expect(diagnostic).toContain("git-push");
  expect(diagnostic).not.toContain("--all");
});

it("succeeds for an empty offline --all request without creating the target root", async () => {
  fixture.commandExists.mockReturnValue(false);
  expect(await skillCommand("uninstall", "--all")).toBe(0);
  expect(existsSync(fixture.home)).toBe(false);
  expect(fixture.refresh).not.toHaveBeenCalled();
});

it("recovers repeated cleanup failures without deleting a second time or accepting the old approval", async () => {
  put(installed, managed);
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  const [confirm] = tokens();
  fixture.cleanupFaults = 2;
  expect(await skillCommand("uninstall", "git-push", confirm)).toBe(1);
  expect(existsSync(installed)).toBe(false);
  expect(fixture.moves).toBe(1);
  expect(await skillCommand("uninstall", "git-push", confirm)).toBe(1);
  expect(fixture.cleanupFaults).toBe(1);
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  expect(await skillCommand("uninstall", "git-push")).toBe(0);
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  expect(fixture.moves).toBe(1);
  expect(fixture.refresh).not.toHaveBeenCalled();
});

it("reports a protected ID left in an explicit batch when another ID only needed cleanup", async () => {
  await install();
  await install("identity");
  const b = join(fixture.home, ".claude/skills/identity/SKILL.md");
  put(b, readFileSync(b, "utf8") + "my edit");
  const args = ["skill", "uninstall", "git-push", "identity", "--tool", "claude-code"];
  fixture.cleanupFaults = 1;
  expect(await runCli(args)).toBe(1);
  expect(existsSync(installed)).toBe(false);
  console.error.mockClear();
  fixture.refresh.mockClear();
  expect(await runCli(args)).toBe(1);
  expect(console.error.mock.calls.flat().join("\n")).toMatch(/未处理.*identity/);
  expect(readFileSync(b, "utf8")).toContain("my edit");
  expect(fixture.moves).toBe(1);
  expect(fixture.refresh).not.toHaveBeenCalled();
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
});

it("does not count a deliberately unselected same-name directory as pending cleanup", async () => {
  put(installed, managed);
  put(oldCommand, managed);
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  fixture.cleanupFaults = 1;
  expect(await skillCommand("uninstall", "git-push", tokens()[0])).toBe(1);
  expect(existsSync(oldCommand)).toBe(false);
  expect(await skillCommand("uninstall", "git-push")).toBe(0);
  expect(readFileSync(installed, "utf8")).toBe(managed);
});

it("recovers the original --all batch without treating a later installation as part of it", async () => {
  expect(await install()).toBe(0);
  fixture.cleanupFaults = 1;
  expect(await skillCommand("uninstall", "--all")).toBe(1);
  expect(existsSync(installed)).toBe(false);
  expect(await install("identity")).toBe(0);
  fixture.refresh.mockClear();
  console.error.mockClear();
  expect(await skillCommand("uninstall", "--all")).toBe(1);
  expect(console.error.mock.calls.flat().join("\n")).toContain("identity");
  expect(existsSync(join(fixture.home, ".claude/skills/identity/SKILL.md"))).toBe(true);
  expect(fixture.moves).toBe(1);
  expect(fixture.refresh).not.toHaveBeenCalled();
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
});

it("does not merge interrupted batches or remove their replacements", async () => {
  expect(await install()).toBe(0);
  expect(await install("identity")).toBe(0);
  fixture.cleanupFaults = 2;
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  expect(await skillCommand("uninstall", "identity")).toBe(1);
  expect(fixture.moves).toBe(2);
  console.error.mockClear();
  expect(await skillCommand("uninstall", "--all")).toBe(1);
  const diagnostic = console.error.mock.calls.flat().join("\n");
  expect(diagnostic).toContain("identity");
  expect(diagnostic).toContain("git-push");
  put(installed, managed + "new");
  expect(await skillCommand("uninstall", "git-push")).toBe(1);
  expect(readFileSync(installed, "utf8")).toBe(managed + "new");
  expect(await skillCommand("uninstall", "identity")).toBe(0);
  expect(fixture.moves).toBe(2);
});
