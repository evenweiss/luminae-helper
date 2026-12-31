import chalk from "chalk";
import { TOOLS, detectInstalledTools, snapshotSkills } from "./constants.js";
import { refreshPublicSource, acquireCachedSource } from "./public-source.js";
import { commandExists } from "../utils/platform.js";
import { skillJob } from "./operation-plan.js";
import { targetLabel } from "./operation-labels.js";
import { selectRecovery } from "./ui-execution.js";
import { TERM_GUTTER } from "./ui-output.js";
import { ask, chooseMany, padChoice, pick, screen, withNavChoices } from "./ui-prompt.js";
import { installedView, refreshInstalled, showInventoryIssues, sourceLabel } from "./ui-installed.js";
import { preview } from "./ui-preview.js";
import { PLUGIN_HOSTS, scanPluginCatalog } from "./plugin-catalog.js";
import { pluginJob } from "./plugin-job.js";

export { TERM_GUTTER, padChoice, refreshInstalled };
export { parseCheckboxResult } from "./ui-prompt.js";
export { printInstalledContent } from "./ui-installed.js";

const canAnimateProgress = () => Boolean(process.stdout.isTTY);

/** 单行进度：覆盖上一行，避免批量操作留下整屏「正在…」。 */
function showProgress(text) {
  if (canAnimateProgress()) process.stdout.write(`\r\x1b[2K${TERM_GUTTER}${chalk.gray(text)}`);
}

function clearProgress() {
  if (canAnimateProgress()) process.stdout.write("\r\x1b[2K");
}

async function selectKind(message) {
  return pick({
    message,
    choices: withNavChoices([
      { name: "技能", value: "skill" },
      { name: "插件", value: "plugin" },
    ], "↩ 返回主菜单"),
  });
}

function toolName(id) {
  return TOOLS.find(tool => tool.id === id)?.name ?? id;
}

function rowValue(row) {
  return row.kind === "skill" ? row.mode + ":" + row.id : row.id;
}

function toolChoices(tools) {
  return tools.map(tool => ({ name: tool.name, value: tool.id }));
}

// 快照复核通过后，仅复用相同工具集合的完整清单。选择与写入核验始终重新进行。
function pluginCatalog(session, hosts) {
  const key = hosts.join(",");
  if (session.plugins?.key === key) return session.plugins.catalog;
  const catalog = scanPluginCatalog(session.source.root, hosts);
  session.plugins = catalog.issues.length ? null : { key, catalog };
  return catalog;
}

async function installFlow(kind, session) {
  const isSkill = kind === "skill";
  const { status, scans = [] } = session.inventory;
  const unavailable = new Set(scans.filter(scan => scan.kind === kind && scan.status === "failed").map(scan => scan.toolId));
  const tools = detectInstalledTools().filter(tool => tool.installed && !unavailable.has(tool.id)
    && (isSkill || PLUGIN_HOSTS.includes(tool.id)));
  if (["failed", "stale"].includes(status) || (!tools.length && unavailable.size)) {
    session.notice = "无法核实安装位置。请修复读取问题后在「查看已安装」刷新本地清单。";
    return "back";
  }
  if (!tools.length) {
    session.notice = "未检测到可安装此内容的工具，请先安装对应工具。";
    return "back";
  }
  const snapshot = await ensureSource(session);
  if (!snapshot) return "back";
  const label = sourceLabel(session);
  const catalog = isSkill ? { items: snapshotSkills(snapshot), issues: [] }
    : pluginCatalog(session, tools.map(tool => tool.id));
  const supported = tools.filter(tool => catalog.coverage?.[tool.id] !== "failed");
  const items = catalog.items.map(item => ({
    name: isSkill && item.description ? item.name + " - " + item.description : item.name,
    value: isSkill ? item.id : item.name, item,
  }));
  const content = {}, hosts = {};
  while (true) {
    await screen(label);
    for (const issue of catalog.issues) console.log(chalk.yellow(TERM_GUTTER + issue));
    if (!items.length) {
      session.notice = catalog.issues.join("\n") || "当前没有可安装的内容。";
      return "back";
    }
    const ids = await chooseMany(isSkill ? "选择技能:" : "选择插件:", items, content, { all: true, first: true });
    if (!Array.isArray(ids)) return ids;
    while (true) {
      await screen(label);
      showNotice(session);
      const choices = toolChoices(supported);
      if (!isSkill) {
        const selected = items.filter(option => ids.includes(option.value));
        for (const choice of choices) {
          if (!selected.some(option => option.item.hosts.includes(choice.value))) choice.disabled = "没有可安装的组合";
        }
      }
      const next = await chooseMany("选择工具:", choices, hosts);
      if (next === "back") break;
      if (next === "exit") return "exit";
      const toolIds = next;
      const jobs = [], skipped = [];
      for (const toolId of toolIds) {
        const tool = tools.find(t => t.id === toolId);
        for (const id of ids) {
          const { item } = items.find(option => option.value === id);
          if (isSkill) {
            jobs.push(skillJob({
              tool, id, action: "install", skill: item, snapshot, available: () => commandExists(tool.command),
            }));
          } else if (item.hosts.includes(toolId)) {
            jobs.push(await pluginJob({ toolId, id, action: "install", snapshot }));
          } else {
            skipped.push({ toolId, id, reason: "该工具清单中没有此插件" });
          }
        }
      }
      const result = await preview(jobs, skipped, label);
      if (result !== "back") return result;
    }
  }
}

