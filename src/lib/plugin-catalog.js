import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";

const hosts = {
  codex: { label: "Codex", command: "codex", catalogs: [".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json"], manifests: [".codex-plugin/plugin.json", "plugin.json"], install: "add" },
  "claude-code": { label: "Claude Code", command: "claude", catalogs: [".claude-plugin/marketplace.json"], manifests: [".claude-plugin/plugin.json"], install: "install" },
  // 目录宿主：没有插件 marketplace CLI，安装 = 复制到宿主约定目录并登记
  cursor: { label: "Cursor", command: "cursor", manifests: [".cursor-plugin/plugin.json"], target: () => join(homedir(), ".cursor", "plugins", "local") },
  "hermes-agent": { label: "Hermes Agent", command: "hermes", manifests: ["plugin.yaml"], target: () => join(homedir(), ".hermes", "plugins") },
  pi: { label: "Pi", command: "pi", manifests: ["package.json"], target: () => join(homedir(), ".local", "share", "luminae-helper", "pi-packages") },
};
export const PLUGIN_HOSTS = Object.keys(hosts);
export function hostConfig(host) {
  if (!PLUGIN_HOSTS.includes(host)) throw new Error(`该工具不支持插件：${host}。可用工具：${PLUGIN_HOSTS.join("、")}`);
  return hosts[host];
}
export const idPart = /^[a-z0-9][a-z0-9._-]*$/i;
export const managedName = "luminae-helper";

function inside(directory, target) {
  const path = relative(directory, target);
  return path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

// 不沿候选包、清单或市场的中间目录链接读取宿主之外的文件。
function entryType(directory, path) {
  let file = directory;
  let stat;
  for (const part of path.split(/[\\/]/)) {
    if (!part || part === ".") continue;
    file = join(file, part);
    stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error(`插件来源路径含链接：${file}`);
  }
  return stat;
}

function readManifest(file) {
  const content = readFileSync(file, "utf8");
  try { return file.endsWith(".yaml") ? parseYaml(content) : JSON.parse(content); }
  catch { throw new Error(`插件清单损坏：${file}`); }
}

export function readPackage(directory, host, { optional = false, installed = false } = {}) {
  const { label, manifests } = hostConfig(host);
  for (const path of manifests) {
    const file = join(directory, path);
    const stat = entryType(directory, path);
    if (!stat) {
      if (path.includes("/") && entryType(directory, path.split("/")[0])) {
        throw new Error(`缺少 ${label} 插件清单：${file}`);
      }
      continue;
    }
    if (!stat.isFile()) throw new Error(`${label} 清单不是普通文件：${file}`);
    const data = readManifest(file);
    if (host === "pi" && (!data?.pi || typeof data.pi !== "object" || Array.isArray(data.pi))) {
      if (optional && !installed && data?.pi === undefined) continue;
      throw new Error(`本地 ${label} 包缺少 pi 配置：${file}`);
    }
    const { name, version } = data ?? {};
    if (typeof name !== "string" || !idPart.test(name)) throw new Error(`${label} 插件清单缺少有效名称：${file}`);
    if (version !== undefined && (typeof version !== "string" || !version.trim())) {
      throw new Error(`${label} 插件版本无效：${file}`);
    }
    return { name, version };
  }
  if (!optional) throw new Error(`找不到本地 ${label} 插件清单：${directory}`);
}

function scanPlugins(directory, host) {
  const root = join(directory, "plugins");
  if (!entryType(directory, "plugins")?.isDirectory()) throw new Error(`缺少插件目录：${root}`);
  const plugins = [];
  const names = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = join(root, entry.name);
    const plugin = readPackage(dir, host, { optional: true });
    if (!plugin) continue;
    if (names.has(plugin.name)) throw new Error(`插件来源包含重复名称：${plugin.name}`);
    names.add(plugin.name);
    plugins.push({ ...plugin, dir });
  }
  return plugins;
}

