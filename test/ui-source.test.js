import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const prompts = vi.hoisted(() => ({ select: vi.fn(), input: vi.fn(), checkbox: vi.fn() }));
const plugins = vi.hoisted(() => ({ PLUGIN_HOSTS: ["codex", "claude-code"], scanPluginCatalog: vi.fn(), scanInstalledPlugins: vi.fn(), pluginJob: vi.fn() }));
vi.mock("../src/lib/plugin-catalog.js", () => plugins);
vi.mock("../src/lib/plugin-inventory.js", () => plugins);
vi.mock("../src/lib/plugin-job.js", () => plugins);
const executeJobs = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/executor.js", () => ({ executeJobs }));
const source = vi.hoisted(() => ({ refreshPublicSource: vi.fn(), acquireCachedSource: vi.fn(), remotePublicTag: vi.fn(), readCachedSource: vi.fn(), publicSourceOptions: () => ({}) }));
const inventory = vi.hoisted(() => ({ collectInstalled: vi.fn() }));
vi.mock("@inquirer/prompts", () => ({ select: prompts.select, input: prompts.input, Separator: class {} }));
vi.mock("../src/lib/checkbox-with-action-rows.js", () => ({ default: prompts.checkbox }));
vi.mock("../src/lib/public-source.js", () => source);
vi.mock("../src/lib/inventory.js", () => inventory);
vi.mock("../src/utils/platform.js", () => ({ commandExists: vi.fn(() => true) }));
const root = mkdtempSync(join(tmpdir(), "ui-source-"));

mkdirSync(join(root, "skills", "runtime"), { recursive: true });
writeFileSync(join(root, "skills/runtime/SKILL.md"), "---\nname: runtime\ndescription: test\n---\nbody");
const { runInteractive, refreshInstalled } = await import("../src/lib/ui.js");
const { runCli } = await import("../src/index.js");
const original = await vi.importActual("../src/lib/inventory.js");
function selections() {
  return executeJobs.mock.calls.flatMap(([jobs]) => jobs.map(({ plan }) => [plan.target.toolId, plan.target.id]));
}
function candidates() {
  return prompts.checkbox.mock.calls.filter(([config]) => config.message === "选择技能:")
    .flatMap(([config]) => config.choices.map(choice => choice.value).filter(value => value && !value.startsWith("__")));
}
function result(job, status = "success", attempts = 1, message = "") {
  return { target: job.plan.target, success: status === "success", status, attempts, message };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(join(root, "home"), { recursive: true, force: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.restoreAllMocks(); vi.resetAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "clear").mockImplementation(() => {});
  prompts.input.mockResolvedValue(""); prompts.checkbox.mockResolvedValue(["__back__"]);
  vi.stubEnv("HOME", join(root, "home"));
  vi.stubEnv("USERPROFILE", join(root, "home"));
  inventory.collectInstalled.mockImplementation(original.collectInstalled);
  plugins.scanInstalledPlugins.mockReturnValue({ items: [], issues: [], status: "empty" });
  plugins.pluginJob.mockImplementation(async ({ id, toolId, action, snapshot }) => {
    const catalog = plugins.scanPluginCatalog.mock.results.at(-1)?.value?.items;
    const version = catalog?.find(row => row.name === id)?.versions?.[toolId];
    const target = { toolId, id, kind: "plugin", mode: "market", market: "luminae-helper", scope: "user" };
    const plan = { target, action, steps: ["register"], record: true, candidate: { version }, risks: [] };
    return { plan, snapshot };
  });
  executeJobs.mockImplementation(async jobs => jobs.map(job => result(job)));
});
it("loads runtime skills before offering the install list", async () => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0", commit: "abc" });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(candidates()).toEqual(["runtime"]);
  const selection = prompts.checkbox.mock.calls[0][0];
  expect(selection.choices.some(choice => choice.value === "__next__")).toBe(true);
  expect(console.log.mock.calls.flat().join("\n")).not.toMatch(/正在获取技能与插件|已获取技能与插件/);
});

it("reuses a verified catalog without carrying the selected skills across sessions", async () => {
  const snapshot = { root, tag: "0.3.0", skills: [{ id: "only", name: "only" }], verify: vi.fn(), release: vi.fn() };
  source.refreshPublicSource.mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ root, tag: "0.4.0" });
  for (const step of ["install", "skill", "install", "skill", "exit", "install", "skill", "exit"]) {
    prompts.select.mockResolvedValueOnce(step);
  }
  await runInteractive();
  await runInteractive();
  expect(snapshot.verify).toHaveBeenCalledOnce();
  expect(snapshot.release).toHaveBeenCalledOnce();
  expect(source.refreshPublicSource).toHaveBeenCalledTimes(2);
  expect(candidates()).toEqual(["only", "only", "runtime"]);
});

it("reuses plugin candidates only while both the snapshot and the detected hosts match", async () => {
  const { commandExists } = await import("../src/utils/platform.js");
  const verify = vi.fn();
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0", verify });
  plugins.scanPluginCatalog.mockImplementation((_, hosts) => ({
    items: [{ name: hosts.join("-"), hosts }], issues: [],
  }));
  let seen = 0;
  prompts.checkbox.mockImplementation(async () => {
    if (++seen === 2) commandExists.mockImplementation(command => command !== "codex");
    return ["__back__"];
  });
  for (const step of ["install", "plugin", "install", "plugin", "install", "plugin", "exit"]) {
    prompts.select.mockResolvedValueOnce(step);
  }
  await runInteractive();
  expect(verify).toHaveBeenCalledTimes(2);
  expect(plugins.scanPluginCatalog.mock.calls).toEqual([[root, ["claude-code", "codex"]], [root, ["claude-code"]]]);
  expect(prompts.checkbox.mock.calls.map(([config]) => config.choices[0].value))
    .toEqual(["claude-code-codex", "claude-code-codex", "claude-code"]);
});

