import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { hostConfig } from "./plugin-catalog.js";

const exec = promisify(execFile);
const overrides = {
  codex: ["CODEX_HOME", ".codex"],
  "claude-code": ["CLAUDE_CONFIG_DIR", ".claude"],
  "hermes-agent": ["HERMES_HOME", ".hermes"],
  pi: ["PI_CODING_AGENT_DIR", ".pi/agent"],
};

export function checkHostRoot(host) {
  if (!overrides[host]) return;
  const [key, relative] = overrides[host];
  if (process.env[key] && resolve(process.env[key]) !== resolve(homedir(), relative)) {
    throw new Error(`${key} 与受管用户目录不一致，已停止操作`);
  }
}

async function executable({ command, label }) {
  if (process.platform !== "win32") return [command];
  const { stdout } = await exec("where.exe", [command], { windowsHide: true, timeout: 5000 });
  for (const file of stdout.split(/\r?\n/).filter(Boolean)) {
    const type = extname(file).toLowerCase();
    if (type === ".exe") return [file];
    if (command === "codex" && type === ".cmd") {
      const dir = dirname(file);
      const entry = [join(dir, "node_modules"), dirname(dir)]
        .map(path => join(path, "@openai/codex/bin/codex.js"))
        .find(path => lstatSync(path, { throwIfNoEntry: false })?.isFile());
      if (entry) return [process.execPath, entry];
    }
  }
  throw new Error(`找不到可运行的 ${label} CLI。`);
}

export async function native(host, args) {
  const config = hostConfig(host);
  checkHostRoot(host);
  try {
    const [bin, ...prefix] = await executable(config);
    const { stdout } = await exec(bin, [...prefix, ...args], {
      encoding: "utf8", windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`找不到可运行的 ${config.label} CLI。请先安装。`);
    throw new Error(`${config.label} 插件操作失败：${error.stderr?.trim() || error.stdout?.trim() || error.message}`);
  }
}

export async function pluginJson(host, ...args) {
  const output = await native(host, ["plugin", ...args, "--json"]);
  try { return JSON.parse(output); }
  catch {
    if (host === "claude-code") {
      try { return JSON.parse(output.trim().split(/\r?\n/).at(-1)); }
      catch { /* CLI 未返回机器可读结果。 */ }
    }
    throw new Error(`${hostConfig(host).label} 未返回有效的插件结果。请核对 CLI 版本和插件状态。`);
  }
}

export const uncertain = message => Object.assign(new Error(message), { unknown: true });
