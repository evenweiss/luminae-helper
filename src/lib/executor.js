import { randomUUID } from "node:crypto";
import { choicesFor, confirmation } from "./operation-plan.js";
import { withTargetLocks } from "./target-lock.js";
import { withFileSteps } from "./installer.js";
import { result, transact } from "./transaction.js";
import { targetKey } from "./installation-record.js";

function groupById(jobs) {
  const groups = new Map(), seen = new Set();
  for (const job of jobs) {
    const t = job.plan.target;
    const key = JSON.stringify([t.kind, t.toolId, t.id]);
    const target = targetKey(t);
    if (seen.has(target)) continue;
    seen.add(target);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  return [...groups.values()];
}

async function executeGroup(jobs, context, confirm) {
  const plans = jobs.map(j => j.plan);
  const rejected = message => plans.map(p => result(p, "skipped", p.blocked || message));
  const choices = choicesFor(plans);
  const selected = confirm ? choices.find(c => c.token === confirm)?.selected : plans;
  if (!selected) return rejected("确认摘要已失效，请重新预览");
  if (!confirm && plans.some(p => p.risks.length)) {
    return rejected("已保护，请核对影响并确认").map(r => ({ ...r, choices }));
  }
  if (plans.every(p => p.blocked)) return rejected("无法操作");
  // 单个 ID 可能同时匹配旧命令和目录。恢复时不把明确排除的形态算作失败。
  const request = selected.length < plans.length
    ? { ...context.request, modes: selected.map(p => p.target.mode) } : context.request;
  return withTargetLocks(jobs, async () => {
    const fresh = [];
    for (const job of jobs) fresh.push(await job.refresh());
    if (confirmation(fresh) !== confirmation(plans)) return rejected("目标、来源或操作范围已变，请重新预览");
    const results = [];
    for (const job of jobs) {
      const { plan } = job;
      if (!selected.includes(plan)) continue;
      if (plan.blocked) results.push(result(plan, "skipped", plan.blocked));
      else if (context.signal?.aborted) results.push(result(plan, "cancelled"));
      else {
        try {
          results.push(await transact(withFileSteps(job), { ...context, request, approval: confirm || confirmation(plans) }));
        } catch (error) { results.push(result(plan, "failed", error.message)); }
      }
      // 从同步文件操作回到事件循环，至少经过一轮 I/O 轮询再启动下一目标。
      if (context.signal) await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
    }
    return results;
  });
}

// CLI 和菜单都只提交预览过的目标。每组独立加锁，避免不同批次交叉等待。
export async function executeJobs(jobs, { confirm, approvals, all = false, names, signal, onResult } = {}) {
  const groups = groupById(jobs);
  const context = { batch: randomUUID(), signal,
    request: { all, names: names ?? [...new Set(jobs.map(j => j.plan.target.id))] } };
  if (confirm && (all || context.request.names.length !== 1 || groups.length !== 1)) {
    return jobs.map(j => result(j.plan, "skipped", "确认只适用于单个明确目标"));
  }
  const results = [];
  for (const group of groups) {
    let rows;
    const approval = confirm || group.map(j => approvals?.get(j)).find(Boolean);
    try {
      rows = signal?.aborted ? group.map(j => result(j.plan, "cancelled")) : await executeGroup(group, context, approval);
    } catch (error) { rows = group.map(j => result(j.plan, "failed", error.message)); }
    results.push(...rows);
    for (const row of rows) onResult?.(row);
  }
  return results;
}