it("retries a partial plugin catalog and drops it when the lease expires", async () => {
  const verify = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("失效"); });
  source.refreshPublicSource.mockResolvedValueOnce({ root, tag: "0.3.0", verify })
    .mockResolvedValueOnce({ root, tag: "0.4.0" });
  const catalog = name => ({ items: [{ name, hosts: ["codex"] }], issues: [] });
  plugins.scanPluginCatalog.mockReturnValueOnce({ ...catalog("partial"), issues: ["读取失败"] })
    .mockReturnValueOnce(catalog("old")).mockReturnValueOnce(catalog("new"));
  for (const step of ["install", "plugin", "install", "plugin", "install", "plugin", "install", "plugin", "exit"]) {
    prompts.select.mockResolvedValueOnce(step);
  }
  await runInteractive();
  expect(prompts.checkbox.mock.calls.map(([config]) => config.choices[0].value)).toEqual(["partial", "old", "new"]);
  expect(source.refreshPublicSource).toHaveBeenCalledTimes(2);
});

it("lists the selected tool and skill in the install preview", async () => {
  const snapshot = { root, tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive();
  const output = console.log.mock.calls.flat().join("\n");
  expect(output).toContain("待安装内容");
  expect(output).toContain("Codex");
  expect(output).toContain("runtime");
});

it("keeps select options flush with the title bar", async () => {
  prompts.select.mockResolvedValueOnce("exit");
  await runInteractive();
  const menu = prompts.select.mock.calls[0][0];
  expect(menu.choices.slice(0, 4).every(choice => !choice.name.startsWith(" "))).toBe(true);
  expect(menu.theme.prefix).toContain("▌");
});

it("reuses the startup inventory when entering the installed view", async () => {
  prompts.select.mockResolvedValueOnce("list").mockResolvedValueOnce("back").mockResolvedValueOnce("list").mockResolvedValueOnce("back").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(inventory.collectInstalled).toHaveBeenCalledTimes(1);
});

it("rescans after an install, then reuses the result for the installed view", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });

  prompts.checkbox.mockResolvedValueOnce(["workflow"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("list").mockResolvedValueOnce("back").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(inventory.collectInstalled).toHaveBeenCalledTimes(2);
});

it("rescans installed content even when the install fails", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });
  executeJobs.mockImplementationOnce(async jobs => jobs.map(job => result(job, "failed", 1, "boom")));
  prompts.checkbox.mockResolvedValueOnce(["workflow"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(inventory.collectInstalled).toHaveBeenCalledTimes(2);
});

it("keeps startup, installed content and backing out of install entirely local", async () => {
  prompts.select.mockResolvedValueOnce("list").mockResolvedValueOnce("back").mockResolvedValueOnce("install")
    .mockResolvedValueOnce("__back__").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(source.remotePublicTag).not.toHaveBeenCalled();
  expect(source.refreshPublicSource).not.toHaveBeenCalled();
  expect(source.acquireCachedSource).not.toHaveBeenCalled();
  expect(console.log.mock.calls.flat().join("\n")).not.toMatch(/正在检查技能与插件更新|已是最新|无法检查更新/);
});

it("keeps the menu available when the local inventory scan fails", async () => {
  inventory.collectInstalled.mockImplementationOnce(() => { throw new Error("读取失败"); });
  prompts.select.mockResolvedValueOnce("exit");
  await runInteractive();
  expect(console.log.mock.calls.flat().join("\n")).toContain("已安装内容扫描失败：读取失败");
  expect(prompts.select).toHaveBeenCalledOnce();
});

it("starts uninstall with no tools or installed items selected", async () => {
  const directory = join(root, "home/.codex/skills/runtime");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), "---\nname: runtime\nmanaged-by: luminae-helper\n---\nbody");
  prompts.checkbox.mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("uninstall").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive();
  for (const [config] of prompts.checkbox.mock.calls.slice(0, 2)) {
    const selectable = config.choices.filter(choice => choice.value && !choice.value.startsWith("__"));
    expect(selectable).toHaveLength(1);
    expect(selectable[0].checked).toBe(false);
  }
  expect(prompts.checkbox.mock.calls[0][0].message).toBe("选择工具:");
  expect(prompts.checkbox.mock.calls[1][0].message).toContain("Codex 的技能");
});

it("never expands selected uninstall targets to a missing combination", async () => {
  for (const [tool, id] of [["codex", "matrix-a"], ["cursor", "matrix-b"]]) {
    const directory = join(root, `home/.${tool}/skills/${id}`);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "SKILL.md"), `---\nname: ${id}\nmanaged-by: luminae-helper\n---\nbody`);
  }
  prompts.checkbox.mockResolvedValueOnce(["codex", "cursor"])
    .mockResolvedValueOnce(["dir:matrix-a"]).mockResolvedValueOnce(["dir:matrix-b"]);
  prompts.select.mockResolvedValueOnce("uninstall").mockResolvedValueOnce("skill")
    .mockResolvedValueOnce("risk:0").mockResolvedValueOnce("approve")
    .mockResolvedValueOnce("risk:1").mockResolvedValueOnce("approve")
    .mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  const output = console.log.mock.calls.flat().join("\n");
  expect(output).toContain("待卸载");
  expect(output).toContain("已安装的受管内容（离线卸载）");
  expect(output).not.toMatch(/不支持|不适用|未安装/);
  expect(selections()).toEqual([["codex", "matrix-a"], ["cursor", "matrix-b"]]);
  expect(executeJobs.mock.calls[0][1].approvals.size).toBe(2);
});

it("does not enter execution or offer a missing target on an empty uninstall list", async () => {
  prompts.select.mockResolvedValueOnce("uninstall").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(console.log.mock.calls.flat().join("\n")).toContain("没有已核实的可卸载内容");
  expect(prompts.checkbox).not.toHaveBeenCalled();
  expect(executeJobs).not.toHaveBeenCalled();
});

