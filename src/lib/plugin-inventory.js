import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parse as parseToml } from "smol-toml";
import { hostConfig, idPart, managedName, PLUGIN_HOSTS, readPackage } from "./plugin-catalog.js";
import { hasPluginMarker, inspectTree } from "./content.js";
import { assertParents, digest, readTargetRecord } from "./installation-record.js";

function isTable(value) {
  return value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

function readRegistration(host) {
  const codex = host === "codex";
  const file = join(homedir(), codex ? ".codex/config.toml" : ".claude/plugins/installed_plugins.json");
  assertParents(file);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isFile()) throw new Error(`登记路径不是普通文件：${file}`);
  const content = readFileSync(file, "utf8");
  let data;
  // 不把解析器返回的配置原文写入诊断。
  try { data = codex ? parseToml(content) : JSON.parse(content); }
  catch { throw new Error(`插件配置损坏：${file}`); }
  if (codex && data.plugins === undefined) return {};
  if (!isTable(data?.plugins)) throw new Error(`插件登记格式无效：${file}`);
  return data.plugins;
}

// 市场目录代表可用版本。只有宿主登记可以证明对应用户实际安装了什么。
export function registeredPlugins(host, market = managedName) {
  const items = [];
  const issues = [];
  const suffix = `@${market}`;
  for (const [selector, value] of Object.entries(readRegistration(host))) {
    if (!selector.endsWith(suffix)) continue;
    const name = selector.slice(0, -suffix.length);
    const issue = `${hostConfig(host).label} 插件登记待核实：${selector}`;
    if (!idPart.test(name)) {
      issues.push(issue);
      continue;
    }
    const item = { name, market, scope: "user" };
    if (host === "codex") {
      if (!isTable(value) || (value.enabled !== undefined && typeof value.enabled !== "boolean")) {
        issues.push(issue);
        continue;
      }
    } else {
      if (!Array.isArray(value) || !value.length || value.some(entry => typeof entry?.scope !== "string" || !entry.scope)) {
        issues.push(issue);
        continue;
      }
      const users = value.filter(entry => entry.scope === "user");
      if (!users.length) continue;
      if (users.length > 1) {
        issues.push(issue);
        continue;
      }
      const { version } = users[0];
      if (typeof version === "string" && version.trim()) item.version = version;
    }
    items.push(item);
  }
  return { items, issues };
}

// Codex 没有在登记表中记录版本。只展示与最后一次核实相符的唯一安装副本。
function verifiedCodexVersion({ name: id, market, scope }) {
  try {
    const baseline = readTargetRecord("baseline", { kind: "plugin", mode: "market", toolId: "codex", id, market, scope });
    if (!baseline?.version || !baseline.evidence?.stamp) return;
    const root = join(homedir(), ".codex/plugins/cache", market, id);
    assertParents(join(root, "entry"));
    const entries = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory());
    if (entries.length !== 1) return;
    const path = join(root, entries[0].name);
    const info = lstatSync(path);
    if (digest([info.dev, info.ino, info.birthtimeMs]) !== digest(baseline.evidence.stamp)) return;
    if (inspectTree(path, { kind: "market" }).fingerprint !== baseline.fingerprint) return;
    const actual = readPackage(path, "codex");
    if (actual.name === id && actual.version === baseline.version) return actual.version;
  } catch { /* 版本证据不足时保留已核实的宿主登记。 */ }
}

function directoryPlugins(host) {
  const { label, target } = hostConfig(host);
  const directory = target();
  const items = [];
  const issues = [];
  assertParents(join(directory, "item"));
  if (!lstatSync(directory, { throwIfNoEntry: false })) return { items, issues };
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const { name } = entry;
    if (!entry.isDirectory() || !idPart.test(name)) continue;
    const path = join(directory, name);
    try {
      if (!hasPluginMarker(path)) continue;
      const local = readPackage(path, host, { optional: true, installed: true });
      if (local && local.name !== name) throw new Error("插件目录名和清单不一致");
      items.push({ name, path, ...(local?.version && { version: local.version }) });
    } catch (error) {
      issues.push(`${label} 插件待核实：${path}（${error.message}）`);
    }
  }
  return { items, issues };
}

export function scanInstalledPlugins(host = "codex") {
  if (!PLUGIN_HOSTS.includes(host)) return { items: [], issues: [], status: "empty" };
  const config = hostConfig(host);
  try {
    const { items, issues } = config.target ? directoryPlugins(host) : registeredPlugins(host);
    if (host === "codex") {
      for (const item of items) {
        const version = verifiedCodexVersion(item);
        if (version) item.version = version;
      }
    }
    const status = issues.length ? (items.length ? "partial" : "failed") : (items.length ? "complete" : "empty");
    return { items, issues, status };
  } catch (error) {
    return { items: [], issues: [`${config.label} 插件读取失败：${error.message}`], status: "failed" };
  }
}
