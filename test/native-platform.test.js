import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const windows = process.platform === "win32";
const adapter = pathToFileURL(resolve("src/lib/plugin-native.js")).href;
const cli = resolve("src/cli.js");
let root, home, bin, env;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "helper-native-"));
  home = join(root, "home");
  bin = join(root, "host bin");
  mkdirSync(home);
  mkdirSync(bin);
  // 仅让测试入口和 Windows 的 where.exe 可见，避免意外调用本机宿主。
  env = { HOME: home, USERPROFILE: home, PATH: bin, TEMP: root, TMP: root, TMPDIR: root };
  if (windows) Object.assign(env, {
    APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"),
    SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    PATH: [bin, join(process.env.SystemRoot, "System32")].join(delimiter), PATHEXT: ".EXE;.CMD",
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

function run(args, expected = 0) {
  const result = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 15000 });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(expected);
  return expected ? result.stderr : result.stdout;
}

function probe(expression) {
  const code = `import { native, pluginJson } from "${adapter}"; console.log(JSON.stringify(await ${expression}));`;
  return JSON.parse(run(["--input-type=module", "-e", code]));
}

it("runs an actual host executable from a path containing spaces", () => {
  if (windows) copyFileSync(process.execPath, join(bin, "pi.exe"));
  else symlinkSync(process.execPath, join(bin, "pi"));
  expect(probe('native("pi", ["--version"])').trim()).toBe(process.version);
});

function shim(command) {
  const file = join(bin, command + ".cmd");
  writeFileSync(file, "@echo unexpected > shim-ran\r\n@exit /b 77\r\n");
  const found = spawnSync("where.exe", [command], { cwd: root, env, encoding: "utf8" });
  // Windows 临时目录可能使用 8.3 短名，where.exe 会返回同一文件的长路径。
  expect(found.status, found.stderr).toBe(0);
  expect(realpathSync.native(found.stdout.trim())).toBe(realpathSync.native(file));
}

if (windows) {
  it.each(["global", "local"])("resolves the %s Codex .cmd JS entry without invoking a shell", layout => {
    const modules = layout === "global" ? join(bin, "node_modules") : root;
    const entry = join(modules, "@openai/codex/bin");
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, "codex.js"), "console.log(JSON.stringify(process.argv.slice(2)))");
    shim("codex");
    expect(probe('pluginJson("codex", "marketplace", "list")')).toEqual(["plugin", "marketplace", "list", "--json"]);
    expect(existsSync(join(root, "shim-ran"))).toBe(false);
  });
}

function rejectInstall(host, unsupported = false) {
  const source = join(root, "package");
  mkdirSync(source);
  const manifest = host === "pi" ? "package.json" : "plugin.json";
  writeFileSync(join(source, manifest), JSON.stringify({ name: "demo", version: "1.0.0", pi: {} }));
  const error = run([cli, "plugin", "install", "demo", "--tool", host, "--source", source], 1);
  expect(error).toMatch(unsupported ? /找不到可运行的.*CLI/ : /找不到可运行的.*CLI|插件操作失败/);
  expect(readdirSync(home)).toEqual([]);
  expect(existsSync(join(root, "shim-ran"))).toBe(false);
}

it.each(["pi", "codex"])("rejects missing %s before creating managed directories", host => rejectInstall(host));
if (windows) {
  it.each(["pi", "codex"])("rejects unsupported %s .cmd before creating managed directories", host => {
    shim(host);
    rejectInstall(host, true);
  });
}