it.each([false, true])("only loads stale cache after explicit consent=%s", async (consent) => {
  source.refreshPublicSource.mockRejectedValue(new Error("offline"));
  source.acquireCachedSource.mockReturnValue({ root, tag: "0.2.0", commit: "old" });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce(consent ? "cache" : "back").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(candidates()).toEqual(consent ? ["runtime"] : []);
});
it("shares an explicitly accepted cache with the other panel and keeps the warning", async () => {
  const release = vi.fn();
  source.refreshPublicSource.mockRejectedValue(new Error("offline"));
  source.acquireCachedSource.mockResolvedValue({ root, tag: "0.2.0", release });
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("cache")
    .mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(source.refreshPublicSource).toHaveBeenCalledOnce();
  expect(source.acquireCachedSource).toHaveBeenCalledOnce();
  expect(plugins.scanPluginCatalog).toHaveBeenCalledExactlyOnceWith(root, expect.arrayContaining(["codex", "claude-code"]));
  expect(console.log.mock.calls.flat().join("\n")).toContain("使用旧缓存 0.2.0（未确认最新）");
  expect(release).toHaveBeenCalledOnce();
});

it("first download failure returns without an install list", async () => {
  source.refreshPublicSource.mockRejectedValue(new Error("无法获取技能与插件源：网络不可用。"));
  source.acquireCachedSource.mockReturnValue(null);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive(); expect(candidates()).toEqual([]);
  const output = console.log.mock.calls.flat().join("\n");
  expect(output.match(/网络不可用/g)).toHaveLength(1);
  expect(output).not.toMatch(/。。|无法获取来源：无法/);
  expect(output).toContain("本地没有可用缓存");
});
it("uninstall needs neither remote source nor cache", async () => {
  source.refreshPublicSource.mockRejectedValue(new Error("must not fetch"));
  prompts.select.mockResolvedValueOnce("uninstall").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(source.remotePublicTag).not.toHaveBeenCalled();
  expect(source.refreshPublicSource).not.toHaveBeenCalled(); expect(source.acquireCachedSource).not.toHaveBeenCalled();
});

it.each(["back", "throw"])("releases the source when install selection ends via %s", async (action) => {
  const release = vi.fn().mockResolvedValue(undefined);
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0", commit: "abc", release });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  if (action === "throw") {
    const error = new Error("selection failed");
    prompts.checkbox.mockRejectedValueOnce(error);
    await expect(runInteractive()).rejects.toBe(error);
  } else await runInteractive();
  expect(release).toHaveBeenCalledExactlyOnceWith();
});
it.each([["skill", "plugin"], ["plugin", "skill"]])("syncs on first %s selection and shares the snapshot with %s", async (first, second) => {
  const snapshot = { root, tag: "0.3.0", commit: "abc", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce(first)
    .mockResolvedValueOnce("install").mockResolvedValueOnce(second).mockResolvedValueOnce("exit");
  await runInteractive();
  expect(source.remotePublicTag).not.toHaveBeenCalled();
  expect(source.refreshPublicSource).toHaveBeenCalledOnce();
  const [sync] = source.refreshPublicSource.mock.invocationCallOrder;
  expect(sync).toBeGreaterThan(prompts.select.mock.invocationCallOrder[1]);
  expect(sync).toBeLessThan(prompts.checkbox.mock.invocationCallOrder[0]);
  expect(source.acquireCachedSource).not.toHaveBeenCalled();
  expect(candidates()).toEqual(["runtime"]);
  expect(plugins.scanPluginCatalog).toHaveBeenCalledExactlyOnceWith(root, expect.arrayContaining(["codex", "claude-code"]));
  expect(snapshot.release).toHaveBeenCalledOnce();
});

it("pulls at most once per session across install panels", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });

  prompts.checkbox.mockResolvedValueOnce(["workflow"]).mockResolvedValueOnce(["codex"])
    .mockResolvedValueOnce(["workflow"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm")
    .mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(source.refreshPublicSource).toHaveBeenCalledTimes(1);
  expect(executeJobs).toHaveBeenCalledTimes(2);
});

it("releases a declined cache and retries on the next install attempt", async () => {
  const release = vi.fn().mockResolvedValue(undefined);
  source.refreshPublicSource.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ root, tag: "0.3.0", release: vi.fn() });
  source.acquireCachedSource.mockResolvedValue({ root, tag: "0.2.0", commit: "old", release });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("back")
    .mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(release).toHaveBeenCalledOnce();
  expect(source.refreshPublicSource).toHaveBeenCalledTimes(2);
  expect(candidates()).toEqual(["runtime"]);
});

it("releases the pending cache lease when the user interrupts the fallback prompt", async () => {
  const release = vi.fn();
  const interrupt = Object.assign(new Error("cancelled"), { name: "ExitPromptError" });
  source.refreshPublicSource.mockRejectedValue(new Error("offline"));
  source.acquireCachedSource.mockResolvedValue({ root, tag: "0.2.0", release });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockRejectedValueOnce(interrupt);
  await expect(runInteractive()).rejects.toBe(interrupt);
  expect(release).toHaveBeenCalledOnce();
  expect(prompts.checkbox).not.toHaveBeenCalled();
});

