import { TOOLS } from "./constants.js";
import { pluginJob } from "./plugin-job.js";
import { skillJob } from "./operation-plan.js";
import { pluginHostNote, targetLabel } from "./operation-labels.js";
import { executeJobs } from "./executor.js";
import { printTable } from "./ui-output.js";

const title = toolId => TOOLS.find(t => t.id === toolId)?.name ?? toolId;

export async function selectRecovery({ kind, session, pick }) {
  const pending = (session.inventory.pending ?? []).filter(r => r.action === "uninstall" && r.target.kind === kind);
  if (!pending.length) return null;
  const answer = await pick({
    message: "选择待收尾操作或普通卸载",
    choices: [
      ...pending.map(({ target, operation }) => ({
        name: ["待收尾", title(target.toolId), target.id, targetLabel(target), operation].join(" · "),
        value: operation,
      })),
      { name: "普通卸载", value: "normal" },
      { name: "返回上一步", value: "back" },
      { name: "退出", value: "exit" },
    ],
  });
  if (answer === "normal") return null;
  if (answer === "back" || answer === "exit") return answer;
  const record = pending.find(r => r.operation === answer);
  if (!record) return "back";
  const { id, toolId, mode } = record.target;
  const params = { action: "uninstall", id, toolId, mode, pending: record };
  const job = kind === "skill" ? skillJob({ ...params, tool: TOOLS.find(t => t.id === toolId) }) : await pluginJob(params);
  if (job.plan.pending !== record.operation) {
    session.notice = "原操作已变化，请刷新清单后再核验。";
    return "back";
  }
  return [job];
}

const labels = { unchanged: "无需操作", recovered: "已收尾", skipped: "已跳过", partial: "部分完成",
  unknown: "待核实", failed: "失败", cancelled: "已取消" };

export async function executeSelection(jobs, { confirm, skipped = [] } = {}) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signal = controller.signal;
  process.on("SIGINT", stop);
  let results;
  try {
    console.log("  ━━━ 执行中 ━━━");
    const options = confirm instanceof Map ? { approvals: confirm } : { confirm };
    results = await executeJobs(jobs, { ...options, signal });
  } finally { process.off("SIGINT", stop); }

  const uninstall = jobs[0]?.plan.action === "uninstall";
  const success = uninstall ? "已卸载" : "已安装";
  const counts = new Map();
  const notes = new Set();
  const lines = [];
  const add = (toolId, name, label, message) => {
    counts.set(label, (counts.get(label) ?? 0) + 1);
    lines.push([title(toolId), name, label, message]);
  };
  for (const row of results) {
    const { target, status, message, attempts } = row;
    const detail = [targetLabel(target), attempts > 1 && "共尝试 " + attempts + " 次",
      !row.success && message].filter(Boolean).join(" · ");
    add(target.toolId, target.id, labels[status] ?? (message || success), detail);
    if (!uninstall && row.success && target.kind === "plugin") notes.add(pluginHostNote(target.toolId));
  }
  for (const row of skipped) add(row.toolId, row.id, row.label ?? "已跳过", row.reason);
  printTable(uninstall ? "卸载结果" : "安装结果", ["工具", "条目", "结果", "说明"], lines);
  const ordered = [success, "已更新", "已迁移", "已修复登记", "无需操作", "已收尾", "失败", "部分完成", "待核实", "已跳过", "已取消"];
  console.log("  " + ordered.filter(k => counts.has(k)).map(k => k + " " + counts.get(k) + " 项").join("，"));
  for (const note of notes) if (note) console.log(note);
  if (signal.aborted) {
    console.log("  已中断，未启动的操作已取消。请核对以上结果和待收尾项。");
    return "exit";
  }
  return "done";
}
