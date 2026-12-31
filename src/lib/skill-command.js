import { snapshotSkills, scanInstalledSkills, TOOLS } from "./constants.js";
import { skillJob } from "./operation-plan.js";
import { runCommandJobs } from "./command-result.js";
import { isDigest } from "./installation-record.js";
import { matchUninstall } from "./recovery.js";
import { refreshPublicSource } from "./public-source.js";
import { commandExists } from "../utils/platform.js";

const usage = `用法：luminae-helper skill install <技能ID...|--all> --tool <工具ID> [--confirm-change <摘要>]
      luminae-helper skill uninstall <技能ID...|--all> --tool <工具ID> [--confirm-change <摘要>]`;
const toolIds = TOOLS.map(tool => tool.id).join("、");

function parse(args) {
  const [action, ...rest] = args;
  const toolIndex = rest.indexOf("--tool");
  if (!["install", "uninstall"].includes(action) || toolIndex < 1) throw new Error(usage);
  const ids = rest.slice(0, toolIndex);
  const [toolId, option, confirm] = rest.slice(toolIndex + 1);
  const all = ids.includes("--all");
  if (!toolId || toolId.startsWith("-") || (all && ids.length !== 1) || (!all &&
    ids.some(id => !id || id.startsWith("-") || id === "." || id === ".." || /[\\/\0]/.test(id)))) {
    throw new Error(usage);
  }
  if (option !== undefined && (option !== "--confirm-change" || all || ids.length !== 1 ||
    !isDigest(confirm) || rest.length !== toolIndex + 4)) throw new Error(usage);
  const tool = TOOLS.find(t => t.id === toolId);
  if (!tool) throw new Error(`不支持工具 ${toolId}。可用工具：${toolIds}`);
  return { action, tool, all, confirm, names: all ? [] : [...new Set(ids)] };
}

async function install(tool, request) {
  const available = () => commandExists(tool.command);
  if (!available()) throw new Error(`未检测到 ${tool.name}。请先安装：${tool.installHint}`);
  const snapshot = await refreshPublicSource();
  try {
    const skills = snapshotSkills(snapshot);
    const catalog = new Map(skills.map(skill => [skill.id, skill]));
    const ids = request.all ? [...catalog.keys()] : request.names;
    const missing = ids.filter(id => !catalog.has(id));
    if (missing.length) {
      throw new Error(`技能 ${snapshot.tag} 中没有 ${missing.join("、")}。可安装：${[...catalog.keys()].sort().join("、")}`);
    }
    const jobs = ids.map(id => skillJob({ tool, action: "install", id, skill: catalog.get(id), snapshot, available }));
    await runCommandJobs(jobs, request);
  } finally {
    await snapshot.release?.();
  }
}

async function uninstall(tool, request) {
  const { names, all } = request;
  const { pending } = matchUninstall({ kind: "skill", toolId: tool.id, ...request });
  const { items, issues } = scanInstalledSkills([tool]);
  const current = items.map(skill => ({
    id: skill.id.replace(/^(dir|file):/, ""),
    mode: skill.legacyCommand ? "file" : "dir",
  })).filter(target => all || names.includes(target.id));

  // 先收尾原请求，防止全量重发将后来新增的同名文件或其他技能一并卸载。
  if (pending.length) {
    const jobs = pending.map(record => skillJob({
      tool, action: "uninstall", id: record.target.id, mode: record.target.mode, pending: record,
    }));
    const extras = current.filter(({ id, mode }) => !pending.some(r => r.target.id === id &&
      (r.target.mode === mode || r.request?.modes && !r.request.modes.includes(mode))));
    if (extras.length) issues.push(`仍有目标未处理，请另行核验：${extras.map(t => t.mode + ":" + t.id).join("、")}`);
    try {
      await runCommandJobs(jobs, request);
    } catch (error) {
      if (!issues.length) throw error;
      issues.push(error.message);
    }
    if (issues.length) throw new Error(issues.join("\n"));
    return;
  }

  if (issues.length) throw new Error(issues.join("\n"));
  const missing = names.filter(id => !current.some(entry => entry.id === id));
  if (missing.length) throw new Error(`${tool.name} 没有 Helper 安装的技能 ${missing.join("、")}。`);
  if (!current.length) {
    console.log(`  ${tool.name} 没有 Helper 管理的技能。`);
    return;
  }
  const jobs = current.map(target => skillJob({ tool, action: "uninstall", ...target }));
  await runCommandJobs(jobs, request);
}

export async function runSkillCommand(args) {
  const help = ["--help", "-h"];
  if ((args.length === 1 && help.includes(args[0])) ||
    (args.length === 2 && ["install", "uninstall"].includes(args[0]) && help.includes(args[1]))) {
    console.log(`${usage}\n可用工具：${toolIds}\n--all：安装全部技能，或卸载该工具全部受管技能
--confirm-change：仅用于明确指定一个技能 ID，按上次提示的范围执行。卸载及其确认无需联网。`);
    return;
  }
  const { action, tool, ...request } = parse(args);
  return action === "install" ? install(tool, request) : uninstall(tool, request);
}
