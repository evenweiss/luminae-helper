import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const native = vi.hoisted(() => ({ run: vi.fn(), home: "", snapshot: "" }));
const where = vi.hoisted(() => ({ path: "C:\\fake\\tool.exe" }));
vi.mock("../src/lib/public-source.js", () => ({
  refreshPublicSource: async () => ({ root: native.snapshot, tag: "0.1.0", commit: "a".repeat(40), release: async () => {} }),
}));
vi.mock("node:os", async original => ({ ...await original(), homedir: () => native.home }));
vi.mock("node:child_process", () => {
  const execFile = () => {};
  execFile[Symbol.for("nodejs.util.promisify.custom")] = async (command, args, options) => {
    if (command === "where.exe") return { stdout: `${where.path}\n` };
    if (args[0] === "--version") return { stdout: "1.0.0" };
    if (args[1] === "marketplace" && args[2] === "list") {
      const entries = native.market ? [native.market] : [];
      return { stdout: JSON.stringify(native.claude ? entries : { marketplaces: entries }) };
    }
    const result = await native.run(command, args, options);
    if (args[0] !== "plugin") return result;
    const data = JSON.parse(result.stdout);
    if (args[1] === "marketplace" && args[2] === "add") {
      if (data.marketplaceName && data.installedRoot === args[3]) {
        native.market = { name: data.marketplaceName, root: args[3], marketplaceSource: { sourceType: "local" } };
      } else if (data.outcome === "ok") native.market = { name: data.marketplace, source: "directory", path: args[3] };
    } else if (["install", "add"].includes(args[1])) {
      const [name, market] = args[2].split("@");
      const source = join(native.market.root ?? native.market.path, "plugins", name);
      const file = native.claude ? ".claude-plugin/plugin.json" : ".codex-plugin/plugin.json";
      const { version } = JSON.parse(readFileSync(join(source, file), "utf8"));
      const home = join(native.home, native.claude ? ".claude" : ".codex");
      cpSync(source, join(home, "plugins/cache", market, name, version), { recursive: true });
      if (native.claude) put(join(home, "plugins/installed_plugins.json"), { plugins: { [args[2]]: [{ scope: "user", version }] } });
      else writeFileSync(join(home, "config.toml"), `[plugins."${args[2]}"]\nenabled = true\n`);
    }
    return result;
  };
  return { execFile };
});
const { runPluginCommand } = await import("../src/lib/codex-plugin.js");
const { pluginJob } = await import("../src/lib/plugin-job.js");
const { listManagedPlugins, readLocalPluginSource, scanPluginCatalog } = await import("../src/lib/plugin-catalog.js");
const { scanInstalledPlugins } = await import("../src/lib/plugin-inventory.js");
const { executeJobs } = await import("../src/lib/executor.js");

async function runPlugin(options) {
  const job = await pluginJob(options);
  const [result] = await executeJobs([job]);
  if (!result.success) throw new Error(result.message);
  const { id, toolId, market } = result.target;
  if (options.action === "uninstall") return { pluginId: id, host: toolId };
  return { pluginId: market ? id + "@" + market : id, version: job.plan.candidate?.version };
}

async function installPlugin(id, sourceDir, toolId = "codex", root) {
  return runPlugin({ id, sourceDir, toolId, action: "install", snapshot: { root } });
}

async function uninstallPlugin(id, toolId = "codex") {
  return runPlugin({ id, toolId, action: "uninstall" });
}

function listInstalledPlugins(host) {
  return scanInstalledPlugins(host).items.map(({ name, version }) => version ? { name, version } : { name });
}

async function confirmHistorical(toolId, id = "workflow", action = "uninstall") {
  const job = await pluginJob({ toolId, id, action, snapshot: { root: native.snapshot } });
  const [protectedRow] = await executeJobs([job]);
  expect(protectedRow.status).toBe("skipped");
  const [row] = await executeJobs([job], { confirm: protectedRow.choices[0].token });
  expect(row.success, row.message).toBe(true);
}

