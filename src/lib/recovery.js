import { digest, pendingOperations, readTargetRecord, targetKey } from "./installation-record.js";

export function matchUninstall({ kind, toolId, names, all, confirm, market }) {
  const { items, issues } = pendingOperations();
  if (issues.length) throw new Error("恢复记录无法核实：" + issues.join("、"));
  const pending = items.filter(r => r.target.kind === kind && r.target.toolId === toolId &&
    (!market || r.target.market === market) &&
    (all || names.includes(r.target.id)));
  if (!pending.length) return { pending, issues };
  if (pending.some(r => r.action !== "uninstall")) throw new Error("有未完成安装，请先按原来源核验安装");
  const request = pending[0].request;
  const batches = new Set(pending.map(r => r.batch));
  const exact = request && Boolean(request.all) === Boolean(all) &&
    (all || digest([...request.names].sort()) === digest([...names].sort()));
  if (batches.size !== 1 || (!exact && (all || names.length !== 1))) {
    const targets = pending.map(r => r.target.id + " / " + r.target.mode + " / " + r.operation);
    throw new Error("恢复范围不唯一，请在「卸载 → 待收尾」选择原操作，或按单个 ID 核验：" + targets.join("、"));
  }
  if (confirm && pending.some(r => confirm === r.approval)) throw new Error("原摘要已失效，请不带摘要重发以核验收尾");
  return { pending, issues };
}

export function resumePlan(plan, record) {
  if (!record) return plan;
  const { action, target, candidate, source } = plan;
  if (action !== record.action || targetKey(target) !== targetKey(record.target)) {
    throw new Error("存在另一项未完成操作，请先核验原操作");
  }
  if (action === "install" && (candidate?.fingerprint !== record.candidate?.fingerprint ||
    digest(source ?? null) !== digest(record.source ?? null))) {
    throw new Error("候选或来源已变，请按原安装来源核验待收尾操作 " + record.operation);
  }
  const token = digest([plan.token, record.operation, record.completed, record.started]);
  return { ...record, token, pending: record.operation, risks: [], blocked: undefined };
}

export function currentPlan(plan) {
  return resumePlan(plan, readTargetRecord("pending", plan.target));
}
