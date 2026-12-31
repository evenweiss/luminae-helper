import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { executeJobs } from "../src/lib/executor.js";
import { pluginJob } from "../src/lib/plugin-job.js";
import { scanInstalledPlugins } from "../src/lib/plugin-inventory.js";
import { runPluginCommand } from "../src/lib/codex-plugin.js";
import { inspectTree } from "../src/lib/content.js";
import { digest, pendingOperations, prepareWork, readTargetRecord, workPath, writeRecord } from "../src/lib/installation-record.js";

const fake = vi.hoisted(() => ({ run: vi.fn(), refresh: vi.fn() }));
vi.mock("../src/lib/public-source.js", () => ({ refreshPublicSource: fake.refresh }));
vi.mock("node:child_process", () => {
  const execFile = () => {};
  execFile[Symbol.for("nodejs.util.promisify.custom")] = (command, args) =>
    command === "where.exe" ? Promise.resolve({ stdout: `C:\\fake\\${args[0]}.exe\n` }) : fake.run(command, args);
  return { execFile };
});

let root, home, source, settings, state;

function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

function plugin(id, version = "1.0.0") {
  const path = join(source, "plugins", id);
  for (const manifest of [".codex-plugin", ".claude-plugin", ".cursor-plugin"]) {
    write(join(path, manifest, "plugin.json"), { name: id, version });
  }
  write(join(path, "plugin.yaml"), `name: ${id}\nversion: ${version}\n`);
  write(join(path, "package.json"), { name: id, version, pi: {} });
  return path;
}

function catalog(names) {
  for (const claude of [false, true]) {
    const file = claude ? ".claude-plugin/marketplace.json" : ".agents/plugins/marketplace.json";
    write(join(source, file), {
      name: "fixture",
      owner: { name: "Fixture" },
      plugins: names.map(name => ({
        name, source: claude ? `./plugins/${name}` : { source: "local", path: `./plugins/${name}` },
      })),
    });
  }
}

