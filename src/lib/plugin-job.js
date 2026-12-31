import { join } from "node:path";
import { hostConfig, idPart, managedName, readLocalPluginSource, snapshotSource } from "./plugin-catalog.js";
import { directoryPlan, directorySteps } from "./plugin-directory.js";
import { marketPlan, marketSteps } from "./plugin-market.js";
import { checkHostRoot } from "./plugin-native.js";
import { readTargetRecord } from "./installation-record.js";
import { blockedPlan } from "./operation-plan.js";
import { resumePlan } from "./recovery.js";

function candidate(host, id, sourceDir, snapshot) {
  const local = sourceDir !== undefined;
  const catalog = local ? readLocalPluginSource(sourceDir, host) : snapshotSource(host, snapshot?.root);
  const plugin = catalog.plugins.find(item => item.name === id);
  if (!plugin) {
    if (local) throw new Error(`本地来源 ${catalog.directory} 没有可安装的 ${id}。`);
    throw new Error(`${id} 不在 Helper 的受管清单。可安装：${catalog.plugins.map(p => p.name).join("、")}。本地包可使用 --source。`);
  }
  const source = local ? { identity: catalog.directory, package: plugin.dir }
    : { identity: "public", tag: snapshot?.tag, commit: snapshot?.commit };
  return { catalog, plugin, source };
}

// 安装页、单行操作和独立命令共用同一组证据，持锁后重新解析原输入。
export async function pluginJob({ toolId, id, action, sourceDir, snapshot, pending }) {
  const host = hostConfig(toolId);
  if (typeof id !== "string" || !idPart.test(id)) throw new Error("请只指定插件名，无需附加来源名。");
  const target = { kind: "plugin", toolId, id, mode: host.target ? "dir" : "market" };
  let dir;
  async function refresh() {
    const current = { ...target };
    try {
      checkHostRoot(toolId);
      const input = action === "install" ? candidate(toolId, id, sourceDir, snapshot) : {};
      if (host.target) current.path = join(host.target(), id);
      else Object.assign(current, { market: input.catalog?.name ?? managedName, scope: "user" });
      const prior = readTargetRecord("pending", current);
      if (pending && pending.operation !== prior?.operation) throw new Error("待收尾操作已变");
      const options = { ...input, target: current, action, pending: prior };
      const plan = await (host.target ? directoryPlan(options) : marketPlan(options));
      dir = input.plugin?.dir;
      return resumePlan(plan, prior);
    } catch (error) { return blockedPlan(current, action, error); }
  }
  const plan = await refresh();
  const resources = host.target ? [] : [toolId + "/market/" + plan.target.market];
  return { plan, refresh, sourceDir: dir, resources, ...(host.target ? directorySteps : marketSteps(dir)) };
}