let root, sourceDir;
function put(path, object) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(object));
}
function manifest(name = "local") {
  put(join(sourceDir, ".agents/plugins/marketplace.json"), {
    name, plugins: [
      { name: "workflow", source: { source: "local", path: "./plugins/workflow" } },
      { name: "remote", source: { source: "url", url: "https://example.invalid/plugin" } },
      { name: "outside", source: { source: "local", path: "./../outside" } },
    ],
  });
}
function buildSnapshot(dir) {
  const plugin = join(dir, "plugins", "ai-development-workflow");
  for (const manifest of [".codex-plugin", ".claude-plugin", ".cursor-plugin"]) {
    put(join(plugin, manifest, "plugin.json"), { name: "ai-development-workflow", version: "0.10.2" });
  }
  writeFileSync(join(plugin, "plugin.yaml"), "name: ai-development-workflow\nversion: 0.10.2\n");
  put(join(plugin, "package.json"), { name: "ai-development-workflow", version: "0.10.2", pi: {} });
  for (const hook of ["hooks.json", "cursor.json"]) {
    mkdirSync(join(plugin, "hooks"), { recursive: true });
    writeFileSync(join(plugin, "hooks", hook), "{}");
  }
  mkdirSync(join(plugin, "skills", "ai-development-workflow"), { recursive: true });
  writeFileSync(join(plugin, "skills", "ai-development-workflow", "SKILL.md"), "---\nname: ai-development-workflow\ndescription: fixture\n---\n");
  put(join(dir, ".agents/plugins/marketplace.json"), {
    name: "ai-skills",
    plugins: [{ name: "ai-development-workflow", source: { source: "local", path: "./plugins/ai-development-workflow" } }],
  });
  put(join(dir, ".claude-plugin/marketplace.json"), {
    name: "ai-skills", owner: { name: "Fixture" },
    plugins: [{ name: "ai-development-workflow", source: "./plugins/ai-development-workflow" }],
  });
  return dir;
}

