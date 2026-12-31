import { TOOLS, snapshotSkills } from "./constants.js";
import { commandExists } from "../utils/platform.js";
import { compareSemver, printVersions, queryVersions } from "../utils/version.js";
import { collectInstalled } from "./inventory.js";
import { targetKey } from "./installation-record.js";
import { skillJob } from "./operation-plan.js";
import { pluginJob } from "./plugin-job.js";
import { targetLabel } from "./operation-labels.js";
import { TERM_GUTTER, printTable } from "./ui-output.js";
import { ask, pick, screen } from "./ui-prompt.js";
import { preview } from "./ui-preview.js";

export function refreshInstalled(previous) {
  let current;
  try {
    current = collectInstalled();
  } catch (error) {
    current = { status: "failed", issues: [error.message], rows: [] };
  }
  if (!previous?.rows.length || !current.issues.length) return current;
  // 旧行只用于展示。当前扫描未受影响的范围中，消失的条目不再保留。
  const keys = new Set(current.rows.map(targetKey));
  const stale = previous.rows.filter(row => current.status === "failed" ||
    current.scans?.some(scan => scan.issues.length && scan.kind === row.kind && scan.toolId === row.toolId
      && (!scan.mode || scan.mode === row.mode) && !keys.has(targetKey(row))));
  if (!stale.length) return current;
  return {
    ...current,
    status: current.status === "failed" ? "stale" : current.status,
    rows: [...current.rows, ...stale.map(row => ({ ...row, stale: true }))],
  };
}

export function showInventoryIssues(content, report) {
  if (content.status === "failed") report(TERM_GUTTER + "无法读取已安装内容，请检查本地目录及宿主配置。");
  else if (content.issues.length) report(TERM_GUTTER + "已安装清单不完整，请检查以下位置。");
  for (const issue of content.issues) report(TERM_GUTTER + "已安装内容扫描失败：" + issue);
  if (content.rows.some(row => row.stale)) report(TERM_GUTTER + "上次扫描结果可能过期，仅供查看。");
  for (const record of content.pending ?? []) {
    const { toolId, id } = record.target;
    report(TERM_GUTTER + `待收尾：${toolId} / ${id}（${record.action === "install" ? "安装" : "卸载"}）`);
  }
}

export function printInstalledContent(content = refreshInstalled(), report = console.error) {
  const { rows } = content;
  showInventoryIssues(content, report);
  if (content.status === "empty") {
    console.log(TERM_GUTTER + "没有检测到 Helper 管理的技能或插件。");
  } else if (rows.length) {
    printTable("已安装内容", ["类型", "工具", "条目", "版本", "形态"],
      rows.map(row => [
        row.type, row.tool, row.name + (row.stale ? "（可能过期）" : row.uncertain ? "（待核实）" : ""),
        row.version, row.mode === "file" ? "旧命令文件" : row.mode === "market" ? `${row.market} / ${row.scope}` : "目录",
      ]));
  }
  return content;
}

export function sourceLabel(session) {
  if (!session.source) return "";
  const tag = session.source.tag;
  const text = session.usedFallback ? `使用旧缓存 ${tag}（未确认最新）` : `技能与插件来源 ${tag}`;
  return session.versions?.tag && compareSemver(session.versions.tag, tag) > 0
    ? text + ` · 最新来源 ${session.versions.tag}，本次仍使用 ${tag}，重启后可获取新版本。`
    : text;
}

