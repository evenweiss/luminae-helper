import { cpSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { inspectTree } from "./content.js";
import { assertParents, digest, ownedWork, pendingOperations, readTargetRecord, stat, writeRecord } from "./installation-record.js";
import { planChange } from "./operation-plan.js";
import { hostConfig, readPackage } from "./plugin-catalog.js";
import { registeredPlugins } from "./plugin-inventory.js";
import { pluginJson, uncertain } from "./plugin-native.js";

const marker = ".luminae-helper-marketplace";
const scope = host => host === "claude-code" ? ["--scope", "user"] : [];
const selector = target => target.id + "@" + target.market;
const fingerprint = path => inspectTree(path, { kind: "market" }).fingerprint;
const samePath = (a, b) => typeof a === "string" && (resolve(a) === resolve(b)
  || stat(a) && stat(b) && realpathSync(a) === realpathSync(b));

export const marketRoot = (host, market) => join(homedir(), ".local/share/luminae-helper", host + "-marketplaces", market);

async function marketRegistered({ toolId: host, market }, directory) {
  const result = await pluginJson(host, "marketplace", "list");
  const claude = host === "claude-code";
  const entries = claude ? result : result?.marketplaces;
  if (!Array.isArray(entries)) throw uncertain("无法核实插件来源列表");
  const matches = entries.filter(item => item.name === market);
  if (!matches.length) return false;
  const item = matches[0];
  const local = claude ? item.source === "directory" : item.marketplaceSource?.sourceType === "local";
  if (matches.length !== 1 || !local || !samePath(claude ? item.path : item.root, directory)) {
    throw new Error(`来源 ${market} 已指向其他位置。`);
  }
  return true;
}

// 只有宿主登记及对应的安装副本可以作为当前内容。共享市场仅用于校验来源。
function installed(target, registration = registeredPlugins(target.toolId, target.market)) {
  const { toolId: host, market, id } = target;
  const { items, issues } = registration;
  if (issues.length) throw uncertain(issues.join("、"));
  const entry = items.find(item => item.name === id);
  if (!entry) return null;
  const root = join(homedir(), host === "codex" ? ".codex" : ".claude", "plugins/cache", market, id);
  assertParents(join(root, "entry"));
  const entries = stat(root) ? readdirSync(root, { withFileTypes: true })
    .filter(item => item.isDirectory() && (!entry.version || item.name === entry.version)) : [];
  if (entries.length > 1) throw uncertain("无法确定当前插件安装副本：" + root);
  if (!entries.length) return { fingerprint: digest(entry), version: entry.version, registrationOnly: true };
  const path = join(root, entries[0].name);
  const actual = readPackage(path, host);
  if (actual.name !== id || entry.version && actual.version && actual.version !== entry.version) {
    throw uncertain("插件登记与安装副本不符：" + path);
  }
  const info = stat(path);
  return { fingerprint: fingerprint(path), version: actual.version ?? entry.version, stamp: [info.dev, info.ino, info.birthtimeMs] };
}

// 发布时旧目录会短暂移入工作区。发生中断后，其他插件不能将它误判成空市场。
function guardMissingMarket(target, pending, registrations) {
  const peer = pendingOperations().items.find(r => r.operation !== pending?.operation &&
    r.target.toolId === target.toolId && r.target.kind === "plugin" && r.target.mode === "market" &&
    r.target.market === target.market && r.started === "publish" && r.marketBefore);
  if (peer) throw uncertain("共享市场尚未恢复，请先按原来源重试 " + peer.target.id + "（" + peer.operation + "）");
  if (pending?.started === "publish" && pending.marketBefore) return;
  if (registrations.some(item => item.name !== target.id)) throw uncertain("其他已安装插件的共享市场缺失：" + target.market);
}

function catalogFile(target, root) {
  return join(root, hostConfig(target.toolId).catalogs[0]);
}

function marketState(target, root) {
  assertParents(join(root, "entry"));
  if (!stat(root)) return null;
  const file = join(root, marker);
  if (!stat(file)?.isFile() || readFileSync(file, "utf8") !== target.market) {
    throw new Error("目标来源目录不属于 Luminae Helper：" + root);
  }
  // 完整遍历先拒绝链接和特殊文件，避免替换时跟随链接写到其他目录。
  const tree = fingerprint(root);
  let manifest;
  try { manifest = JSON.parse(readFileSync(catalogFile(target, root), "utf8")); }
  catch { throw new Error("共享市场清单不可读：" + root); }
  if (manifest.name !== target.market || !Array.isArray(manifest.plugins)) throw new Error("市场清单待核实：" + root);
  const entries = manifest.plugins.filter(p => p.name === target.id);
  const path = join(root, "plugins", target.id);
  const expected = "./plugins/" + target.id;
  const source = entries[0]?.source;
  if (entries.length > 1 || entries.length !== Number(Boolean(stat(path))) ||
      entries.length && !(target.toolId === "claude-code" ? source === expected : source?.source === "local" && source.path === expected)) {
    throw new Error("市场包位置或身份待核实：" + path);
  }
  if (entries.length && readPackage(path, target.toolId).name !== target.id) {
    throw new Error("市场包清单身份待核实：" + path);
  }
  return { tree, manifest, selected: entries.length ? fingerprint(path) : null };
}

function verifyMarketWork(record) {
  const work = ownedWork(record.operation);
  if (!work) return;
  for (const [name, expected] of [["market-previous", record.marketBefore], ["market-prepared", record.marketPrepared]]) {
    const path = join(work, name);
    if (!stat(path)) continue;
    try {
      if (expected && fingerprint(path) === expected) continue;
    } catch { /* 任何不可读材料均需保留。 */ }
    throw uncertain("市场恢复材料已变化，请核实：" + path);
  }
}

// 仅替换选中项。保留同一市场的其他插件、来源和未识别字段。
function publish(record, dir) {
  const { target, evidence, candidate } = record;
  const { directory } = evidence;
  const work = ownedWork(record.operation);
  if (!work) throw uncertain("未找到市场恢复材料");
  const next = join(work, "market-prepared");
  const old = join(work, "market-previous");
  const previous = stat(old) ? old : directory;
  const current = marketState(target, previous);
  // 旧目录还在原位时，其他插件可以独立完成更新。重试只合入本次选中且未变化的包。
  if (record.marketBefore === undefined || previous === directory && current && current.tree !== record.marketBefore) {
    if ((current?.selected ?? null) !== evidence.previous) throw uncertain("目标市场包已变：" + previous);
    record.marketBefore = current?.tree ?? null;
    writeRecord("pending", record);
  }
  if ((current?.tree ?? null) !== record.marketBefore) throw uncertain("共享市场已发生变化：" + previous);
  verifyMarketWork(record);
  if (stat(next)) rmSync(next, { recursive: true });
  if (current) cpSync(previous, next, { recursive: true });
  else mkdirSync(join(next, "plugins"), { recursive: true });
  const path = join(next, "plugins", target.id);
  if (current?.selected) rmSync(path, { recursive: true });
  cpSync(dir, path, { recursive: true, filter: file => !stat(file).isSymbolicLink() });
  const claude = target.toolId === "claude-code";
  const manifest = current?.manifest ?? {
    name: target.market, ...(claude && { owner: { name: "Luminae Helper" } }), plugins: [],
  };
  if (!current?.selected) {
    const relative = "./plugins/" + target.id;
    manifest.plugins.push({ name: target.id, source: claude ? relative : { source: "local", path: relative } });
  }
  const catalog = catalogFile(target, next);
  mkdirSync(dirname(catalog), { recursive: true });
  writeFileSync(catalog, JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(join(next, marker), target.market);
  const prepared = marketState(target, next);
  if (prepared.selected !== candidate.fingerprint) throw new Error("插件来源发生变化，请重新预览");
  record.marketPrepared = prepared.tree;
  writeRecord("pending", record);
  mkdirSync(dirname(directory), { recursive: true });
  if (current && fingerprint(previous) !== current.tree) throw uncertain("共享市场在准备期间发生变化");
  if (current && previous !== old) renameSync(directory, old);
  verifyMarketWork(record);
  if (stat(directory)) throw uncertain("共享市场位置已被占用：" + directory);
  try { renameSync(next, directory); }
  catch (error) {
    if (!stat(directory) && current && fingerprint(old) === current.tree) renameSync(old, directory);
    throw error;
  }
}

export async function marketPlan({ target, action, plugin, source, catalog, pending }) {
  const install = action === "install";
  const registration = registeredPlugins(target.toolId, target.market);
  const local = installed(target, registration);
  const baseline = readTargetRecord("baseline", target);
  const generated = Boolean(catalog?.generated || catalog?.standalone);
  const directory = !install || generated ? marketRoot(target.toolId, target.market) : catalog.directory;
  const candidate = install ? {
    fingerprint: inspectTree(plugin.dir, { kind: "market", candidate: generated }).fingerprint,
    version: plugin.version,
  } : null;
  const evidence = { directory, generated };
  const before = [], after = [];
  const risks = [];
  if (install || local) {
    const registered = await marketRegistered(target, directory);
    if (install) {
      const current = generated ? marketState(target, directory) : null;
      if (generated && !current) guardMissingMarket(target, pending, registration.items);
      evidence.previous = current?.selected ?? null;
      if (generated && current?.selected !== candidate.fingerprint) {
        if (current?.selected && current.selected !== baseline?.fingerprint && !pending) risks.push("现有市场包内容待覆盖");
        before.push("publish");
      }
      if (!registered || before.length || !local) before.push("marketplace");
      if (local?.fingerprint !== candidate.fingerprint) after.push("install");
    } else {
      if (!registered) throw uncertain("未核实市场来源，已停止卸载：" + target.market);
      before.push("uninstall");
    }
  }
  return planChange({ target, action, source, local, baseline, candidate, evidence, before, after, nativeOnly: true, risks });
}

export function marketSteps(dir) {
  return {
    verifyWork: verifyMarketWork,
    async check(step, record) {
      verifyMarketWork(record);
      const { target, evidence, candidate, local } = record;
      if (step === "publish") return marketState(target, evidence.directory)?.selected === candidate.fingerprint;
      if (step === "marketplace") return marketRegistered(target, evidence.directory);
      if (!["install", "uninstall"].includes(step)) throw new Error("无效市场步骤：" + step);
      const current = installed(target);
      if (step === "install" ? current?.fingerprint === candidate.fingerprint : !current) return true;
      if (digest(current) !== digest(local)) throw uncertain("插件登记发生变化，请核实：" + selector(target));
      return false;
    },
    async run(step, record) {
      const { target, evidence, local } = record;
      const { toolId: host } = target;
      if (step === "publish") return publish(record, dir);
      if (step === "marketplace") {
        const result = await pluginJson(host, "marketplace", "add", evidence.directory, ...scope(host));
        if (host === "codex" ? result?.marketplaceName !== target.market || !samePath(result.installedRoot, evidence.directory)
          : result?.marketplace !== target.market || result.outcome !== "ok") throw new Error("未确认来源：" + target.market);
        return;
      }
      if (!await marketRegistered(target, evidence.directory)) throw uncertain("市场来源已变，请核实：" + target.market);
      if (step === "install") {
        const source = evidence.generated ? join(evidence.directory, "plugins", target.id) : dir;
        if (fingerprint(source) !== record.candidate.fingerprint) throw uncertain("待安装的市场内容发生变化");
      }
      const claude = host === "claude-code";
      const command = step === "uninstall" ? (claude ? "uninstall" : "remove") : (claude && local ? "update" : hostConfig(host).install);
      let result;
      try { result = await pluginJson(host, command, selector(target), ...scope(host)); }
      catch (error) { throw new Error(`来源 ${target.market} 已登记。${error.message}`); }
      if (result?.pluginId !== selector(target) || claude && result.outcome !== "ok") {
        throw new Error("宿主未确认插件操作：" + selector(target));
      }
    },
    async verify(record) {
      const current = installed(record.target);
      if (record.action === "uninstall") {
        if (current) throw uncertain("卸载后仍有插件登记");
        return;
      }
      if (current?.fingerprint !== record.candidate.fingerprint || !await marketRegistered(record.target, record.evidence.directory)) {
        throw uncertain("尚未核实插件实装内容或市场登记");
      }
      record.verified = { market: record.target.market, scope: record.target.scope, stamp: current.stamp };
      record.installedVersion = current.version;
    },
  };
}