function fakeNative(bin, args) {
  const [command, action, target, path] = args;
  if (state.missing) throw Object.assign(new Error("unavailable"), { code: "ENOENT" });
  if (command === "--version") return { stdout: "1.0.0" };
  if (command === "plugins") {
    const dir = join(home, ".hermes/plugins", target);
    if (action === "show") return { stdout: `${target} v1.0.0\nStatus: ${state.enabled ? "enabled" : "disabled"}\n` };
    state.changes.push(action);
    if (action === "remove") rmSync(dir, { recursive: true });
    state.enabled = action === "enable" && !state.disabled;
    return { stdout: "" };
  }
  if (command === "install" || command === "remove") {
    state.changes.push(command);
    if (command === "install") write(settings, { packages: [{ source: action }] });
    else if (!state.keepRegistration) write(settings, { packages: [] });
    if (state.timeout) throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    return { stdout: "" };
  }
  if (command !== "plugin") throw new Error(`unexpected command ${command}`);
  const json = data => ({ stdout: JSON.stringify(data) });
  const claude = bin.includes("claude");
  const file = claude ? ".claude-plugin/marketplace.json" : ".agents/plugins/marketplace.json";
  if (action === "marketplace") {
    if (target === "list") {
      const markets = [...state.markets].map(([name, path]) => claude
        ? { name, path, source: "directory" }
        : { name, root: path, marketplaceSource: { sourceType: "local", source: path } });
      return json(claude ? markets : { marketplaces: markets });
    }
    if (target !== "add") throw new Error("unexpected marketplace action");
    const { name } = JSON.parse(readFileSync(join(path, file), "utf8"));
    state.changes.push("marketplace");
    state.markets.set(name, path);
    return json(claude ? { outcome: "ok", marketplace: name } : { marketplaceName: name, installedRoot: path });
  }
  if (action === "list") {
    const installed = [...state.installed].map(([id, version]) => claude
      ? { id, version, scope: "user" } : { pluginId: id, installed: true, version });
    return json(claude ? installed : { installed });
  }
  const [id, market] = target.split("@");
  const directory = state.markets.get(market);
  state.changes.push(action);
  if (state.rejected) throw new Error("host rejected");
  const cache = join(home, claude ? ".claude" : ".codex", "plugins/cache", market, id);
  rmSync(cache, { recursive: true, force: true });
  if (action === "remove" || action === "uninstall") state.installed.delete(target);
  else {
    const catalog = JSON.parse(readFileSync(join(directory, file), "utf8"));
    const found = catalog.plugins.find(item => item.name === id);
    const path = claude ? found.source : found.source.path;
    const manifest = claude ? ".claude-plugin/plugin.json" : ".codex-plugin/plugin.json";
    const { version } = JSON.parse(readFileSync(join(directory, path, manifest), "utf8"));
    cpSync(join(directory, path), join(cache, version), { recursive: true });
    state.installed.set(target, version);
  }
  if (claude) {
    write(join(home, ".claude/plugins/installed_plugins.json"), {
      plugins: Object.fromEntries([...state.installed].map(([id, version]) => [id, [{ scope: "user", version }]])),
    });
  } else {
    write(join(home, ".codex/config.toml"),
      [...state.installed].map(([id]) => `[plugins."${id}"]\nenabled = true\n`).join("\n"));
  }
  return json({ outcome: "ok", pluginId: target, version: state.installed.get(target) });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-job-")));
  home = join(root, "home");
  source = join(root, "catalog");
  settings = join(home, ".pi/agent/settings.json");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  state = { changes: [], markets: new Map(), installed: new Map() };
  plugin("a");
  plugin("b");
  catalog(["a", "b"]);
  fake.refresh.mockReset().mockResolvedValue({ root: source, tag: "1.0.0", commit: "a".repeat(40), release: async () => {} });
  fake.run.mockReset().mockImplementation(async (...args) => fakeNative(...args));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const command = (host, action = "install", id = "a", ...args) => runPluginCommand([action, id, "--tool", host, ...args]);
const local = (host, dir = source) => command(host, "install", "a", "--source", dir);

it.each(["cursor", "hermes-agent", "pi"])("installs a collection through the %s directory protocol with no public fetch", async host => {
  await local(host);
  await local(host);
  expect(fake.refresh).not.toHaveBeenCalled();
  expect(state.changes).toEqual({ cursor: [], "hermes-agent": ["enable"], pi: ["install"] }[host]);
  expect(fake.run.mock.calls.some(([, args]) => args[0] === "plugin")).toBe(false);
  await command(host, "uninstall");
  expect(pendingOperations().items).toEqual([]);
});

it.each(["hermes-agent", "pi", "claude-code", "codex"])("does not replace files before detecting a missing %s command", async host => {
  state.missing = true;
  await expect(local(host, join(source, "plugins/a"))).rejects.toThrow();
  expect(state.changes).toEqual([]);
  expect(pendingOperations().items).toEqual([]);
  const path = {
    "hermes-agent": ".hermes/plugins/a", pi: ".local/share/luminae-helper/pi-packages/a",
    codex: ".local/share/luminae-helper/codex-marketplaces", "claude-code": ".local/share/luminae-helper/claude-code-marketplaces",
  }[host];
  expect(existsSync(join(home, path))).toBe(false);
});

it("retains a failed Hermes registration for targeted recovery without recopying", async () => {
  state.disabled = true;
  await expect(command("hermes-agent")).rejects.toThrow();
  const [record] = pendingOperations().items;
  expect(record.target).toMatchObject({ toolId: "hermes-agent", id: "a" });
  expect(readTargetRecord("baseline", record.target)).toBeNull();
  state.disabled = false;
  await command("hermes-agent");
  expect(state.changes).toEqual(["enable", "enable"]);
  expect(pendingOperations().items).toEqual([]);
  expect(readTargetRecord("baseline", record.target)).toBeTruthy();
});

it("does not delete a Pi package while the host still registers it", async () => {
  await command("pi");
  state.keepRegistration = true;
  await expect(command("pi", "uninstall")).rejects.toThrow();
  const dir = join(home, ".local/share/luminae-helper/pi-packages/a");
  expect(existsSync(dir)).toBe(true);
  expect(pendingOperations().items).toHaveLength(1);
  state.keepRegistration = false;
  write(settings, { packages: [] });
  state.missing = true;
  await command("pi", "uninstall");
  expect(state.changes).toEqual(["install", "remove"]);
  expect(existsSync(dir)).toBe(false);
});

it("reads back Pi settings after a timeout and never repeats a successful registration", async () => {
  state.timeout = true;
  await command("pi");
  await command("pi");
  expect(state.changes).toEqual(["install"]);
  expect(pendingOperations().items).toEqual([]);
});

it("refuses to write when Pi registration evidence is unreadable", async () => {
  write(settings, "bad");
  await expect(command("pi")).rejects.toThrow();
  expect(state.changes).toEqual([]);
  expect(existsSync(join(home, ".local/share/luminae-helper/pi-packages/a"))).toBe(false);
});

it.each(["codex", "claude-code"])("protects an unselected market plugin when updating or failing to install its peer on %s", async host => {
  await command(host, "install", "b");
  const market = state.markets.get("luminae-helper");
  const path = join(market, "plugins/b/package.json");
  const b = readFileSync(path, "utf8");
  plugin("b", "2.0.0");
  await command(host);
  expect(readFileSync(path, "utf8")).toBe(b);
  catalog(["a"]);
  plugin("a", "2.0.0");
  state.rejected = true;
  await expect(command(host)).rejects.toThrow();
  expect(readFileSync(path, "utf8")).toBe(b);
  expect(state.installed.get("b@luminae-helper")).toBe("1.0.0");
  state.rejected = false;
  await command(host);
  expect(state.installed.get("a@luminae-helper")).toBe("2.0.0");
  expect(state.changes.filter(change => change === "marketplace")).toHaveLength(1);
  await command(host, "uninstall");
  expect(state.installed.has("a@luminae-helper")).toBe(false);
  expect(state.installed.get("b@luminae-helper")).toBe("1.0.0");
});

it("blocks local marketplace claim of a previously registered foreign root", async () => {
  state.markets.set("fixture", home);
  await expect(local("codex")).rejects.toThrow();
  expect(state.changes).toEqual([]);
});

it.each(["codex", "claude-code", "hermes-agent", "pi"])("rejects missing %s before syncing official plugins", async host => {
  state.missing = true;
  await expect(command(host)).rejects.toThrow(/CLI/);
  expect(fake.refresh).not.toHaveBeenCalled();
  expect(state.changes).toEqual([]);
});

it("rejects a different host root before attempting a public refresh", async () => {
  vi.stubEnv("CODEX_HOME", join(home, "other"));
  await expect(command("codex")).rejects.toThrow(/CODEX_HOME/);
  expect(fake.run).not.toHaveBeenCalled();
  expect(fake.refresh).not.toHaveBeenCalled();
});

it("prechecks unsupported hosts and malformed confirmations before requesting a snapshot", async () => {
  await expect(command("opencode")).rejects.toThrow();
  await expect(command("cursor", "install", "a", "--confirm-change", "bad")).rejects.toThrow();
  expect(fake.refresh).not.toHaveBeenCalled();
  expect(fake.run).not.toHaveBeenCalled();
});

it("rejects a stale local overwrite confirmation after source contents change", async () => {
  const dir = plugin("a");
  await local("cursor", dir);
  const target = join(home, ".cursor/plugins/local/a");
  write(join(target, "user.txt"), "preserve");
  await expect(local("cursor", dir)).rejects.toThrow();
  const output = [...console.log.mock.calls, ...console.error.mock.calls].flat().join("\n");
  const token = output.match(/[0-9a-f]{64}/)?.[0];
  expect(token).toBeDefined();
  plugin("a", "2.0.0");
  await expect(command("cursor", "install", "a", "--source", dir, "--confirm-change", token)).rejects.toThrow();
  expect(readFileSync(join(target, "user.txt"), "utf8")).toBe("preserve");
  expect(fake.refresh).not.toHaveBeenCalled();
});

it("does not trust a new same-name Pi directory after registration cleanup", async () => {
  await command("pi");
  state.keepRegistration = true;
  await expect(command("pi", "uninstall")).rejects.toThrow();
  write(settings, { packages: [] });
  const dir = join(home, ".local/share/luminae-helper/pi-packages/a");
  rmSync(dir, { recursive: true });
  write(join(dir, ".luminae-helper-plugin"), "luminae-helper");
  write(join(dir, "keep.txt"), "new owner");
  await expect(command("pi", "uninstall")).rejects.toThrow();
  expect(state.changes).toEqual(["install", "remove"]);
  expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("new owner");
});

it("protects a generated marketplace root without the Helper marker", async () => {
  const path = join(home, ".local/share/luminae-helper/codex-marketplaces/luminae-helper");
  write(join(path, "keep.txt"), "other source");
  await expect(command("codex")).rejects.toThrow();
  expect(state.changes).toEqual([]);
  expect(readFileSync(join(path, "keep.txt"), "utf8")).toBe("other source");
});

it("does not call an unrelated host when retrying an invalid local collection", async () => {
  write(join(source, "plugins/b/.cursor-plugin/plugin.json"), { name: "a" });
  await expect(local("cursor")).rejects.toThrow();
  expect(fake.refresh).not.toHaveBeenCalled();
  expect(fake.run).not.toHaveBeenCalled();
  expect(existsSync(join(home, ".cursor/plugins/local/a"))).toBe(false);
});

it.each(["codex", "claude-code"])("previews and installs two %s plugins from one marketplace without clobbering the first", async toolId => {
  const snapshot = await fake.refresh();
  const jobs = await Promise.all(["a", "b"].map(id => pluginJob({ toolId, id, snapshot, action: "install" })));
  const rows = await executeJobs(jobs);
  expect(rows).toMatchObject([{ success: true }, { success: true }]);
  expect([...state.installed.keys()]).toEqual(["a@luminae-helper", "b@luminae-helper"]);
  expect(state.changes.filter(change => change === "marketplace")).toHaveLength(1);
});

it("only shows Codex versions backed by the verified installation, never a replacement catalog", async () => {
  await command("codex");
  const market = state.markets.get("luminae-helper");
  const file = "plugins/a/.codex-plugin/plugin.json";
  write(join(market, file), { name: "a", version: "7.8.9" });
  fake.run.mockClear();
  expect(scanInstalledPlugins("codex").items).toMatchObject([{ name: "a", version: "1.0.0" }]);
  const actual = join(home, ".codex/plugins/cache/luminae-helper/a/1.0.0/.codex-plugin/plugin.json");
  write(actual, { name: "a", version: "0.9.0" });
  expect(scanInstalledPlugins("codex").items[0]?.version).toBeUndefined();
  expect(scanInstalledPlugins("codex").items[0]?.name).toBe("a");
  expect(fake.run).not.toHaveBeenCalled();
});

it("stops if a market package manifest conflicts with the selected identity", async () => {
  await command("codex");
  const path = join(state.markets.get("luminae-helper"), "plugins/a/.codex-plugin/plugin.json");
  write(path, { name: "foreign", version: "1.0.0" });
  const job = await pluginJob({ toolId: "codex", id: "a", action: "install", snapshot: await fake.refresh() });
  expect(job.plan.blocked).toBeTruthy();
  expect(JSON.parse(readFileSync(path, "utf8")).name).toBe("foreign");
});

it("preserves a changed marketplace backup when a failed update resumes", async () => {
  await command("codex");
  plugin("a", "2.0.0");
  state.rejected = true;
  await expect(command("codex")).rejects.toThrow();
  const [pending] = pendingOperations().items;
  const edit = join(workPath(pending.operation), "market-previous/plugins/a/keep.txt");
  write(edit, "external edit");
  state.rejected = false;
  const calls = state.changes.length;
  await expect(command("codex")).rejects.toThrow();
  expect(readFileSync(edit, "utf8")).toBe("external edit");
  expect(state.changes).toHaveLength(calls);
  expect(pendingOperations().items).toHaveLength(1);
});

it("does not confuse a failed local-debug registration with the same public plugin on uninstall", async () => {
  await command("codex");
  state.rejected = true;
  await expect(local("codex", join(source, "plugins/a"))).rejects.toThrow();
  state.rejected = false;
  const [debug] = pendingOperations().items;
  expect(debug.target.market).toMatch(/^luminae-local-/);
  await command("codex", "uninstall");
  expect(state.installed.has("a@luminae-helper")).toBe(false);
  expect(pendingOperations().items).toEqual([debug]);
});

async function pausePublish(host) {
  await command(host);
  await command(host, "install", "b");
  const market = state.markets.get("luminae-helper");
  plugin("a", "2.0.0");
  plugin("b", "2.0.0");
  const job = await pluginJob({ toolId: host, id: "a", action: "install", snapshot: await fake.refresh() });
  const record = {
    ...job.plan, operation: randomUUID(), batch: randomUUID(), approval: digest(1), completed: [],
    started: "publish", marketBefore: inspectTree(market, { kind: "market" }).fingerprint,
  };
  const work = prepareWork(record);
  const prepared = join(work, "market-prepared");
  cpSync(market, prepared, { recursive: true });
  cpSync(job.sourceDir, join(prepared, "plugins/a"), { recursive: true });
  record.marketPrepared = inspectTree(prepared, { kind: "market" }).fingerprint;
  writeRecord("pending", record);
  return { market, work };
}

it.each(["codex", "claude-code"])("does not recreate the %s market while its former root is held by an interrupted peer", async host => {
  const { market, work } = await pausePublish(host);
  const previous = join(work, "market-previous");
  renameSync(market, previous);
  const calls = state.changes.length;
  await expect(command(host, "install", "b")).rejects.toThrow();
  expect(state.changes).toHaveLength(calls);
  expect(existsSync(market)).toBe(false);
  expect(pendingOperations().items).toHaveLength(1);
  expect(readFileSync(join(previous, "plugins/a/package.json"), "utf8")).toContain("1.0.0");
  await command(host);
  await command(host, "install", "b");
  expect(state.installed.get("a@luminae-helper")).toBe("2.0.0");
  expect(state.installed.get("b@luminae-helper")).toBe("2.0.0");
  expect(pendingOperations().items).toHaveLength(0);
});

it.each(["codex", "claude-code"])("preserves %s peer updates made before resuming a prepared publish", async host => {
  const { market } = await pausePublish(host);
  await command(host, "install", "b");
  await command(host);
  for (const id of ["a", "b"]) {
    expect(state.installed.get(id + "@luminae-helper")).toBe("2.0.0");
    expect(readFileSync(join(market, "plugins", id, "package.json"), "utf8")).toContain("2.0.0");
  }
  expect(pendingOperations().items).toHaveLength(0);
});
