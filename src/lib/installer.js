import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspectLocal, inspectTree } from "./content.js";
import { assertParents, digest, ownedWork, stat } from "./installation-record.js";

const changed = path => new Error("目标在操作期间发生变化，已保留：" + path);
const same = (a, b) => a?.fingerprint === b?.fingerprint && digest(a?.stamp ?? null) === digest(b?.stamp ?? null);
const fileSteps = new Set(["files", "remove", "legacy"]);

function read(target) {
  assertParents(target.path);
  return inspectLocal(target);
}

// 文件移出原位置后，其他进程持有的句柄仍可能修改它。此时不能清理。
function verifyOriginals(record) {
  const work = ownedWork(record.operation);
  if (!work) return;
  for (const [name, plan] of [["backup", record], ["removed", record], ["legacy", record.legacy]]) {
    const path = join(work, name);
    if (!stat(path)) continue;
    try {
      if (!plan?.local || !same(read({ ...plan.target, path }), plan.local)) throw changed(path);
    } catch (error) {
      throw Object.assign(error, { unknown: true });
    }
  }
}

function checkFile(step, record) {
  verifyOriginals(record);
  const { target, local } = step === "legacy" ? record.legacy : record;
  const found = read(target);
  if (step === "files") {
    if (found?.fingerprint === record.candidate.fingerprint) return true;
    if (!found && local) {
      const root = ownedWork(record.operation);
      if (root && same(read({ ...target, path: join(root, "backup") }), local)) return false;
      throw changed(target.path);
    }
  } else if (!found) return true;
  if (!same(found, local)) throw changed(target.path);
  return false;
}

function stage(job, record, root) {
  const next = join(root, "next");
  if (stat(next)) rmSync(next, { recursive: true });
  mkdirSync(next);
  const output = inspectTree(job.sourceDir, { kind: record.target.kind, candidate: true,
    emit(relative, bytes, mode) {
      const dest = join(next, relative);
      if (!bytes) mkdirSync(dest);
      else {
        writeFileSync(dest, bytes, { mode, flag: "wx" });
        if (process.platform !== "win32" && mode & 0o111) chmodSync(dest, mode);
      }
    } });
  if (output.fingerprint !== record.candidate.fingerprint ||
    read({ ...record.target, path: next }).fingerprint !== output.fingerprint) {
    throw new Error("候选内容发生变化，请重新预览");
  }
  return next;
}

function moveOriginal(target, original, backup) {
  if (!same(read(target), original) || stat(backup)) throw changed(target.path);
  renameSync(target.path, backup);
  if (!same(read({ ...target, path: backup }), original)) throw changed(backup);
}

function runFile(job, step, record) {
  const root = ownedWork(record.operation);
  if (!root) throw new Error("缺失原操作的工作目录");
  const { target, local } = step === "legacy" ? record.legacy : record;
  if (step !== "files") {
    if (step === "legacy" && read(record.target)?.fingerprint !== record.candidate.fingerprint) {
      throw changed(record.target.path);
    }
    moveOriginal(target, local, join(root, step === "legacy" ? "legacy" : "removed"));
    return;
  }
  const next = stage(job, record, root);
  const backup = join(root, "backup");
  assertParents(target.path);
  mkdirSync(dirname(target.path), { recursive: true });
  if (local && !stat(backup)) moveOriginal(target, local, backup);
  if (stat(target.path)) throw changed(target.path);
  try { renameSync(next, target.path); }
  catch (error) {
    // 只撤回本次独占、尚未被其他人改写的替换。
    if (local && !stat(target.path) && same(read({ ...target, path: backup }), local)) {
      renameSync(backup, target.path);
    }
    throw error;
  }
}

export function withFileSteps(job) {
  return {
    ...job,
    check(step, record) {
      return fileSteps.has(step) ? checkFile(step, record) : job.check(step, record);
    },
    run(step, record) {
      return fileSteps.has(step) ? runFile(job, step, record) : job.run(step, record);
    },
    verifyWork(record) {
      verifyOriginals(record);
      job.verifyWork?.(record);
    },
    async verify(record) {
      if (record.target.mode !== "market") {
        const local = read(record.target);
        if (record.action === "install" ? local?.fingerprint !== record.candidate.fingerprint : local !== null) {
          throw changed(record.target.path);
        }
        if (record.legacy && read(record.legacy.target)) throw changed(record.legacy.target.path);
      }
      await job.verify?.(record);
    },
  };
}
