import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { assertParents, digest, stat } from "./installation-record.js";
import { inspectLocal } from "./content.js";
import { planFileChange } from "./operation-plan.js";
import { readPackage } from "./plugin-catalog.js";
import { native, uncertain } from "./plugin-native.js";

function piRegistered(path) {
  const dir = join(homedir(), ".pi/agent");
  const file = join(dir, "settings.json");
  assertParents(file);
  const info = stat(file);
  if (!info) return false;
  if (!info.isFile()) throw uncertain("Pi 配置不是普通文件：" + file);
  let data;
  try { data = JSON.parse(readFileSync(file, "utf8")); }
  catch { throw uncertain("Pi 配置不可读：" + file); }
  if (!data || typeof data !== "object" || Array.isArray(data) ||
    data.packages !== undefined && !Array.isArray(data.packages)) {
    throw uncertain("Pi 包登记格式错误：" + file);
  }
  return (data.packages ?? []).some(item => {
    const ref = typeof item === "string" ? item : item?.source;
    if (!ref || typeof ref !== "string") throw uncertain("Pi 包路径不可识别：" + file);
    return resolve(dir, ref) === path;
  });
}

async function hermesEnabled(id) {
  const text = await native("hermes-agent", ["plugins", "show", id]);
  const matches = [...text.matchAll(/^Status:\s*(enabled|disabled|not enabled)\s*$/gm)];
  const key = text.match(/^Key:\s*(\S+)/m)?.[1];
  if (matches.length !== 1 || key && key !== id || /^Source:\s*bundled/m.test(text)) {
    throw uncertain("无法核实 Hermes Agent 插件身份或启用状态：" + id);
  }
  return matches[0][1] === "enabled";
}

// remove 可能在删除目录后、清理配置前中断。不能仅凭目录消失当作完成。
function hermesRemoved({ path, id }) {
  if (stat(path)) return false;
  const file = join(homedir(), ".hermes/config.yaml");
  assertParents(file);
  if (!stat(file)) return true;
  try {
    if (!stat(file).isFile()) throw new Error();
    const plugins = parseYaml(readFileSync(file, "utf8"))?.plugins;
    if (!plugins) return true;
    for (const list of [plugins.enabled, plugins.disabled]) {
      if (list !== undefined && (!Array.isArray(list) || list.includes(id))) throw new Error();
    }
    return true;
  } catch { throw uncertain("请核实 Hermes Agent 卸载登记：" + file); }
}

export async function directoryPlan({ target, action, plugin, source }) {
  const { path, id, toolId: host } = target;
  const install = action === "install";
  assertParents(path);
  const local = inspectLocal(target);
  const manifest = local && readPackage(path, host, { optional: true, installed: true });
  if (manifest && manifest.name !== id) throw new Error("插件目录与清单名称不一致：" + path);
  const before = [], after = [];
  const evidence = {};
  if (host === "pi") {
    evidence.registered = piRegistered(path);
    if (evidence.registered !== install) {
      if (install) after.push("register");
      else before.push("unregister");
      await native(host, ["--version"]);
    }
  } else if (host === "hermes-agent") {
    if (install) {
      if (!local) await native(host, ["--version"]);
      evidence.enabled = local ? await hermesEnabled(id) : false;
      if (!evidence.enabled) after.push("enable");
    } else if (local) {
      await native(host, ["--version"]);
      before.push("hermes-remove");
    }
  }
  return planFileChange({ target, action, sourceDir: plugin?.dir, version: manifest?.version,
    candidateVersion: plugin?.version, source, before, after, evidence,
    nativeOnly: host === "hermes-agent" && !install });
}

function guardDirectory(record) {
  const { target, action, candidate, local } = record;
  assertParents(target.path);
  const current = inspectLocal(target);
  if (action === "install" ? current?.fingerprint !== candidate.fingerprint :
    current?.fingerprint !== local?.fingerprint || digest(current?.stamp ?? null) !== digest(local?.stamp ?? null)) {
    throw uncertain("原插件目标已发生变化：" + target.path);
  }
}

export const directorySteps = {
  failure(step) {
    return { register: "Pi 未登记已安装的插件", unregister: "Pi 未解除插件登记",
      enable: "Hermes Agent 未确认启用插件", "hermes-remove": "Hermes Agent 未确认移除插件" }[step];
  },
  async check(step, record) {
    const { target } = record;
    if (step === "hermes-remove") return hermesRemoved(target);
    if (step === "enable") return hermesEnabled(target.id);
    if (step === "register" || step === "unregister") return piRegistered(target.path) === (step === "register");
    throw new Error("无效目录插件步骤：" + step);
  },
  async run(step, record) {
    const { toolId: host, path, id } = record.target;
    guardDirectory(record);
    if (host === "pi") await native(host, [step === "register" ? "install" : "remove", path]);
    else await native(host, ["plugins", step === "enable" ? "enable" : "remove", id]);
  },
  async verify(record) {
    const { toolId: host, path, id } = record.target;
    const install = record.action === "install";
    if (host === "pi" && piRegistered(path) !== install) throw uncertain("请核实 Pi 包登记：" + path);
    if (host === "hermes-agent" && !(install ? await hermesEnabled(id) : hermesRemoved(record.target))) {
      throw uncertain("请核实 Hermes Agent 插件状态：" + id);
    }
    if (install) {
      record.installedVersion = readPackage(path, host).version;
      record.verified = { path, registered: host === "pi", enabled: host === "hermes-agent" };
    }
  },
};