beforeEach(() => {
  vi.resetAllMocks();
  root = realpathSync(mkdtempSync(join(tmpdir(), "plugin source ")));
  native.home = join(root, "home");
  native.claude = false;
  native.market = null;
  sourceDir = join(root, "local catalog");
  manifest();
  put(join(sourceDir, "plugins/workflow/.codex-plugin/plugin.json"), { name: "workflow", version: "1.2.3" });
  mkdirSync(join(root, "outside"));
  native.snapshot = buildSnapshot(join(root, "snapshot"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function reply(value) {
  native.run.mockResolvedValueOnce({ stdout: JSON.stringify(value) });
}

it("lists only snapshot plugins without querying Codex's configured marketplaces", () => {
  expect(listManagedPlugins("codex", native.snapshot).map(plugin => plugin.name)).toEqual(["ai-development-workflow"]);
  expect(native.run).not.toHaveBeenCalled();
});

it("aggregates which hosts each plugin supports", () => {
  expect(scanPluginCatalog(native.snapshot).items).toEqual([{
    name: "ai-development-workflow",
    versions: { codex: "0.10.2", "claude-code": "0.10.2", cursor: "0.10.2", "hermes-agent": "0.10.2", pi: "0.10.2" },
    hosts: ["codex", "claude-code", "cursor", "hermes-agent", "pi"],
  }]);
});

it("installs a managed name from the snapshot on a fresh profile", async () => {
  native.run.mockImplementation(async (_, args) => {
    if (args[1] === "marketplace") {
      expect(existsSync(join(args[3], "plugins/ai-development-workflow/hooks/hooks.json"))).toBe(true);
      return { stdout: JSON.stringify({ marketplaceName: "luminae-helper", installedRoot: args[3] }) };
    }
    expect(args).toEqual(["plugin", "add", "ai-development-workflow@luminae-helper", "--json"]);
    return { stdout: JSON.stringify({ pluginId: "ai-development-workflow@luminae-helper" }) };
  });
  await expect(installPlugin("ai-development-workflow", undefined, "codex", native.snapshot)).resolves.toMatchObject({ pluginId: "ai-development-workflow@luminae-helper" });
  expect(native.run).toHaveBeenCalledTimes(2);
});

it("rejects third-party names and qualified selectors without an explicit local package", async () => {
  await expect(installPlugin("workflow", undefined, "codex", native.snapshot)).rejects.toThrow("不在 Helper 的受管清单");
  await expect(runPluginCommand(["install", "workflow@local"])).rejects.toThrow("插件名");
  expect(native.run).not.toHaveBeenCalled();
  expect(existsSync(native.home)).toBe(false);
});

it("installs an unlisted plugin by name from an explicit local catalog", async () => {
  expect(readLocalPluginSource(sourceDir).plugins.map(plugin => plugin.name)).toEqual(["workflow"]);
  reply({ marketplaceName: "local", installedRoot: sourceDir });
  reply({ pluginId: "workflow@local", version: "1.2.3" });
  await expect(installPlugin("workflow", sourceDir)).resolves.toMatchObject({ pluginId: "workflow@local" });
  expect(native.run.mock.calls.map(([, args]) => args)).toEqual([
    ["plugin", "marketplace", "add", sourceDir, "--json"],
    ["plugin", "add", "workflow@local", "--json"],
  ]);
});

it("rejects local catalogs pointing to remote plugins or outside packages", async () => {
  await expect(installPlugin("remote", sourceDir)).rejects.toThrow("remote");
  await expect(installPlugin("outside", sourceDir)).rejects.toThrow("outside");
  manifest("luminae-helper");
  await expect(installPlugin("workflow", sourceDir)).rejects.toThrow("受管来源名称");
  expect(native.run).not.toHaveBeenCalled();
});

it("rejects a same-name marketplace resolved by Codex to another root", async () => {
  reply({ marketplaceName: "local", installedRoot: root });
  await expect(installPlugin("workflow", sourceDir)).rejects.toThrow("未确认来源");
  expect(native.run).toHaveBeenCalledTimes(1);
});

it("accepts a standalone local package via a generated local marketplace", async () => {
  const pkg = join(sourceDir, "plugins/workflow");
  const entry = readLocalPluginSource(pkg);
  native.run.mockImplementation(async (_, args) => {
    if (args[1] === "marketplace") {
      expect(existsSync(join(args[3], "plugins/workflow/.codex-plugin/plugin.json"))).toBe(true);
      return { stdout: JSON.stringify({ marketplaceName: entry.name, installedRoot: args[3] }) };
    }
    expect(args[2]).toBe(`workflow@${entry.name}`);
    return { stdout: JSON.stringify({ pluginId: args[2] }) };
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try { await runPluginCommand(["install", "workflow", "--source", pkg]); }
  finally { log.mockRestore(); }
  expect(native.run).toHaveBeenCalledTimes(2);
});

it("reports an install failure after source registration", async () => {
  reply({ marketplaceName: "local", installedRoot: sourceDir });
  native.run.mockRejectedValueOnce(Object.assign(new Error("exit 1"), { stderr: "plugin not found" }));
  await expect(installPlugin("workflow", sourceDir)).rejects.toThrow(/local[\s\S]*plugin not found/);
});

it("registers and installs for Claude Code with its own CLI and manifest", async () => {
  const plugin = join(sourceDir, "plugins/workflow");
  put(join(plugin, ".claude-plugin/plugin.json"), { name: "workflow", version: "1.2.3" });
  put(join(sourceDir, ".claude-plugin/marketplace.json"), {
    name: "local", owner: { name: "Fixture" }, plugins: [{ name: "workflow", source: "./plugins/workflow" }],
  });
  native.claude = true;
  reply({ outcome: "ok", marketplace: "local" });
  reply({ outcome: "ok", pluginId: "workflow@local" });
  await expect(installPlugin("workflow", sourceDir, "claude-code")).resolves.toEqual({ pluginId: "workflow@local", version: "1.2.3" });
  expect(native.run.mock.calls.map(([bin, args]) => [bin, ...args])).toEqual([
    [process.platform === "win32" ? where.path : "claude", "plugin", "marketplace", "add", sourceDir, "--scope", "user", "--json"],
    [process.platform === "win32" ? where.path : "claude", "plugin", "install", "workflow@local", "--scope", "user", "--json"],
  ]);
});

it("does not repoint an existing Claude Code marketplace", async () => {
  native.claude = true;
  native.market = { name: "local", source: "directory", path: root };
  put(join(sourceDir, "plugins/workflow/.claude-plugin/plugin.json"), { name: "workflow" });
  put(join(sourceDir, ".claude-plugin/marketplace.json"), {
    name: "local", owner: { name: "Fixture" }, plugins: [{ name: "workflow", source: "./plugins/workflow" }],
  });
  await expect(installPlugin("workflow", sourceDir, "claude-code")).rejects.toThrow("已指向其他位置");
  expect(native.run).not.toHaveBeenCalled();
});

it("rejects duplicate or unsupported tool options before invoking any host", async () => {
  await expect(runPluginCommand(["install", "workflow", "--tool", "codex", "--tool", "claude-code"])).rejects.toThrow("用法");
  await expect(runPluginCommand(["install", "workflow", "--tool", "unknown"])).rejects.toThrow("该工具不支持插件");
  expect(native.run).not.toHaveBeenCalled();
});

it("rejects a managed install when no snapshot is supplied", async () => {
  expect(() => listManagedPlugins("codex")).toThrow("缺少插件来源快照");
  await expect(installPlugin("ai-development-workflow", undefined, "codex")).rejects.toThrow("缺少插件来源快照");
});

it("refreshes the public source for a managed CLI install", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try { await runPluginCommand(["install", "ai-development-workflow", "--tool", "cursor"]); }
  finally { log.mockRestore(); }
  expect(existsSync(join(native.home, ".cursor/plugins/local/ai-development-workflow/.cursor-plugin/plugin.json"))).toBe(true);
  expect(native.run).not.toHaveBeenCalled();
});

// ── 目录宿主：Cursor / Hermes Agent / Pi ──

it("lists the managed plugin for every plugin host", () => {
  for (const host of ["cursor", "hermes-agent", "pi"]) {
    expect(listManagedPlugins(host, native.snapshot).map(plugin => plugin.name)).toEqual(["ai-development-workflow"]);
  }
});

it("reads a standalone Cursor plugin directory", () => {
  const dir = join(root, "cursor-plugin");
  put(join(dir, ".cursor-plugin/plugin.json"), { name: "workflow", version: "1.2.3" });
  expect(readLocalPluginSource(dir, "cursor").plugins).toEqual([
    { name: "workflow", version: "1.2.3", dir: realpathSync(dir) },
  ]);
});

it("installs a managed plugin for Cursor into its local plugin directory", async () => {
  await expect(installPlugin("ai-development-workflow", undefined, "cursor", native.snapshot))
    .resolves.toMatchObject({ pluginId: "ai-development-workflow", version: "0.10.2" });
  const dest = join(native.home, ".cursor/plugins/local/ai-development-workflow");
  expect(existsSync(join(dest, ".cursor-plugin/plugin.json"))).toBe(true);
  expect(existsSync(join(dest, "skills/ai-development-workflow/SKILL.md"))).toBe(true);
  expect(existsSync(join(dest, "hooks/cursor.json"))).toBe(true);
  expect(native.run).not.toHaveBeenCalled();
});

it("refuses to overwrite a Cursor plugin it does not manage", async () => {
  mkdirSync(join(native.home, ".cursor/plugins/local/ai-development-workflow"), { recursive: true });
  await expect(installPlugin("ai-development-workflow", undefined, "cursor", native.snapshot)).rejects.toThrow("插件归属冲突");
});

it.each(["luminae-helper", "luminae-helper\n"])("accepts a historical directory marker %j", async marker => {
  const name = "ai-development-workflow";
  const dir = join(native.home, ".cursor/plugins/local", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".luminae-helper-plugin"), marker);
  expect(listInstalledPlugins("cursor")).toEqual([{ name }]);
  await confirmHistorical("cursor", name, "install");
  expect(listInstalledPlugins("cursor")).toEqual([{ name, version: "0.10.2" }]);
  await uninstallPlugin(name, "cursor");
  expect(existsSync(dir)).toBe(false);
});

it.each([
  ["cursor", ".cursor/plugins/local", "third-party"],
  ["hermes-agent", ".hermes/plugins", "luminae-helper "],
  ["pi", ".local/share/luminae-helper/pi-packages", "luminae-helper\n\n"],
])("does not list, overwrite or remove a foreign %s plugin with a marker file", async (host, path, marker) => {
  const name = "ai-development-workflow";
  const dir = join(native.home, path, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".luminae-helper-plugin"), marker);
  writeFileSync(join(dir, "private.txt"), "keep");
  expect.soft(listInstalledPlugins(host)).toEqual([]);
  await expect.soft(installPlugin(name, undefined, host, native.snapshot)).rejects.toThrow("插件归属冲突");
  await expect.soft(uninstallPlugin(name, host)).rejects.toThrow("插件归属冲突");
  expect(native.run).not.toHaveBeenCalled();
  expect(readFileSync(join(dir, "private.txt"), "utf8")).toBe("keep");
});

it.each(["marker", "plugin", "root", "ancestor"])("does not follow a symlink at the %s", async link => {
  const name = "ai-development-workflow";
  const base = join(native.home, ".cursor/plugins/local");
  const dir = join(base, name);
  const marker = join(dir, ".luminae-helper-plugin");
  const target = { ancestor: dirname(base), root: base, plugin: dir, marker }[link];
  const outside = join(root, "outside", "owned");
  const actualMarker = join(outside, relative(target, marker));
  mkdirSync(dirname(actualMarker), { recursive: true });
  writeFileSync(actualMarker, "luminae-helper");
  mkdirSync(dirname(target), { recursive: true });
  symlinkSync(outside, target, link === "marker" ? "file" : "junction");
  expect(listInstalledPlugins("cursor")).toEqual([]);
  const reason = link === "marker" ? "插件归属冲突" : link === "plugin" ? "不是普通目录" : "路径含链接或非目录";
  await expect(installPlugin(name, undefined, "cursor", native.snapshot))
    .rejects.toThrow(reason);
  await expect(uninstallPlugin(name, "cursor"))
    .rejects.toThrow(reason);
  expect(readFileSync(actualMarker, "utf8")).toBe("luminae-helper");
});

it("installs and enables a managed plugin for Hermes Agent", async () => {
  let enabled = false;
  native.run.mockImplementation(async (_, args) => {
    if (args[1] === "enable") { enabled = true; return { stdout: "" }; }
    if (args[1] === "show") return { stdout: `ai-development-workflow v0.10.2\nStatus: ${enabled ? "enabled" : "disabled"}\n` };
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  await expect(installPlugin("ai-development-workflow", undefined, "hermes-agent", native.snapshot))
    .resolves.toMatchObject({ pluginId: "ai-development-workflow" });
  expect(existsSync(join(native.home, ".hermes/plugins/ai-development-workflow/plugin.yaml"))).toBe(true);
  expect(native.run.mock.calls.map(([, args]) => args)).toEqual([
    ["plugins", "show", "ai-development-workflow"],
    ["plugins", "enable", "ai-development-workflow"],
    ["plugins", "show", "ai-development-workflow"],
    ["plugins", "show", "ai-development-workflow"],
  ]);
});

it("reports a Hermes plugin that did not enable", async () => {
  native.run.mockImplementation(async (_, args) => ({ stdout: args[1] === "show" ? "Status: disabled" : "" }));
  await expect(installPlugin("ai-development-workflow", undefined, "hermes-agent", native.snapshot)).rejects.toThrow("未确认启用");
});

it("installs a managed package for Pi and verifies the settings entry", async () => {
  const agentDir = join(native.home, ".pi/agent");
  const dest = join(native.home, ".local/share/luminae-helper/pi-packages/ai-development-workflow");
  native.run.mockImplementation(async (_, args) => {
    expect(args).toEqual(["install", dest]);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
      packages: ["../../.local/share/luminae-helper/pi-packages/ai-development-workflow"],
    }));
    return { stdout: "" };
  });
  await expect(installPlugin("ai-development-workflow", undefined, "pi", native.snapshot))
    .resolves.toMatchObject({ pluginId: "ai-development-workflow", version: "0.10.2" });
  expect(existsSync(join(dest, "package.json"))).toBe(true);
});

it("reports a Pi package missing from Pi settings", async () => {
  mkdirSync(join(native.home, ".pi/agent"), { recursive: true });
  writeFileSync(join(native.home, ".pi/agent/settings.json"), JSON.stringify({ packages: [] }));
  native.run.mockResolvedValueOnce({ stdout: "" });
  await expect(installPlugin("ai-development-workflow", undefined, "pi", native.snapshot)).rejects.toThrow("未登记");
});

// ── 插件卸载 ──

it("lists and removes a Codex plugin from the helper marketplace", async () => {
  const config = join(native.home, ".codex", "config.toml");
  put(join(native.home, ".codex/config.toml"), {});
  writeFileSync(config, '[plugins."workflow@luminae-helper"]\nenabled = true\n\n[plugins."other@official"]\nenabled = true\n');
  expect(listInstalledPlugins("codex")).toEqual([{ name: "workflow" }]);
  native.market = { name: "luminae-helper", root: join(native.home, ".local/share/luminae-helper/codex-marketplaces/luminae-helper"), marketplaceSource: { sourceType: "local" } };
  native.run.mockImplementation(async (_, args) => {
    expect(args).toEqual(["plugin", "remove", "workflow@luminae-helper", "--json"]);
    writeFileSync(config, '[plugins."other@official"]\nenabled = true\n');
    return { stdout: "{}" };
  });
  await confirmHistorical("codex");
  expect(listInstalledPlugins("codex")).toEqual([]);
});

it("lists and removes a Claude Code plugin from the helper marketplace", async () => {
  const file = join(native.home, ".claude/plugins/installed_plugins.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ plugins: { "workflow@luminae-helper": [{ scope: "user" }], "other@official": [{}] } }));
  expect(listInstalledPlugins("claude-code")).toEqual([{ name: "workflow" }]);
  native.claude = true;
  native.market = { name: "luminae-helper", path: join(native.home, ".local/share/luminae-helper/claude-code-marketplaces/luminae-helper"), source: "directory" };
  native.run.mockImplementation(async (_, args) => {
    expect(args).toEqual(["plugin", "uninstall", "workflow@luminae-helper", "--scope", "user", "--json"]);
    writeFileSync(file, JSON.stringify({ plugins: { "other@official": [{}] } }));
    return { stdout: "{}" };
  });
  await confirmHistorical("claude-code");
});

it("removes a Cursor plugin only when the Helper marker is present", async () => {
  const foreign = join(native.home, ".cursor/plugins/local/foreign");
  mkdirSync(foreign, { recursive: true });
  const owned = join(native.home, ".cursor/plugins/local/workflow");
  mkdirSync(owned, { recursive: true });
  writeFileSync(join(owned, ".luminae-helper-plugin"), "luminae-helper");
  expect(listInstalledPlugins("cursor")).toEqual([{ name: "workflow" }]);
  await confirmHistorical("cursor");
  expect(existsSync(owned)).toBe(false);
  expect(existsSync(foreign)).toBe(true);
  await expect(uninstallPlugin("foreign", "cursor")).rejects.toThrow("插件归属冲突");
});

it("removes a Hermes Agent plugin through its CLI", async () => {
  const dir = join(native.home, ".hermes/plugins/workflow");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".luminae-helper-plugin"), "luminae-helper");
  native.run.mockImplementation(async (_, args) => {
    expect(args).toEqual(["plugins", "remove", "workflow"]);
    rmSync(dir, { recursive: true, force: true });
    return { stdout: "" };
  });
  await confirmHistorical("hermes-agent");
  expect(existsSync(dir)).toBe(false);
});

it("unregisters and deletes a Pi plugin package", async () => {
  const dir = join(native.home, ".local/share/luminae-helper/pi-packages/workflow");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".luminae-helper-plugin"), "luminae-helper");
  const settings = join(native.home, ".pi/agent/settings.json");
  put(settings, { packages: [dir] });
  native.run.mockImplementation(async (_, args) => {
    expect(args).toEqual(["remove", dir]);
    put(settings, { packages: [] });
    return { stdout: "" };
  });
  await confirmHistorical("pi");
  expect(existsSync(dir)).toBe(false);
});