function readMarketplace(directory, host, catalog) {
  const file = join(directory, catalog);
  const manifest = readManifest(file);
  if (typeof manifest?.name !== "string" || !idPart.test(manifest.name) || !Array.isArray(manifest.plugins)) {
    throw new Error(`插件来源清单无效：${file}`);
  }
  const names = new Set();
  const plugins = [];
  for (const entry of manifest.plugins) {
    if (typeof entry?.name !== "string" || !idPart.test(entry.name)) throw new Error(`插件来源包含无效名称：${file}`);
    if (names.has(entry.name)) throw new Error(`插件来源包含重复名称：${entry.name}`);
    names.add(entry.name);
    if (entry.policy?.installation === "NOT_AVAILABLE") continue;
    const path = catalog.startsWith(".claude-plugin/")
      ? (typeof entry.source === "string" ? entry.source : null)
      : (entry.source?.source === "local" ? entry.source.path : null);
    if (path === null) {
      if (!entry.source) throw new Error(`插件来源缺少路径：${entry.name}`);
      continue;
    }
    if (typeof path !== "string" || !path.startsWith("./")) throw new Error(`插件来源路径无效：${entry.name}`);
    const packageDir = resolve(directory, path);
    if (!inside(directory, packageDir) || path.split(/[\\/]/).includes("..")) continue;
    if (!entryType(directory, path)?.isDirectory()) throw new Error(`找不到插件目录：${entry.name}`);
    const plugin = readPackage(packageDir, host);
    if (plugin.name !== entry.name) throw new Error(`插件名称与来源清单不一致：${entry.name}`);
    plugins.push({ ...plugin, dir: packageDir });
  }
  return { directory, name: manifest.name, plugins };
}

function marketplace(directory, host) {
  for (const path of hostConfig(host).catalogs ?? []) {
    const stat = entryType(directory, path);
    if (!stat) continue;
    if (!stat.isFile()) throw new Error(`插件来源清单不是普通文件：${join(directory, path)}`);
    return readMarketplace(directory, host, path);
  }
}

export function snapshotSource(host, root) {
  if (typeof root !== "string" || !existsSync(root)) {
    throw new Error("缺少插件来源快照，请重新运行安装以获取技能与插件的最新版本。");
  }
  const directory = realpathSync(root);
  const config = hostConfig(host);
  const plugins = config.catalogs ? marketplace(directory, host)?.plugins : scanPlugins(directory, host);
  if (!plugins) throw new Error(`正式版本缺少 ${config.label} 的插件来源清单。`);
  return { directory, name: managedName, plugins, generated: true };
}

export function listManagedPlugins(host = "codex", root) {
  return snapshotSource(host, root).plugins;
}

export function scanPluginCatalog(root, requested = PLUGIN_HOSTS) {
  const byName = new Map();
  const issues = [];
  const coverage = {};
  let readable = 0;
  for (const host of new Set(requested)) {
    if (!PLUGIN_HOSTS.includes(host)) {
      coverage[host] = "unsupported";
      continue;
    }
    try {
      const plugins = listManagedPlugins(host, root);
      coverage[host] = plugins.length ? "complete" : "empty";
      readable++;
      for (const plugin of plugins) {
        if (!byName.has(plugin.name)) byName.set(plugin.name, { name: plugin.name, versions: {}, hosts: [] });
        const entry = byName.get(plugin.name);
        entry.versions[host] = plugin.version;
        entry.hosts.push(host);
      }
    } catch (error) {
      coverage[host] = "failed";
      issues.push(`${hostConfig(host).label}：${error.message}`);
    }
  }
  const items = [...byName.values()];
  const status = issues.length ? (readable ? "partial" : "failed") : (items.length ? "complete" : "empty");
  return { items, issues, status, coverage };
}

export function readLocalPluginSource(sourceDir, host = "codex") {
  let directory;
  try { directory = realpathSync(resolve(sourceDir)); }
  catch { throw new Error(`找不到本地插件目录：${sourceDir}`); }
  if (!lstatSync(directory).isDirectory()) throw new Error(`请选择本地插件目录：${directory}`);
  const source = marketplace(directory, host);
  if (source) {
    if (source.name === managedName) throw new Error(`本地来源使用了 Helper 的受管来源名称 ${managedName}。`);
    return source;
  }
  const key = createHash("sha256").update(directory).digest("hex").slice(0, 16);
  const ownPackage = readPackage(directory, host, { optional: true });
  const name = `luminae-local-${key}`;
  if (ownPackage) return { directory, name, plugins: [{ ...ownPackage, dir: directory }], standalone: true };
  const plugins = scanPlugins(directory, host);
  if (!plugins.length) throw new Error(`找不到本地 ${hostConfig(host).label} 插件清单：${directory}`);
  return { directory, name, plugins, generated: true };
}
