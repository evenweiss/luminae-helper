import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const fixture = vi.hoisted(() => ({ home: "" }));
vi.mock("os", async original => ({ ...await original(), homedir: () => fixture.home }));
vi.mock("node:os", async original => ({ ...await original(), homedir: () => fixture.home }));
vi.mock("../src/lib/public-source.js", () => ({ readCachedSource: vi.fn() }));
const { readCachedSource } = await import("../src/lib/public-source.js");
const { collectInstalled } = await import("../src/lib/inventory.js");
const { runCli } = await import("../src/index.js");

function put(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
const managed = "---\nname: demo\nmanaged-by: luminae-helper\n---\nbody";


let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "inventory-"));
  fixture.home = join(root, "home");
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

it("lists managed skills and plugins without calling host CLIs", () => {
  const skill = join(fixture.home, ".codex", "skills", "git-push");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: git-push\nmanaged-by: luminae-helper\n---\nbody");
  const plugin = join(fixture.home, ".cursor", "plugins", "local", "ai-development-workflow");
  mkdirSync(join(plugin, ".cursor-plugin"), { recursive: true });
  writeFileSync(join(plugin, ".luminae-helper-plugin"), "luminae-helper\n");
  writeFileSync(join(plugin, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "ai-development-workflow", version: "0.10.2" }));

  const { rows } = collectInstalled();
  expect(rows).toMatchObject([
    { type: "技能", tool: "Codex", name: "git-push", version: "—", toolId: "codex", id: "git-push", kind: "skill", mode: "dir", path: skill },
    { type: "插件", tool: "Cursor", name: "ai-development-workflow", version: "0.10.2", toolId: "cursor", id: "ai-development-workflow", kind: "plugin", mode: "dir", path: plugin },
  ]);
  expect(readCachedSource).not.toHaveBeenCalled();
});

it("preserves separate identities for a legacy file and a skill directory with the same id", () => {
  const file = join(fixture.home, ".claude/commands/demo.md");
  const dir = join(fixture.home, ".claude/skills/demo");
  put(file, managed);
  put(join(dir, "SKILL.md"), managed);
  const inventory = collectInstalled();
  expect(inventory.status).toBe("complete");
  expect(inventory.rows).toHaveLength(2);
  expect(inventory.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ toolId: "claude-code", mode: "file", id: "demo", path: file }),
    expect.objectContaining({ toolId: "claude-code", mode: "dir", id: "demo", path: dir }),
  ]));
});

it("lists verified rows and exits 1 on a broken skill root and malformed host registry", async () => {
  put(join(fixture.home, ".claude/plugins/installed_plugins.json"), '{"private":"should-not-leak",');
  put(join(fixture.home, ".codex/skills"), "not a directory");
  put(join(fixture.home, ".cursor/skills/demo/SKILL.md"), managed);
  const inventory = collectInstalled();
  expect(inventory.status).toBe("partial");
  expect(inventory.rows).toMatchObject([{ toolId: "cursor", id: "demo" }]);
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await runCli(["list"])).toBe(1);
  expect(stdout.mock.calls.flat().join("\n")).toContain("demo");
  expect(stdout.mock.calls.flat().join("\n")).not.toMatch(/读取失败|不完整/);
  const diagnostic = stderr.mock.calls.flat().join("\n");
  expect(diagnostic).toContain("Codex");
  expect(diagnostic).toContain("Claude Code");
  expect(diagnostic).not.toContain("should-not-leak");
});

it("lists a complete empty inventory or an unknown optional version without failing", async () => {
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(collectInstalled().status).toBe("empty");
  expect(await runCli(["list"])).toBe(0);
  expect(existsSync(fixture.home)).toBe(false);
  put(join(fixture.home, ".codex/config.toml"), '[plugins."demo@luminae-helper"]\nenabled = true\n');
  expect(collectInstalled().rows).toMatchObject([
    { name: "demo", toolId: "codex", kind: "plugin", mode: "market", market: "luminae-helper", version: "未知" },
  ]);
  expect(await runCli(["list"])).toBe(0);
  expect(stdout.mock.calls.flat().join("\n")).toContain("未知");
  expect(stderr).not.toHaveBeenCalled();
});

it("reports total failure rather than an empty installation if all host paths are inaccessible", async () => {
  put(fixture.home, "not a directory");
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(collectInstalled().status).toBe("failed");
  expect(await runCli(["list"])).toBe(1);
  expect(stdout).not.toHaveBeenCalled();
  expect(stderr.mock.calls.flat().join("\n")).toContain("无法读取已安装内容");
});

it("reports an invalid host parent before treating its missing skill directory as empty", async () => {
  put(join(fixture.home, ".codex"), "not a directory");
  put(join(fixture.home, ".cursor/skills/demo/SKILL.md"), managed);
  const inventory = collectInstalled();
  expect(inventory.status).toBe("partial");
  expect(inventory.rows).toMatchObject([{ toolId: "cursor", id: "demo" }]);
  expect(inventory.scans.find(scan => scan.kind === "skill" && scan.toolId === "codex").status).toBe("failed");
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await runCli(["skill", "uninstall", "--all", "--tool", "codex"])).toBe(1);
});