it("rejects an unsupported uninstall host before touching files", async () => {
  await expect(uninstallPlugin("workflow", "opencode")).rejects.toThrow("该工具不支持插件");
  expect(native.run).not.toHaveBeenCalled();
});

it("keeps the two hosts' versions separate and reports a broken third catalog", () => {
  const plugin = join(native.snapshot, "plugins/ai-development-workflow");
  put(join(plugin, ".cursor-plugin/plugin.json"), { name: "ai-development-workflow", version: "2.0.0" });
  writeFileSync(join(native.snapshot, ".claude-plugin/marketplace.json"), "{");
  const result = scanPluginCatalog(native.snapshot, ["codex", "cursor", "claude-code"]);
  expect(result.status).toBe("partial");
  expect(result.items).toEqual([{
    name: "ai-development-workflow",
    hosts: ["codex", "cursor"],
    versions: { codex: "0.10.2", cursor: "2.0.0" },
  }]);
  expect(result.issues.join("\n")).toContain("Claude Code");
  expect(native.run).not.toHaveBeenCalled();
});

it("distinguishes a valid empty catalog from unsupported hosts, missing or broken manifests", () => {
  const path = join(native.snapshot, ".claude-plugin/marketplace.json");
  put(path, { name: "demo", plugins: [] });
  expect(scanPluginCatalog(native.snapshot, ["claude-code"])).toMatchObject({ status: "empty", issues: [] });
  expect(scanPluginCatalog(native.snapshot, ["opencode"])).toMatchObject({ status: "empty", issues: [] });
  rmSync(path);
  expect(scanPluginCatalog(native.snapshot, ["claude-code"])).toMatchObject({ status: "failed", items: [] });
  const plugin = join(native.snapshot, "plugins/ai-development-workflow/.cursor-plugin/plugin.json");
  writeFileSync(plugin, "{");
  expect(scanPluginCatalog(native.snapshot, ["cursor"])).toMatchObject({ status: "failed", items: [] });
  rmSync(plugin);
  expect(scanPluginCatalog(native.snapshot, ["cursor"])).toMatchObject({ status: "failed", items: [] });
  rmSync(dirname(plugin), { recursive: true });
  expect(scanPluginCatalog(native.snapshot, ["cursor"])).toMatchObject({ status: "empty", issues: [] });
});