it.each(["menu", "list", "skill", "plugin", "skill-confirm", "plugin-confirm"])(
  "reports an ordinary %s prompt error without pretending the user quit",
  async (step) => {
    const error = new Error("terminal failed");
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const release = vi.fn();
    source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0", release });
    plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });
    prompts.select.mockResolvedValue("exit");
    if (step === "menu") prompts.select.mockRejectedValueOnce(error);
    else if (step === "list") {
      prompts.select.mockResolvedValueOnce("list").mockResolvedValueOnce("search");
      prompts.input.mockRejectedValueOnce(error);
    } else {
      const plugin = step.startsWith("plugin");
      prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce(plugin ? "plugin" : "skill");
      if (step.endsWith("-confirm")) {
        prompts.checkbox.mockResolvedValueOnce([plugin ? "workflow" : "runtime"]).mockResolvedValueOnce(["codex"]);
        prompts.select.mockRejectedValueOnce(error);
      } else prompts.checkbox.mockRejectedValueOnce(error);
    }

    expect(await runCli([])).toBe(1);
    expect(stderr.mock.calls.flat().join(" ")).toContain(error.message);
    expect(console.log.mock.calls.flat().join("\n")).not.toContain("Bye!");
    expect(release).toHaveBeenCalledTimes(["menu", "list"].includes(step) ? 0 : 1);
    expect(executeJobs).not.toHaveBeenCalled();
  },
);

it("quits immediately on Ctrl+C during confirmation and releases the active source once", async () => {
  const release = vi.fn();
  const interrupted = Object.assign(new Error("cancelled"), { name: "ExitPromptError" });
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0", release });
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill")
    .mockRejectedValueOnce(interrupted).mockResolvedValue("exit");
  expect(await runCli([])).toBe(0);
  expect(prompts.select).toHaveBeenCalledTimes(3);
  expect(prompts.checkbox).toHaveBeenCalledTimes(2);
  expect(prompts.input).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
});

it("summarizes each final outcome once when some retries succeed and others are exhausted", async () => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex", "cursor", "opencode", "pi"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill")
    .mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  executeJobs.mockImplementationOnce(async jobs => [
    result(jobs[0]), result(jobs[1], "success", 2),
    result(jobs[2], "failed", 3, "failure-3"), result(jobs[3], "skipped", 2, "conflict"),
  ]);
  await runInteractive();
  expect(executeJobs).toHaveBeenCalledOnce();
  const output = console.log.mock.calls.flat().join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  expect(output.match(/安装结果/g)).toHaveLength(1);
  expect(output).toMatch(/Codex +runtime +已安装/);
  expect(output).toMatch(/Cursor +runtime +已安装/);
  expect(output).toMatch(/OpenCode +runtime +失败 +.*共尝试 3 次.*failure-3/);
  expect(output).toMatch(/Pi +runtime +已跳过 +.*共尝试 2 次.*conflict/);
  expect(output).toContain("已安装 2 项，失败 1 项，已跳过 1 项");
  expect(prompts.input).toHaveBeenCalledOnce();
});

it("stops retrying once the remaining failure becomes permanent", async () => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill")
    .mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  executeJobs.mockImplementationOnce(async jobs => [result(jobs[0], "skipped", 2, "conflict")]);
  await runInteractive();
  expect(executeJobs).toHaveBeenCalledOnce();
  const output = console.log.mock.calls.flat().join("\n");
  expect(output).not.toContain("第 2 次重试");
  expect(output).toContain("conflict");
  expect(output).not.toContain("temporary");
});

it("steps back through plugin selection, tools and confirmation", async () => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.1.0", commit: "abcdef1234", release: vi.fn() });
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });

  prompts.checkbox.mockResolvedValueOnce(["workflow"])
    .mockResolvedValueOnce(["__back__"])
    .mockResolvedValueOnce(["workflow"])
    .mockResolvedValueOnce(["codex"])
    .mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin")
    .mockResolvedValueOnce("back").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  const pluginStep = prompts.checkbox.mock.calls[0][0];
  const toolStep = prompts.checkbox.mock.calls[1][0];
  const confirmStep = prompts.select.mock.calls[2][0];
  expect(pluginStep.choices.find(choice => choice.value === "workflow").checked).toBe(true);
  expect(pluginStep.choices.find(choice => choice.value === "__back__").name).toBe("↩ 返回主菜单");
  expect(toolStep.choices.find(choice => choice.value === "__back__").name).toBe("↩ 上一步");
  expect(confirmStep.choices.find(choice => choice.value === "back").name).toBe("↩ 上一步");
  expect(executeJobs).toHaveBeenCalledTimes(1);
});

it.each([
  ["install", "skill", "success", 1],
  ["install", "skill", "retry", 2],
  ["install", "skill", "failure", 3],
  ["uninstall", "skill", "success", 1],
  ["uninstall", "skill", "failure", 1],
  ["install", "plugin", "success", 1],
  ["install", "plugin", "failure", 1],
  ["uninstall", "plugin", "success", 1],
  ["uninstall", "plugin", "failure", 1],
])("waits for Enter and returns to the main menu after %s %s (%s)", async (action, kind, outcome, attempts) => {
  const uninstall = action === "uninstall";
  const failed = outcome === "failure";
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0", release: vi.fn() });
  executeJobs.mockImplementationOnce(async jobs => jobs.map(job => result(job, failed ? "failed" : "success", attempts, "test error")));
  if (kind === "skill") {
    if (uninstall) {
      const dir = join(root, "home/.codex/skills/menu-case");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), "---\nname: menu-case\nmanaged-by: luminae-helper\n---\nbody");
    }
    prompts.checkbox.mockResolvedValueOnce([uninstall ? "codex" : "runtime"])
      .mockResolvedValueOnce([uninstall ? "dir:menu-case" : "codex"]);
  } else {
    plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });
    plugins.scanInstalledPlugins.mockImplementation(host => ({ issues: [], items: host === "codex" ? [{ name: "workflow" }] : [] }));
    prompts.checkbox.mockResolvedValueOnce([uninstall ? "codex" : "workflow"])
      .mockResolvedValueOnce([uninstall ? "workflow" : "codex"]);
  }
  prompts.select.mockResolvedValueOnce(action).mockResolvedValueOnce(kind);
  if (uninstall && kind === "skill") prompts.select.mockResolvedValueOnce("risk:0").mockResolvedValueOnce("approve");
  prompts.select.mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(executeJobs).toHaveBeenCalledOnce();
  const output = console.log.mock.calls.flat().join("\n");
  expect(output).toContain(uninstall ? "卸载结果" : "安装结果");
  if (failed) expect(output).toContain("test error");
  expect(prompts.input).toHaveBeenCalledOnce();
  expect(prompts.input.mock.calls[0][0].message).toBe("按回车返回主菜单…");
  if (attempts > 1) expect(output).toContain(`共尝试 ${attempts} 次`);
  expect(prompts.select.mock.calls.at(-1)[0].message).toBe("选择操作:");
  expect(prompts.input.mock.invocationCallOrder[0]).toBeLessThan(prompts.select.mock.invocationCallOrder.at(-1));
});