async function uninstallFlow(kind, session) {
  const inventory = session.inventory;
  const recovery = await selectRecovery({ kind, session, pick });
  if (recovery) return Array.isArray(recovery) ? preview(recovery, [], "核验原卸载操作") : recovery;
  const rows = inventory.rows.filter(row => row.kind === kind && !row.stale && !row.uncertain);
  const tools = TOOLS.filter(tool => rows.some(row => row.toolId === tool.id));
  if (!tools.length) {
    session.notice = "没有已核实的可卸载内容。";
    return "back";
  }
  const isSkill = kind === "skill";
  const label = "已安装的受管内容（离线卸载）";
  const hosts = {}, entries = new Map();
  let toolIds, step = 0;
  while (true) {
    await screen(label);
    if (step === 0) {
      toolIds = await chooseMany("选择工具:", toolChoices(tools), hosts, { first: true });
      if (!Array.isArray(toolIds)) return toolIds;
      step++;
      continue;
    }
    if (step <= toolIds.length) {
      const toolId = toolIds[step - 1];
      const options = rows.filter(row => row.toolId === toolId).map(row => ({
        value: rowValue(row), name: row.name + " · " + targetLabel(row),
      }));
      if (!entries.has(toolId)) entries.set(toolId, {});
      const answer = await chooseMany(`选择 ${toolName(toolId)} 的${isSkill ? "技能" : "插件"}:`, options, entries.get(toolId));
      if (answer === "back") { step--; continue; }
      if (answer === "exit") return "exit";
      step++;
      continue;
    }
    const jobs = [];
    for (const toolId of toolIds) {
      const tool = tools.find(t => t.id === toolId);
      for (const value of entries.get(toolId).selected) {
        const { id, mode } = rows.find(row => row.toolId === toolId && rowValue(row) === value);
        jobs.push(isSkill ? skillJob({ tool, id, mode, action: "uninstall" })
          : await pluginJob({ toolId, id, action: "uninstall" }));
      }
    }
    const result = await preview(jobs, [], label);
    if (result !== "back") return result;
    step--;
  }
}

// ── Main ──
async function useCachedSource(session, failure) {
  const cached = await acquireCachedSource();
  if (!cached) {
    session.notice = `${failure.replace(/。$/, "")}。本地没有可用缓存，请检查网络后重试。`;
    return null;
  }
  console.log(chalk.yellow(TERM_GUTTER + failure));
  try {
    const choice = await pick({
      message: `是否使用本地缓存 ${cached.tag} 继续安装？`,
      choices: [
        { name: "返回，不安装", value: "back" },
        { name: "使用此缓存（未确认是最新版本）", value: "cache" },
      ],
    });
    if (choice !== "cache") return null;
    session.source = cached;
    session.usedFallback = true;
    return cached;
  } finally {
    // 只有明确接受后，缓存占用才交由本次交互在退出时释放。
    if (session.source !== cached) {
      try { await cached.release?.(); } catch { /* ignore release failures */ }
    }
  }
}

async function ensureSource(session) {
  // 技能和插件共用本轮选定的快照。未取得快照时下次进入可重试。
  if (session.source) {
    const held = session.source;
    try {
      held.verify?.();
      return held;
    } catch (error) {
      session.source = null;
      session.plugins = null;
      session.usedFallback = false;
      session.notice = `本次安装已停止：${error.message.replace(/。$/, "")}。重新进入安装页可再次获取来源。`;
      try { await held.release?.(); } catch { /* 已停止使用失效的来源 */ }
      return null;
    }
  }
  showProgress("正在获取技能与插件…");
  let failure;
  try {
    session.source = await refreshPublicSource();
    return session.source;
  } catch (error) {
    failure = error.message;
  } finally {
    clearProgress();
  }
  return useCachedSource(session, failure);
}

function showNotice(session) {
  if (session.notice) {
    console.log(chalk.yellow(TERM_GUTTER + session.notice));
    session.notice = "";
  }
}

export async function runInteractive() {
  const session = { source: null, usedFallback: false, inventory: refreshInstalled() };
  try {
    while (true) {
      await screen(sourceLabel(session));
      showInventoryIssues(session.inventory, console.log);
      showNotice(session);
      const action = await pick({
        message: "选择操作:",
        choices: [
          { name: padChoice("安装 / 更新"), value: "install" },
          { name: padChoice("卸载"), value: "uninstall" },
          { name: padChoice("查看已安装"), value: "list" },
          { name: padChoice("退出"), value: "exit" },
        ],
      });
      if (action === "exit") break;

      let result;
      if (action === "list") result = await installedView(session, ensureSource);
      else {
        const kind = await selectKind(action === "install" ? "选择要安装的内容类型:" : "选择要卸载的内容类型:");
        if (kind === "__back__") continue;
        if (kind === "__exit__") break;
        result = action === "install" ? await installFlow(kind, session) : await uninstallFlow(kind, session);
      }
      if (result === "exit") break;
      if (result === "done") {
        session.inventory = refreshInstalled(session.inventory);
        showInventoryIssues(session.inventory, console.log);
        await ask("按回车返回主菜单…");
      }
    }
  } finally {
    try { await session.source?.release?.(); } catch { /* ignore release failures */ }
  }
  console.log(chalk.gray("\n" + TERM_GUTTER + "👋 Bye!\n"));
}