it("rejects ambiguous local package names and linked package manifests", () => {
  const dir = join(sourceDir, "plugins/workflow");
  put(join(dir, ".cursor-plugin/plugin.json"), { name: "workflow" });
  const other = join(sourceDir, "plugins/other");
  put(join(other, ".cursor-plugin/plugin.json"), { name: "workflow" });
  expect(() => readLocalPluginSource(sourceDir, "cursor")).toThrow("重复");
  rmSync(join(other, ".cursor-plugin"), { recursive: true });
  symlinkSync(join(dir, ".cursor-plugin"), join(other, ".cursor-plugin"), "junction");
  expect(() => readLocalPluginSource(other, "cursor")).toThrow("链接");
});

it("does not use a newer marketplace as an installed version and ignores unrelated TOML text", () => {
  const path = join(native.home, ".codex/config.toml");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'note = """\n[plugins."fake@luminae-helper"]\n"""\n[plugins."workflow@luminae-helper"]\nenabled = true\n');
  put(join(native.home, ".local/share/luminae-helper/codex-marketplaces/luminae-helper/plugins/workflow/.codex-plugin/plugin.json"),
    { name: "workflow", version: "9.9.9" });
  expect(listInstalledPlugins("codex")).toEqual([{ name: "workflow" }]);
  expect(scanInstalledPlugins("codex")).toMatchObject({
    status: "complete", items: [{ name: "workflow", market: "luminae-helper", scope: "user" }], issues: [],
  });
});

