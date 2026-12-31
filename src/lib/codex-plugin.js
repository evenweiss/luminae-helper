import { hostConfig, idPart, managedName, PLUGIN_HOSTS } from "./plugin-catalog.js";
import { pluginJob } from "./plugin-job.js";
import { native } from "./plugin-native.js";
import { pluginHostNote } from "./operation-labels.js";
import { runCommandJobs } from "./command-result.js";
import { isDigest } from "./installation-record.js";
import { matchUninstall } from "./recovery.js";
import { refreshPublicSource } from "./public-source.js";

const usage = `用法：luminae-helper plugin install <插件名> [--tool <工具>] [--source <本地包目录>] [--confirm-change <确认摘要>]
      luminae-helper plugin uninstall <插件名> [--tool <工具>] [--confirm-change <确认摘要>]

  可用工具为 ${PLUGIN_HOSTS.join("、")}，默认使用 codex。
  仅在核对单个目标的变更后，按提示原样重试。正式安装不会自动使用旧缓存。`;

function parse(args) {
  const [action, id, ...flags] = args;
  if (!["install", "uninstall"].includes(action) || !id || flags.length % 2) throw new Error(usage);
  if (!idPart.test(id)) throw new Error("请只指定插件名，无需附加来源名。");
  const options = {};
  for (let i = 0; i < flags.length; i += 2) {
    const flag = flags[i], value = flags[i + 1];
    if (!["--tool", "--source", "--confirm-change"].includes(flag) || flag in options || !value || value.startsWith("--")) {
      throw new Error(usage);
    }
    options[flag] = value;
  }
  const toolId = options["--tool"] ?? "codex";
  const confirm = options["--confirm-change"];
  const sourceDir = options["--source"];
  hostConfig(toolId);
  if (confirm && !isDigest(confirm) || action === "uninstall" && sourceDir) throw new Error(usage);
  return { action, id, toolId, sourceDir, confirm };
}

export async function runPluginCommand(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(usage);
    return;
  }
  const input = parse(args);
  const { id, toolId, action, confirm, sourceDir } = input;
  const market = hostConfig(toolId).target ? undefined : managedName;
  const request = { kind: "plugin", toolId, names: [id], all: false, confirm, market };
  const pending = action === "uninstall" ? matchUninstall(request).pending[0] : undefined;
  const official = action === "install" && !sourceDir;
  // Cursor 使用目录协议。其他宿主先确认原生入口可运行，执行时仍按实际动作复核。
  if (official && toolId !== "cursor") await native(toolId, ["--version"]);
  const snapshot = official ? await refreshPublicSource() : undefined;
  try {
    const job = await pluginJob({ ...input, pending, snapshot });
    await runCommandJobs([job], { ...request, sourceDir: sourceDir && job.plan.source?.identity });
    if (action === "install") {
      console.log(pluginHostNote(toolId));
      if (snapshot) console.log(`  插件来源：技能与插件源 ${snapshot.tag}`);
    }
  } finally { await snapshot?.release(); }
}