it("uninstalls a managed plugin after confirming the host", async () => {
  plugins.scanInstalledPlugins.mockImplementation(host => ({ issues: [], items: host === "codex" ? [{ name: "workflow" }] : [] }));

  prompts.checkbox.mockResolvedValueOnce(["codex"]).mockResolvedValueOnce(["workflow"]);
  prompts.select.mockResolvedValueOnce("uninstall").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual([["codex", "workflow"]]);
});

it("uninstalls several plugins across hosts in one pass", async () => {
  plugins.scanInstalledPlugins.mockImplementation(host => ({
    issues: [], items: host === "codex" ? [{ name: "a" }, { name: "b" }] : [{ name: "c" }],
  }));
  executeJobs.mockImplementationOnce(async jobs => jobs.map(job => job.plan.target.id === "b" ? result(job, "failed", 1, "boom") : result(job)));
  prompts.checkbox.mockResolvedValueOnce(["codex", "claude-code"])
    .mockResolvedValueOnce(["a", "b"]).mockResolvedValueOnce(["c"]);
  prompts.select.mockResolvedValueOnce("uninstall").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual([["codex", "a"], ["codex", "b"], ["claude-code", "c"]]);
  const output = console.log.mock.calls.flat().join("\n");
  expect(output).toContain("待卸载内容");
  expect(output).toContain("说明");
  expect(output).not.toContain("安装方式");
  expect(output).not.toContain("正在卸载");
  expect(output).toContain("boom");
});

it("steps back through plugin uninstall hosts, plugins and confirmation", async () => {
  plugins.scanInstalledPlugins.mockImplementation(host => ({
    issues: [], items: host === "codex" ? [{ name: "a" }] : [{ name: "c" }],
  }));

  prompts.checkbox.mockResolvedValueOnce(["codex", "claude-code"])
    .mockResolvedValueOnce(["a"]).mockResolvedValueOnce(["__back__"])
    .mockResolvedValueOnce(["__back__"]).mockResolvedValueOnce(["codex", "claude-code"])
    .mockResolvedValueOnce(["a"]).mockResolvedValueOnce(["c"]).mockResolvedValueOnce(["c"]);
  prompts.select.mockResolvedValueOnce("uninstall").mockResolvedValueOnce("plugin")
    .mockResolvedValueOnce("back").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual([["codex", "a"], ["claude-code", "c"]]);
  const pluginStep = prompts.checkbox.mock.calls[2][0];
  const confirmStep = prompts.select.mock.calls[2][0];
  expect(pluginStep.choices.find(choice => choice.value === "__back__").name).toBe("↩ 上一步");
  expect(confirmStep.choices[0].value).toBe("confirm");
  expect(confirmStep.choices.find(choice => choice.value === "back").name).toBe("↩ 上一步");
});

it("installs plugins immediately after choosing plugins and hosts", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "workflow", hosts: ["codex"] }] });

  prompts.checkbox.mockResolvedValueOnce(["workflow"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(source.refreshPublicSource).toHaveBeenCalledTimes(1);
  expect(selections()).toEqual([["codex", "workflow"]]);
  expect(plugins.pluginJob).toHaveBeenCalledWith(expect.objectContaining({ id: "workflow", toolId: "codex", snapshot }));
});

it("offers the aggregated plugin catalog before host selection", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "ai-development-workflow", hosts: ["codex", "claude-code"] }] });
  prompts.checkbox.mockResolvedValueOnce(["ai-development-workflow"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  const selection = prompts.checkbox.mock.calls.find(([config]) => config.message === "选择插件:")[0];
  expect(selection.choices.filter(choice => choice.value && !choice.value.startsWith("__"))
    .map(choice => choice.value)).toEqual(["ai-development-workflow"]);
  expect(selection.choices.some(choice => choice.value === "__next__")).toBe(true);
  expect(prompts.checkbox.mock.calls[1][0].message).toBe("选择工具:");
  expect(prompts.checkbox.mock.calls[1][0].choices.some(choice => choice.value === "__next__")).toBe(true);
  expect(selections()).toEqual([["codex", "ai-development-workflow"]]);
  expect(plugins.pluginJob).toHaveBeenCalledWith(expect.objectContaining({ id: "ai-development-workflow", toolId: "codex", snapshot }));
  expect(snapshot.release).toHaveBeenCalled();
});

it("installs a plugin in the selected compatible host", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "ai-development-workflow", hosts: ["codex", "claude-code"] }] });
  prompts.checkbox.mockResolvedValueOnce(["ai-development-workflow"]).mockResolvedValueOnce(["claude-code"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual([["claude-code", "ai-development-workflow"]]);
  expect(plugins.pluginJob).toHaveBeenCalledWith(expect.objectContaining({ id: "ai-development-workflow", toolId: "claude-code", snapshot }));
});

it("installs every selected plugin into every selected host", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [
    { name: "a", version: "1.0.0", hosts: ["codex", "claude-code"] },
    { name: "b", version: "2.0.0", hosts: ["codex", "claude-code"] },
  ] });

  prompts.checkbox.mockResolvedValueOnce(["a", "b"]).mockResolvedValueOnce(["codex", "claude-code"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual([
    ["codex", "a"], ["codex", "b"],
    ["claude-code", "a"], ["claude-code", "b"],
  ]);
  const resultTable = console.log.mock.calls.map(([line]) => String(line)).join("\n");
  expect(resultTable).toContain("待安装内容");
  expect(resultTable).toContain("安装结果");
});

