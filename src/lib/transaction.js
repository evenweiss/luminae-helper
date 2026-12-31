import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { digest, eraseRecord, ownedWork, prepareWork, readTargetRecord, workPath, writeRecord } from "./installation-record.js";

const transient = new Set(["EBUSY", "EMFILE", "ENFILE", "EAGAIN", "ETIMEDOUT"]);
const labels = { unchanged: "无需操作", recovered: "已核实并收尾", failed: "失败",
  partial: "部分完成", unknown: "待核实", skipped: "已跳过", cancelled: "已取消" };

function completedLabel(plan) {
  if (plan.action === "uninstall") return "已卸载";
  if (plan.legacy) return "已迁移";
  if (!plan.local) return "已安装";
  return ["A1", "A4", "A6"].includes(plan.decision) ? "已修复登记" : "已更新";
}

export function result(plan, status, message = labels[status] ?? completedLabel(plan), attempts = 0) {
  return { target: plan.target, action: plan.action, status, message, attempts,
    success: ["success", "unchanged", "recovered"].includes(status) };
}

async function perform(job, step, record, retry) {
  const { run, check } = job;
  // 中断可能发生在操作实际生效后、落账前。重放前以实际证据为准。
  async function verified() {
    try { return await check(step, record); }
    catch (error) {
      if (record.started === step && !["files", "remove", "legacy"].includes(step)) error.unknown = true;
      throw error;
    }
  }
  if (await verified()) return 0;
  if (record.completed.includes(step)) throw new Error("已核实的步骤状态发生变化：" + step);
  record.started = step;
  writeRecord("pending", record);
  for (let i = 1; ; i++) {
    let error;
    try { await run(step, record); }
    catch (e) { error = e; }
    if (await verified()) return i;
    if (!retry || i === 3 || !transient.has(error?.code)) {
      throw Object.assign(error ?? new Error(job.failure?.(step) ?? ("操作后复核未通过：" + step)), { attempts: i });
    }
    await delay(30 * i);
  }
}

function commit(record) {
  const { action, operation, target, baseline, candidate, source, legacy } = record;
  const previous = readTargetRecord("baseline", target);
  if (previous && previous.operation !== operation && digest(previous) !== digest(baseline)) {
    throw new Error("安装基线已变，请核对记录");
  }
  if (action === "uninstall") {
    eraseRecord("baseline", target, baseline?.operation);
  } else {
    if (legacy) eraseRecord("baseline", legacy.target, legacy.baseline?.operation);
    writeRecord("baseline", { operation, target, fingerprint: candidate.fingerprint, source,
      version: record.installedVersion, evidence: record.verified });
  }
}

export async function transact(job, context) {
  const { plan } = job;
  let record, changed = false, attempts = 1;
  const pending = readTargetRecord("pending", plan.target);
  if (!pending && !plan.record) return result(plan, "unchanged");
  if (pending) {
    if (pending.operation !== plan.pending) throw new Error("已有未完成操作，需重新核验");
    record = pending;
  } else {
    record = { ...plan, operation: randomUUID(), batch: context.batch, request: context.request,
      approval: context.approval, completed: [], started: null };
    prepareWork(record);
  }
  try {
    if (!record.finalizing && !ownedWork(record.operation)) throw new Error("找不到原操作的恢复材料");
    job.verifyWork?.(record);
    for (const step of record.steps) {
      const count = await perform(job, step, record, step === "files" && record.target.kind === "skill");
      if (count) changed = true;
      attempts = Math.max(count, attempts);
      if (!record.completed.includes(step)) {
        record.completed.push(step);
        record.started = null;
        writeRecord("pending", record);
      }
    }
    await job.verify?.(record);
    job.verifyWork?.(record);
    record.finalizing = true;
    writeRecord("pending", record);
    commit(record);
    const work = ownedWork(record.operation);
    if (work) {
      job.verifyWork?.(record);
      const owned = new Set(["owner", "backup", "removed", "legacy", "market-previous"]);
      if (readdirSync(work).some(name => !owned.has(name))) {
        throw Object.assign(new Error("恢复目录含未核实的内容，已保留"), { unknown: true });
      }
      rmSync(work, { recursive: true });
    }
    eraseRecord("pending", plan.target, record.operation);
    return result(plan, pending && !changed ? "recovered" : changed ? "success" : "unchanged", undefined, attempts);
  } catch (error) {
    const status = error.unknown ? "unknown" : changed || record.completed.length || record.finalizing ? "partial" : "failed";
    const message = labels[status] + "：" + error.message + "。核对后重发原请求，恢复位置 " + workPath(record.operation);
    return result(plan, status, message, error.attempts ?? attempts);
  }
}
