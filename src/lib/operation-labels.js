const hostNotes = {
  codex: "  如插件包含 Hook，请在 Codex 的 Settings → Hooks 或 /hooks 中审阅并信任。",
  "claude-code": "  在新会话或 /reload-plugins 后加载插件，可用 /hooks 查看 Hook。",
  cursor: "  重启 Cursor 或执行 Developer: Reload Window 后加载；组织策略需允许本地插件导入。",
  "hermes-agent": "  已登记并启用，新会话生效。",
  pi: "  已登记到 Pi，新会话加载扩展和技能。",
};

export function pluginHostNote(host) {
  return hostNotes[host] ?? "";
}

export function targetLabel(target) {
  if (target.mode === "market") return target.market + " / " + target.scope;
  return target.mode === "file" ? "旧命令文件" : target.kind === "skill" ? "技能目录" : "插件目录";
}

export function planLabel(plan) {
  if (plan.blocked) return "待核实";
  if (plan.pending) return "核验并收尾";
  if (plan.action === "uninstall") return "卸载";
  if (plan.legacy) return "迁移旧命令";
  if (!plan.steps.length) return plan.record ? "核验基线" : "无需更新";
  if (!plan.local) return "安装";
  if (["A1", "A4", "A6"].includes(plan.decision)) return "修复登记";
  return "更新";
}

export function describePlan(plan) {
  const { target, source, baseline, local, candidate, extras, legacy, blocked, risks } = plan;
  const origin = source ?? baseline?.source;
  return [target.toolId + " / " + target.id + " / " + targetLabel(target) + " · " + planLabel(plan),
    target.path, legacy?.target.path && "将删除 " + legacy.target.path,
    origin && "来源 " + [origin.identity, origin.tag].filter(Boolean).join(" "),
    candidate?.version && (local?.version ?? "未知") + " → " + candidate.version,
    extras?.length && "将移除额外内容 " + extras.join("、"),
    ...risks, blocked].filter(Boolean).join(" · ");
}
