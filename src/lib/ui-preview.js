import chalk from "chalk";
import { TOOLS } from "./constants.js";
import { confirmation } from "./operation-plan.js";
import { describePlan, planLabel, targetLabel } from "./operation-labels.js";
import { executeSelection } from "./ui-execution.js";
import { TERM_GUTTER, printTable } from "./ui-output.js";
import { chooseMany, pick, screen } from "./ui-prompt.js";

const filters = {
  all: ["全部项目", () => true],
  update: ["仅可更新", plan => !plan.risks.length && planLabel(plan) === "更新"],
  new: ["仅未安装", plan => planLabel(plan) === "安装"],
  protected: ["待核实或受保护", plan => plan.blocked || plan.risks.length],
};
const toolName = id => TOOLS.find(tool => tool.id === id)?.name ?? id;
const actionable = plan => !plan.blocked && (plan.record || plan.pending);
const eligible = plan => actionable(plan) && !plan.risks.length;
const title = target => `${toolName(target.toolId)} / ${target.id} · ${targetLabel(target)}`;

function previewStatus(plan) {
  if (plan.blocked) return "待核实";
  if (plan.risks.length) return "受保护";
  const action = planLabel(plan);
  if (["安装", "更新"].includes(action) && plan.candidate?.version) return "待" + action + " · " + plan.candidate.version;
  return ["安装", "更新", "卸载"].includes(action) ? "待" + action : action;
}

function approvals(selected) {
  const confirm = new Map();
  for (const job of selected) {
    if (!job.plan.risks.length || confirm.has(job)) continue;
    const { toolId, id } = job.plan.target;
    const group = selected.filter(j => j.plan.target.toolId === toolId && j.plan.target.id === id);
    const token = confirmation(group.map(j => j.plan));
    for (const member of group) confirm.set(member, token);
  }
  return confirm;
}

function omitted(plan) {
  const { target: { id, toolId }, blocked, risks } = plan;
  if (blocked) return { id, toolId, reason: blocked, label: "待核实" };
  if (!actionable(plan)) return { id, toolId, reason: "已满足要求", label: "无需操作" };
  return { id, toolId, reason: risks.length ? "受保护，未确认" : "未选择执行" };
}

// 筛选和调整只缩小既有作业的范围，不能用内容和工具重新组合。
export async function preview(jobs, skipped, label) {
  const uninstall = jobs[0].plan.action === "uninstall";
  const action = uninstall ? "卸载" : "安装";
  let scope = "all";
  let chosen = new Set(jobs.filter(job => eligible(job.plan)));
  let manual = {};
  while (true) {
    await screen(label);
    const visible = jobs.filter(job => filters[scope][1](job.plan));
    const selected = visible.filter(job => chosen.has(job));
    const unsupported = scope === "all" ? skipped : [];
    console.log(chalk.cyan.bold(TERM_GUTTER + `━━━ ${action}预览 · ${filters[scope][0]} ━━━\n`));
    printTable(`待${action}内容`, ["工具", "内容", "操作", "形态", "执行"], [
      ...visible.map(job => {
        const { plan } = job;
        const { target } = plan;
        const status = chosen.has(job) && plan.risks.length ? "已确认 · " + planLabel(plan) : previewStatus(plan);
        return [toolName(target.toolId), target.id, status, targetLabel(target), chosen.has(job) ? "✓" : "—"];
      }),
      ...unsupported.map(item => [toolName(item.toolId), item.id, "不支持", item.reason, "—"]),
    ]);
    const choices = [];
    if (selected.length) choices.push({ name: `✓ 确认${action} ${selected.length} 项`, value: "confirm" });
    if (jobs.length > 1) choices.push({ name: "调整操作清单", value: "adjust" });
    choices.push({ name: "↩ 上一步", value: "back" });
    for (const job of visible) {
      const { plan } = job;
      if (plan.risks.length || plan.blocked || plan.pending || plan.legacy) console.log(TERM_GUTTER + describePlan(plan));
      if (plan.blocked || !plan.risks.length) continue;
      choices.push({
        name: `${chosen.has(job) ? "取消确认" : "核对风险"} · ${title(plan.target)}`,
        value: "risk:" + jobs.indexOf(job),
      });
    }
    choices.push({ name: "↩ 返回主菜单", value: "home" }, { name: "✕ 退出", value: "exit" });
    const answer = await pick({ message: selected.length ? "确认" + action + "？" : "没有默认可执行的项目", choices });
    if (["exit", "back", "home"].includes(answer)) return answer;
    if (answer === "confirm" && selected.length) {
      const others = visible.filter(job => !chosen.has(job)).map(job => omitted(job.plan));
      return executeSelection(selected, { confirm: approvals(selected), skipped: [...unsupported, ...others] });
    }
    if (answer === "adjust") {
      const next = await pick({
        message: "调整操作清单",
        choices: [
          ...Object.entries(filters).filter(([key]) => !uninstall || !["new", "update"].includes(key))
            .map(([value, [name, matches]]) => ({ value, name: name + " · " + jobs.filter(job => matches(job.plan)).length })),
          { name: "逐项选择当前范围", value: "manual" },
          { name: "返回预览", value: "back" },
        ],
      });
      if (Object.hasOwn(filters, next)) {
        scope = next;
        chosen = new Set(jobs.filter(job => filters[scope][1](job.plan) && eligible(job.plan)));
        manual = {};
      } else if (next === "manual") {
        const options = visible.map(job => ({
          name: title(job.plan.target) + " · " + previewStatus(job.plan), value: String(jobs.indexOf(job)),
          disabled: !eligible(job.plan) && !chosen.has(job),
        }));
        if (!options.some(option => !option.disabled)) continue;
        manual.selected ??= [...chosen].map(job => String(jobs.indexOf(job)));
        const ids = await chooseMany("选择要执行的实际目标", options, manual);
        if (ids === "exit") return "exit";
        if (Array.isArray(ids)) chosen = new Set(ids.map(id => jobs[id]));
      }
      continue;
    }
    const job = jobs.find((_, index) => answer === "risk:" + index);
    if (!job || job.plan.blocked || !job.plan.risks.length) return "back";
    manual = {};
    if (chosen.delete(job)) continue;
    const decision = await pick({
      message: describePlan(job.plan),
      choices: [
        { name: "取消，保留现有内容", value: "back" },
        { name: "确认以上影响，加入执行清单", value: "approve" },
      ],
    });
    if (decision === "approve") chosen.add(job);
  }
}