async function selectedRow(row, session, ensureSource) {
  await screen(sourceLabel(session));
  console.log(TERM_GUTTER + [row.tool, row.type, row.id, row.version, targetLabel(row)].join(" · "));
  if (row.path) console.log(TERM_GUTTER + row.path);
  const readonly = row.stale || row.uncertain;
  if (readonly) console.log(TERM_GUTTER + "此项待核实，请先刷新本地清单。");
  const action = await pick({
    message: "选择操作",
    choices: [
      { name: "↩ 返回清单", value: "back" },
      ...(!readonly ? [{ name: "更新此项", value: "install" }, { name: "卸载此项", value: "uninstall" }] : []),
    ],
  });
  if (readonly || !["install", "uninstall"].includes(action)) return "back";
  const { toolId, mode, kind, id } = row;
  const tool = TOOLS.find(t => t.id === toolId);
  const update = action === "install";
  if (update && mode === "file") {
    session.notice = "此项是旧命令文件。如需迁移，请从「安装 / 更新」核对新旧两个位置。";
    return "back";
  }
  const snapshot = update ? await ensureSource(session) : null;
  if (update && !snapshot) return "back";
  const skill = update && kind === "skill" ? snapshotSkills(snapshot).find(item => item.id === id) : undefined;
  const job = kind === "skill"
    ? skillJob({ tool, id, mode, action, skill, snapshot, available: () => commandExists(tool.command) })
    : await pluginJob({ toolId, id, action, snapshot });
  const { plan } = job;
  if (plan.blocked || !plan.local || plan.pending || plan.legacy || targetKey(plan.target) !== targetKey(row)) {
    const recovery = update ? "请从「安装 / 更新」按原来源重试。" : "请从「卸载」选择待收尾操作。";
    session.notice = plan.blocked || (plan.pending ? "原操作尚未完成，" + recovery :
      "原目标已改变或涉及其他内容，请刷新本地清单并从主菜单重新核对。");
    return "back";
  }
  return preview([job], [], update ? sourceLabel(session) : "核对已安装内容");
}

export async function installedView(session, ensureSource) {
  let query = "", tool, kind, cursor;
  while (true) {
    await screen(sourceLabel(session));
    const inventory = session.inventory;
    const rows = inventory.rows.filter(row => (!tool || row.toolId === tool)
      && (!kind || row.kind === kind)
      && [row.id, row.name, row.displayName].some(text => text?.toLowerCase().includes(query.toLowerCase())));
    console.log(TERM_GUTTER + "━━━ 已安装内容 ━━━");
    showInventoryIssues(inventory, console.log);
    if (session.versions) printVersions(session.versions);
    if (session.notice) {
      console.log(TERM_GUTTER + session.notice);
      session.notice = "";
    }
    if (!rows.length && inventory.status === "empty") console.log(TERM_GUTTER + "没有检测到 Helper 管理的技能或插件。");
    else if (!rows.length && inventory.rows.length) console.log(TERM_GUTTER + "当前筛选没有匹配项。");
    const choices = [
      { name: "↩ 返回主菜单", value: "back" },
      { name: "按名称或 ID 搜索" + (query ? " · " + query : ""), value: "search" },
      { name: "按工具筛选" + (tool ? " · " + tool : ""), value: "tool" },
      { name: "按类型筛选" + (kind ? " · " + (kind === "skill" ? "技能" : "插件") : ""), value: "kind" },
      { name: "刷新本地清单", value: "refresh" },
      { name: "主动检查更新", value: "check" },
      ...rows.map(row => ({
        value: targetKey(row),
        name: [row.tool, row.type, row.name + (row.stale ? "（可能过期）" : row.uncertain ? "（待核实）" : ""),
          row.version, targetLabel(row)].join(" · "),
      })),
    ];
    cursor = await pick({
      message: `查看已安装（${rows.length} / ${inventory.rows.length}）`,
      choices, default: choices.some(choice => choice.value === cursor) ? cursor : "back",
    });
    if (cursor === "back") return "home";
    if (cursor === "search") query = (await ask("搜索名称或 ID（留空清除）")).trim();
    else if (cursor === "refresh") session.inventory = refreshInstalled(inventory);
    else if (cursor === "check") session.versions = await queryVersions();
    else if (cursor === "tool") {
      const value = await pick({
        message: "按工具筛选",
        choices: [{ name: "全部工具", value: "all" }, ...TOOLS.map(t => ({ name: t.name, value: t.id }))],
      });
      tool = value === "all" ? null : value;
    } else if (cursor === "kind") {
      const value = await pick({
        message: "按类型筛选",
        choices: [{ name: "全部类型", value: "all" }, { name: "技能", value: "skill" }, { name: "插件", value: "plugin" }],
      });
      kind = value === "all" ? null : value;
    } else {
      const row = rows.find(item => targetKey(item) === cursor);
      if (!row) return "home";
      const result = await selectedRow(row, session, ensureSource);
      if (result !== "back") return result;
    }
  }
}
