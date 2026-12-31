import { currentPlan } from "./recovery.js";
import { join } from "node:path";
import { assertParents, digest, readTargetRecord, stat, targetKey } from "./installation-record.js";
import { inspectLocal, inspectTree } from "./content.js";

export function compareContent(b, l, c) {
  if (!l) return "new";
  if (!b) return l === c ? "A6" : "A7";
  if (b === l) return l === c ? "A1" : "A2";
  if (b === c) return "A3";
  return l === c ? "A4" : "A5";
}

function newer(a, b) {
  if (![a, b].every(v => typeof v === "string" && /^v?\d+\.\d+\.\d+$/.test(v))) return false;
  const parts = v => v.replace(/^v/, "").split(".").map(BigInt);
  const before = parts(a), after = parts(b);
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) return before[i] > after[i];
  return false;
}

// 宿主登记和文件内容独立判定。缺少能力、归属或完整证据时不生成可确认动作。
export function planChange({ target, action, local, candidate, source, baseline, blocked, risks = [],
  before = [], after = [], nativeOnly = false, evidence, legacy }) {
  const install = action === "install";
  const decision = install ? compareContent(baseline?.fingerprint, local?.fingerprint, candidate?.fingerprint) : "remove";
  const replace = !["A1", "A4", "A6"].includes(decision);
  const warnings = [...risks];
  if (!install && !local) blocked ||= "目标未安装";
  if (install && !candidate) blocked ||= "没有可验证的候选内容";
  if (local && replace) {
    if (!baseline) warnings.push("历史安装缺少可信基线");
    else if (baseline.fingerprint !== local.fingerprint) warnings.push("本地内容已修改");
  }
  const extras = [];
  if (install && local) {
    if (source?.identity && baseline?.source?.identity && source.identity !== baseline.source.identity) {
      warnings.push("来源变化");
    }
    if (newer(local.version, candidate?.version) || newer(baseline?.source?.tag, source?.tag)) {
      warnings.push("可能降级");
    }
    const incoming = new Set(candidate?.files);
    for (const name of local.files ?? []) if (!incoming.has(name)) extras.push(name);
  }
  if (legacy) warnings.push("迁移后删除旧命令", ...legacy.risks);
  const steps = [...before];
  if (replace && !nativeOnly) steps.push(install ? "files" : "remove");
  steps.push(...after);
  if (legacy) steps.push("legacy");
  const record = !install || decision !== "A1" || steps.length > 0 || warnings.length > 0;
  const plan = { target, action, decision, source, baseline, local, candidate, evidence, legacy, extras,
    risks: [...new Set(warnings)], steps, record, blocked };
  return { ...plan, token: digest(plan) };
}

export function blockedPlan(target, action, error) {
  return planChange({ target, action, blocked: error.message || String(error) });
}

export function planFileChange(options) {
  const { target, action, sourceDir } = options;
  assertParents(target.path);
  const baseline = readTargetRecord("baseline", target);
  const local = inspectLocal(target);
  const candidate = action === "install" ? inspectTree(sourceDir, { kind: target.kind, candidate: true }) : null;
  if (local && options.version) local.version = options.version;
  if (candidate && options.candidateVersion) candidate.version = options.candidateVersion;
  return planChange({ ...options, baseline, local, candidate });
}

export function planSkill({ tool, id, action, mode = "dir", skill, source }) {
  const file = mode === "file";
  const target = { toolId: tool.id, kind: "skill", mode, id };
  try {
    if (!id || /[\\/\0]/.test(id) || id === "." || id === ".." || (file && action === "install")) {
      throw new Error("无效技能目标");
    }
    if (action === "install" && !skill?.sourceDir) throw new Error("找不到 " + id + " 的技能源。");
    target.path = file ? join(tool.commandDir(), id + ".md") : join(tool.skillDir(), id);
    let legacy;
    if (action === "install" && tool.commandDir) {
      const path = join(tool.commandDir(), id + ".md");
      assertParents(path);
      if (stat(path)) {
        legacy = planFileChange({ target: { ...target, mode: "file", path }, action: "uninstall" });
        if (legacy.blocked || readTargetRecord("pending", legacy.target)) throw new Error("旧命令待核实：" + path);
      }
    }
    // 明确只选一种形态时，另一形态也属于确认时的匹配集合。
    let evidence;
    if (action === "uninstall" && tool.commandDir && tool.skillDir) {
      const sibling = file ? join(tool.skillDir(), id) : join(tool.commandDir(), id + ".md");
      assertParents(sibling);
      const info = stat(sibling);
      evidence = { sibling, stamp: info ? [info.dev, info.ino, info.birthtimeMs, info.mtimeMs] : null };
    }
    return planFileChange({ target, action, sourceDir: skill?.sourceDir, source, legacy, evidence });
  } catch (error) { return blockedPlan(target, action, error); }
}

// 同名匹配集合和实际选中集合均属于确认范围。迁移始终只有一个整体计划。
export function confirmation(plans, selected = plans) {
  const identities = entries => entries.map(p => [targetKey(p.target), p.token]).sort();
  return digest([identities(plans), identities(selected)]);
}

export function choicesFor(plans) {
  const valid = plans.filter(p => !p.blocked);
  if (!valid.length) return [];
  const scopes = valid.length > 1 ? [...valid.map(p => [p]), valid] : [valid];
  return scopes.map(selected => ({ selected, token: confirmation(plans, selected) }));
}

// 快照路径是临时租约，确认只绑定稳定的来源和提交。
export function skillJob({ tool, id, action, mode, skill, snapshot, available, pending }) {
  const source = action === "install" && snapshot
    ? { identity: "public", tag: snapshot.tag, commit: snapshot.commit } : undefined;
  function refresh() {
    const plan = planSkill({ tool, id, action, mode, skill, source });
    if (action === "install" && available && !available()) {
      return blockedPlan(plan.target, action, new Error("未检测到 " + tool.name));
    }
    if (!plan.target.path) return plan;
    try {
      const current = currentPlan(plan);
      if (pending && pending.operation !== current.pending) throw new Error("原操作已变化，请重新核验");
      return current;
    }
    catch (error) { return blockedPlan(plan.target, action, error); }
  }
  return { plan: refresh(), refresh, sourceDir: skill?.sourceDir };
}