it("installs only supported combinations and reports skipped ones with reasons", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [
    { name: "a", version: "1.0.0", hosts: ["codex"] },
    { name: "b", version: "2.0.0", hosts: ["claude-code"] },
  ] });

  prompts.checkbox.mockResolvedValueOnce(["a", "b"]).mockResolvedValueOnce(["codex", "claude-code"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual([
    ["codex", "a"],
    ["claude-code", "b"],
  ]);
  const output = console.log.mock.calls.map(([line]) => String(line)).join("\n");
  expect(output).toContain("不支持");
  expect(output).toContain("该工具清单中没有此插件");
  expect(output).toContain("已跳过 2 项");
});

it("stops when the selection has no supported combination", async () => {
  const snapshot = { root: "/fixture/snapshot", tag: "0.1.0", commit: "abcdef1234", release: vi.fn() };
  source.refreshPublicSource.mockResolvedValue(snapshot);
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "a", version: "1.0.0", hosts: ["codex"] }] });
  prompts.checkbox.mockResolvedValueOnce(["a"]).mockResolvedValueOnce(["claude-code"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(executeJobs).not.toHaveBeenCalled();
  const host = prompts.checkbox.mock.calls[1][0].choices.find(choice => choice.value === "claude-code");
  expect(host.disabled).toContain("没有可安装的组合");
});

it("does not turn an unreadable inventory into an empty installed list", async () => {
  inventory.collectInstalled.mockReturnValue({ rows: [], issues: ["scan error"], status: "failed" });
  prompts.select.mockResolvedValueOnce("list").mockResolvedValueOnce("back").mockResolvedValueOnce("exit");
  await runInteractive();
  const log = console.log.mock.calls.flat().join("\n");
  expect(log).toContain("无法读取已安装内容");
  expect(log).not.toContain("没有检测到");
  expect(executeJobs).not.toHaveBeenCalled();
});

it("labels cached rows as stale after a failed rescan without losing the operation result", async () => {
  inventory.collectInstalled.mockReturnValueOnce({
    rows: [{ type: "插件", name: "prior", tool: "Codex", mode: "market", market: "luminae-helper", scope: "user", version: "未知" }],
    status: "complete", issues: [],
  }).mockImplementationOnce(() => { throw new Error("scan error"); });
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: [{ name: "demo", hosts: ["codex"] }] });

  prompts.checkbox.mockResolvedValueOnce(["demo"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin")
    .mockResolvedValueOnce("confirm").mockResolvedValueOnce("list").mockResolvedValueOnce("back").mockResolvedValueOnce("exit");
  await runInteractive();
  const log = console.log.mock.calls.flat().join("\n");
  expect(log).toContain("已安装 1 项");
  const installed = prompts.select.mock.calls.find(([config]) => config.message.startsWith("查看已安装"));
  expect(installed[0].choices.some(row => row.name.includes("prior（可能过期）"))).toBe(true);
  expect(log).toContain("scan error");
  expect(inventory.collectInstalled).toHaveBeenCalledTimes(2);
});

it("retains only the affected previous rows when a single host cannot be read", () => {
  const skill = { kind: "skill", mode: "dir", toolId: "codex", id: "demo", path: join(root, "skill") };
  const plugin = { kind: "plugin", mode: "market", toolId: "codex", id: "demo", market: "luminae-helper", scope: "user" };
  inventory.collectInstalled.mockReturnValue({
    rows: [], status: "partial", issues: ["broken registry"],
    scans: [{ kind: "plugin", toolId: "codex", status: "failed", issues: ["broken registry"] }],
  });
  const refreshed = refreshInstalled({ rows: [skill, plugin] });
  expect(refreshed.status).toBe("partial");
  expect(refreshed.rows).toEqual([{ ...plugin, stale: true }]);
  expect(plugin).not.toHaveProperty("stale");
});

it("shows per-host candidate versions only for their respective plugin previews", async () => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  plugins.scanPluginCatalog.mockReturnValue({
    issues: [], items: [{ name: "demo", hosts: ["codex", "claude-code"], versions: { codex: "1.0.1", "claude-code": "1.0.2" } }],
  });
  prompts.checkbox.mockResolvedValueOnce(["demo"]).mockResolvedValueOnce(["codex", "claude-code"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("exit");
  await runInteractive();
  const log = console.log.mock.calls.flat().join("\n");
  expect(log).toMatch(/Codex +demo +待安装 · 1\.0\.1/);
  expect(log).toMatch(/Claude Code +demo +待安装 · 1\.0\.2/);
  expect(executeJobs).not.toHaveBeenCalled();
});

it("excludes unreadable plugin sources without losing the verified host", async () => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  plugins.scanPluginCatalog.mockReturnValue({
    issues: ["Claude Code 清单损坏"], items: [{ name: "demo", hosts: ["codex"] }],
    coverage: { codex: "complete", "claude-code": "failed" },
  });
  prompts.checkbox.mockResolvedValueOnce(["demo"]).mockResolvedValueOnce(["codex"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin").mockResolvedValueOnce("exit");
  await runInteractive();
  const choices = prompts.checkbox.mock.calls[1][0].choices.map(row => row.value);
  expect(choices).toContain("codex");
  expect(choices).not.toContain("claude-code");
  expect(console.log.mock.calls.flat().join("\n")).toContain("Claude Code 清单损坏");
});

it.each([false, true])("protects a historical item independently in a mixed cached install (approve=%s)", async consent => {
  const release = vi.fn();
  const directory = join(root, "home/.codex/skills/runtime");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), "---\nname: runtime\nmanaged-by: luminae-helper\n---\nold");
  source.refreshPublicSource.mockRejectedValue(new Error("offline"));
  source.acquireCachedSource.mockResolvedValue({ root, tag: "0.1.0", release });
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex", "cursor"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("cache");
  if (consent) prompts.select.mockResolvedValueOnce("risk:0").mockResolvedValueOnce("approve");
  prompts.select.mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual(consent ? [["codex", "runtime"], ["cursor", "runtime"]] : [["cursor", "runtime"]]);
  const [jobs, { approvals }] = executeJobs.mock.calls[0];
  expect(approvals.size).toBe(consent ? 1 : 0);
  if (consent) expect(approvals.get(jobs[0])).toMatch(/^[\da-f]{64}$/);
  expect(approvals.has(jobs.at(-1))).toBe(false);
  const output = console.log.mock.calls.flat().join("\n");
  expect(output).toContain("旧缓存");
  expect(output).toContain("历史安装缺少可信基线");
  expect(release).toHaveBeenCalledOnce();
});

