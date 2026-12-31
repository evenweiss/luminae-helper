// 仅在独立 bin 子进程中替代 Git 和 registry。实际模块加载、目录发布和操作记录不打桩。
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { promisify } = require("node:util");

assert.equal(fs.realpathSync(process.argv[1]), fs.realpathSync("node_modules/luminae-helper/src/cli.js"));
const commit = "a".repeat(40);
const repo = "https://github.com/evenweiss/ai-skills.git";
function git([command, ...args]) {
  if (["ls-remote", "clone", "fetch"].includes(command)) {
    fs.appendFileSync("requests.log", command + "\n");
  }
  switch (command) {
    case "ls-remote": return commit + "\trefs/tags/1.0.0";
    case "clone":
      if (!args.includes("--bare")) fs.cpSync("fixture", args.at(-1), { recursive: true });
      return "";
    case "remote": return repo;
    case "tag": return "1.0.0";
    case "rev-parse": return commit;
    case "status": case "checkout": case "fetch": return "";
    default: throw new Error("未预期的 Git 命令：" + command);
  }
}

cp.execFileSync = (bin, args) => {
  assert.equal(bin, "git", "不允许调用真实宿主");
  return git(args);
};
cp.execFile = () => { throw new Error("未预期的宿主调用"); };
cp.execFile[promisify.custom] = async (bin, args) => ({ stdout: cp.execFileSync(bin, args) });
// 首次发布制造一次临时占用，后续仍需在真实文件系统上完成替换。
if (process.env.FAIL_FIRST_PUBLISH) {
  const rename = fs.renameSync;
  let busy = true;
  fs.renameSync = (from, to) => {
    if (to === process.env.FAIL_FIRST_PUBLISH) {
      if (busy) {
        busy = false;
        fs.appendFileSync("publish.log", "busy\n");
        throw Object.assign(new Error("test: temporary file lock"), { code: "EBUSY" });
      }
      fs.appendFileSync("publish.log", "ok\n");
    }
    return rename(from, to);
  };
}
syncBuiltinESMExports();
global.fetch = async () => {
  fs.appendFileSync("requests.log", "registry\n");
  return { ok: true, json: async () => ({ version: "1.0.0" }) };
};