it("fails closed on broken host config without leaking private values or touching a host", async () => {
  const path = join(native.home, ".codex/config.toml");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '[plugins."workflow@luminae-helper"]\nenabled = true\nbroken = [ PRIVATE_STRING\n');
  put(join(native.home, ".claude/plugins/installed_plugins.json"), { plugins: [] });
  for (const host of ["codex", "claude-code"]) {
    const result = scanInstalledPlugins(host);
    expect(result.status).toBe("failed");
    expect(result.items).toEqual([]);
    expect(result.issues.join("\n")).not.toContain("PRIVATE_STRING");
    await expect(uninstallPlugin("workflow", host)).rejects.toThrow();
  }
  expect(native.run).not.toHaveBeenCalled();
});

it("only trusts the Claude user registration and keeps valid peers on malformed entries", async () => {
  const path = join(native.home, ".claude/plugins/installed_plugins.json");
  put(path, { plugins: {
    "workflow@luminae-helper": [{ scope: "project", version: "7" }, { scope: "user", version: "1.0.1" }],
    "other@luminae-helper": [{ scope: "project" }],
    "broken@luminae-helper": [{}],
    "foreign@official": [{ scope: "user" }],
  } });
  expect(listInstalledPlugins("claude-code")).toEqual([{ name: "workflow", version: "1.0.1" }]);
  expect(scanInstalledPlugins("claude-code")).toMatchObject({
    status: "partial", items: [{ name: "workflow", scope: "user", market: "luminae-helper" }],
  });
  await expect(uninstallPlugin("other", "claude-code")).rejects.toThrow();
  await expect(uninstallPlugin("broken", "claude-code")).rejects.toThrow();
  expect(native.run).not.toHaveBeenCalled();
});