it("discards a protected confirmation on returning to tool selection", async () => {
  const directory = join(root, "home/.codex/skills/runtime");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), "---\nname: runtime\nmanaged-by: luminae-helper\n---\nold");
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.1.0" });
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex"])
    .mockResolvedValueOnce(["codex", "cursor"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill")
    .mockResolvedValueOnce("risk:0").mockResolvedValueOnce("approve")
    .mockResolvedValueOnce("back").mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual([["cursor", "runtime"]]);
  expect(executeJobs.mock.calls[0][1].approvals.size).toBe(0);
  expect(inventory.collectInstalled).toHaveBeenCalledTimes(2);
});

it("preserves explicit empty selection, query and cursor on back but clears them in a new flow", async () => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill")
    .mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockImplementationOnce(async config => {
    config.onChange({ selected: [], query: "cod", active: "codex" });
    return ["__back__"];
  }).mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["__back__"]).mockResolvedValueOnce(["__back__"]);
  await runInteractive();
  const restored = prompts.checkbox.mock.calls[3][0];
  expect(restored.initialQuery).toBe("cod");
  expect(restored.initialActive).toBe("codex");
  expect(restored.choices.some(choice => choice.checked)).toBe(false);
  const fresh = prompts.checkbox.mock.calls[5][0];
  expect(fresh.initialQuery).toBeUndefined();
  expect(fresh.choices[0].checked).toBe(true);
  expect(inventory.collectInstalled).toHaveBeenCalledOnce();
  expect(executeJobs).not.toHaveBeenCalled();
});

it.each(["update", "new", "manual"])("executes only exact checked targets after %s filtering", async scope => {
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  plugins.scanPluginCatalog.mockReturnValue({ issues: [], items: ["a", "b"].map(name => ({
    name, hosts: ["codex", "claude-code"],
  })) });
  plugins.pluginJob.mockImplementation(async ({ id, toolId, action }) => ({
    plan: {
      target: { toolId, id, kind: "plugin", mode: "market", market: "luminae-helper", scope: "user" },
      local: (id === "a") === (toolId === "codex") ? { version: "1.0.0" } : null,
      action, steps: ["register"], record: true, risks: [],
    },
  }));
  prompts.checkbox.mockResolvedValueOnce(["a", "b"]).mockResolvedValueOnce(["codex", "claude-code"]);
  if (scope === "manual") prompts.checkbox.mockResolvedValueOnce(["0", "3"]);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("plugin")
    .mockResolvedValueOnce("adjust").mockResolvedValueOnce(scope).mockResolvedValueOnce("confirm").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(selections()).toEqual(scope === "new" ? [["codex", "b"], ["claude-code", "a"]] : [["codex", "a"], ["claude-code", "b"]]);
  expect(executeJobs).toHaveBeenCalledOnce();
});

it("shows source metadata on demand and keeps the chosen snapshot across installation flows", async () => {
  const release = vi.fn();
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0", release });
  source.remotePublicTag.mockResolvedValue("0.4.0");
  source.readCachedSource.mockReturnValue({ tag: "0.3.0" });
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ version: "3.0.0" }) });
  vi.stubGlobal("fetch", request);
  prompts.select.mockResolvedValueOnce("install").mockResolvedValueOnce("skill")
    .mockResolvedValueOnce("list").mockResolvedValueOnce("check").mockResolvedValueOnce("back")
    .mockResolvedValueOnce("install").mockResolvedValueOnce("skill").mockResolvedValueOnce("exit");
  await runInteractive();
  expect(request).toHaveBeenCalledOnce();
  expect(source.remotePublicTag).toHaveBeenCalledOnce();
  expect(source.refreshPublicSource).toHaveBeenCalledOnce();
  expect(inventory.collectInstalled).toHaveBeenCalledOnce();
  expect(console.log.mock.calls.flat().join("\n")).toContain("最新来源 0.4.0，本次仍使用 0.3.0");
  expect(release).toHaveBeenCalledOnce();
});

it("filters and searches the local list, rescanning only on explicit refresh", async () => {
  for (const tool of ["cursor", "codex"]) {
    const dir = join(root, "home", "." + tool, "skills", "runtime");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: Runtime\nmanaged-by: luminae-helper\n---\nold");
  }
  prompts.input.mockResolvedValueOnce("RUNTIME");
  for (const value of ["list", "search", "tool", "codex", "kind", "skill", "refresh", "back", "exit"]) {
    prompts.select.mockResolvedValueOnce(value);
  }
  await runInteractive();
  const [last] = prompts.select.mock.calls.at(-2);
  expect(last.message).toContain("1 / 2");
  expect(last.choices.at(-1).name).toContain("Codex");
  expect(inventory.collectInstalled).toHaveBeenCalledTimes(2);
  expect(source.refreshPublicSource).not.toHaveBeenCalled();
  expect(source.remotePublicTag).not.toHaveBeenCalled();
  expect(executeJobs).not.toHaveBeenCalled();
});

