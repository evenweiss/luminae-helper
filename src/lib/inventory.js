import { scanInstalledSkills, TOOLS } from "./constants.js";
import { PLUGIN_HOSTS } from "./plugin-catalog.js";
import { scanInstalledPlugins } from "./plugin-inventory.js";
import { pendingOperations, targetKey } from "./installation-record.js";

function toolName(id) {
  return TOOLS.find(tool => tool.id === id)?.name ?? id;
}

// 只读本地状态。目录按位置去重，登记按宿主、市场、作用域及插件 ID 区分。
export function collectInstalled() {
  const byTarget = new Map();
  function add(row) {
    byTarget.set(targetKey(row), row);
  }
  const { items: skills, scans } = scanInstalledSkills();
  for (const skill of skills) {
    const id = skill.id.replace(/^(dir|file):/, "");
    for (const target of skill.installTargets) {
      add({
        kind: "skill", toolId: target.toolId, id, mode: target.installMode, path: target.destPath(),
        type: "技能", tool: toolName(target.toolId), name: id, displayName: skill.name, version: "—",
      });
    }
  }
  for (const host of PLUGIN_HOSTS) {
    const { items, issues, status } = scanInstalledPlugins(host);
    scans.push({ kind: "plugin", toolId: host, issues, status });
    for (const plugin of items) {
      add({
        ...plugin, kind: "plugin", toolId: host, id: plugin.name, mode: plugin.market ? "market" : "dir",
        type: "插件", tool: toolName(host), name: plugin.name, version: plugin.version ?? "未知",
      });
    }
  }
  const rows = [...byTarget.values()];
  rows.sort((a, b) => b.kind.localeCompare(a.kind) || a.tool.localeCompare(b.tool)
    || a.name.localeCompare(b.name) || a.mode.localeCompare(b.mode));
  const pending = pendingOperations();
  const issues = [...scans.flatMap(scan => scan.issues), ...pending.issues];
  const status = issues.length ? (scans.every(scan => scan.status === "failed") ? "failed" : "partial")
    : rows.length ? "complete" : "empty";
  return { rows, skills, issues, status, scans, pending: pending.items };
}