it("flags a broken or conflicting directory identity without confusing optional version evidence", async () => {
  const base = join(native.home, ".cursor/plugins/local");
  for (const name of ["valid", "broken", "mismatch"]) {
    put(join(base, name, ".cursor-plugin/plugin.json"), { name: name === "mismatch" ? "foreign" : name });
    writeFileSync(join(base, name, ".luminae-helper-plugin"), "luminae-helper");
  }
  writeFileSync(join(base, "broken/.cursor-plugin/plugin.json"), "{");
  const result = scanInstalledPlugins("cursor");
  expect(result.status).toBe("partial");
  expect(result.issues).toHaveLength(2);
  expect(result.items.filter(item => !item.uncertain)).toEqual([{ name: "valid", path: join(base, "valid") }]);
  const pkg = join(sourceDir, "mismatch");
  put(join(pkg, ".cursor-plugin/plugin.json"), { name: "mismatch" });
  await expect(installPlugin("mismatch", pkg, "cursor")).rejects.toThrow();
  await expect(uninstallPlugin("mismatch", "cursor")).rejects.toThrow();
  expect(existsSync(join(base, "mismatch"))).toBe(true);
  expect(native.run).not.toHaveBeenCalled();
});

it("marks a Helper-owned Pi directory with a foreign package manifest as uncertain", async () => {
  const dir = join(native.home, ".local/share/luminae-helper/pi-packages/workflow");
  put(join(dir, "package.json"), { name: "foreign" });
  writeFileSync(join(dir, ".luminae-helper-plugin"), "luminae-helper");
  expect(scanInstalledPlugins("pi")).toMatchObject({ status: "failed", items: [] });
  await expect(uninstallPlugin("workflow", "pi")).rejects.toThrow();
  expect(native.run).not.toHaveBeenCalled();
  expect(existsSync(dir)).toBe(true);
});