it.each(["missing", "removed", "cancel", "confirmed"])("limits operations from the installed list to the selected item (%s)", async situation => {
  const directory = join(root, "home/.codex/skills/runtime");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), "---\nname: runtime\nmanaged-by: luminae-helper\n---\nold");
  const release = vi.fn();
  source.refreshPublicSource.mockResolvedValue({ root: situation === "removed" ? join(root, "no-candidate") : root, tag: "0.3.0", release });
  prompts.select.mockResolvedValueOnce("list").mockImplementationOnce(async config => {
    if (situation === "missing") rmSync(directory, { recursive: true });
    return config.choices.at(-1).value;
  }).mockResolvedValueOnce("install");
  if (situation === "cancel") prompts.select.mockResolvedValueOnce("back");
  if (situation === "confirmed") {
    prompts.select.mockResolvedValueOnce("risk:0").mockResolvedValueOnce("approve").mockResolvedValueOnce("confirm");
  } else prompts.select.mockResolvedValueOnce("back");
  prompts.select.mockResolvedValueOnce("exit");
  await runInteractive();
  expect(release).toHaveBeenCalledOnce();
  expect(prompts.checkbox).not.toHaveBeenCalled();
  if (situation === "confirmed") {
    expect(selections()).toEqual([["codex", "runtime"]]);
    expect(prompts.input).toHaveBeenCalledOnce();
    expect(inventory.collectInstalled).toHaveBeenCalledTimes(2);
  } else {
    expect(executeJobs).not.toHaveBeenCalled();
    expect(prompts.input).not.toHaveBeenCalled();
    expect(inventory.collectInstalled).toHaveBeenCalledOnce();
    const [menu] = prompts.select.mock.calls.at(-2);
    expect(menu.default).toBe(menu.choices.at(-1).value);
  }
});

it("releases an invalidated lease and stops that action until a subsequent install", async () => {
  const release = vi.fn();
  const verify = vi.fn(() => { throw new Error("快照已失效"); });
  const fresh = vi.fn();
  source.refreshPublicSource.mockResolvedValueOnce({ root, tag: "0.1.0", verify, release })
    .mockResolvedValueOnce({ root, tag: "0.2.0", release: fresh });
  for (const step of ["install", "skill", "install", "skill", "install", "skill", "exit"]) {
    prompts.select.mockResolvedValueOnce(step);
  }
  await runInteractive();
  expect(verify).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(fresh).toHaveBeenCalledOnce();
  expect(source.refreshPublicSource).toHaveBeenCalledTimes(2);
  expect(prompts.checkbox).toHaveBeenCalledTimes(2);
  expect(console.log.mock.calls.flat().join("\n")).toContain("快照已失效");
  expect(executeJobs).not.toHaveBeenCalled();
});

it("does not apply default installation choices to a host with unreadable targets", async () => {
  inventory.collectInstalled.mockReturnValue({
    rows: [], status: "partial", issues: ["Codex 技能目录读取失败"],
    scans: [{ kind: "skill", toolId: "codex", mode: "dir", status: "failed", issues: ["cannot scan"] }],
  });
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex", "cursor"]);
  for (const action of ["install", "skill", "confirm", "exit"]) prompts.select.mockResolvedValueOnce(action);
  await runInteractive();
  expect(selections()).toEqual([["cursor", "runtime"]]);
});

it("does not execute or wait for results when all selected items are blocked", async () => {
  const path = join(root, "home/.codex/skills/runtime");
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), "third-party");
  source.refreshPublicSource.mockResolvedValue({ root, tag: "0.3.0" });
  prompts.checkbox.mockResolvedValueOnce(["runtime"]).mockResolvedValueOnce(["codex"]);
  for (const action of ["install", "skill", "home", "exit"]) prompts.select.mockResolvedValueOnce(action);
  await runInteractive();
  const choices = prompts.select.mock.calls[2][0].choices.map(choice => choice.value);
  expect(choices).not.toContain("confirm");
  expect(choices).not.toContain("risk:0");
  expect(executeJobs).not.toHaveBeenCalled();
  expect(prompts.input).not.toHaveBeenCalled();
  expect(inventory.collectInstalled).toHaveBeenCalledOnce();
});

it("shows every cell as vertical details if the table is wider than the terminal", async () => {
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "columns", { value: 40, configurable: true });
  try {
    const { printTable } = await import("../src/lib/ui-output.js");
    const path = "很长的中文路径/luminae-helper/operation/backup/完整说明";
    printTable("结果", ["内容", "说明"], [["runtime", path]]);
    const output = console.log.mock.calls.flat().join("\n");
    expect(output).toContain("  内容  runtime");
    expect(output).toContain("  说明  " + path);
  } finally {
    if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
    else delete process.stdout.isTTY;
    if (columns) Object.defineProperty(process.stdout, "columns", columns);
    else delete process.stdout.columns;
  }
});

it.each([["install", "安装 / 更新"], ["uninstall", "待收尾"]])("directs a pending %s row to its matching entry", async (action, hint) => {
  const row = { kind: "plugin", toolId: "codex", id: "x", mode: "market", market: "luminae-helper", scope: "user" };
  inventory.collectInstalled.mockReturnValue({ rows: [row], issues: [], status: "complete" });
  source.refreshPublicSource.mockResolvedValue({ root, tag: "1.0.0" });
  plugins.pluginJob.mockResolvedValue({ plan: { action, target: row, pending: "op" } });
  prompts.select.mockResolvedValueOnce("list").mockImplementationOnce(async config => config.choices.at(-1).value)
    .mockResolvedValueOnce(action).mockResolvedValueOnce("back").mockResolvedValueOnce("exit");
  await runInteractive();
  const message = console.log.mock.calls.flat().find(line => String(line).includes("原操作尚未完成"));
  expect(message).toContain(hint);
  expect(executeJobs).not.toHaveBeenCalled();
});
