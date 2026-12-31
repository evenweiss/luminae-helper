import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve, sep } from "node:path";

// 仓库外运行，consumer 只有从同一 tarball 安装的生产依赖。
const text = file => readFileSync(file, "utf8");
const [pack] = JSON.parse(text("pack.json"));
const digest = createHash("sha512").update(readFileSync(pack.filename)).digest("base64");
assert.equal("sha512-" + digest, pack.integrity);
const consumer = realpathSync("consumer");
const root = realpathSync(join(consumer, "node_modules/luminae-helper"));
const manifest = JSON.parse(text(join(root, "package.json")));
assert.equal(manifest.name, "luminae-helper");
assert.equal(manifest.version, pack.version);
assert.equal(manifest.bin[manifest.name], "src/cli.js");
assert.ok(root.startsWith(consumer + sep));
assert.ok(!existsSync(join(consumer, "node_modules/vitest")));
for (const { path } of pack.files) {
  assert.match(path, /^(src\/.+\.js|package\.json|README\.md|CHANGELOG\.md|LICENSE)$/);
  const file = join(root, path);
  if (!path.endsWith(".js")) continue;
  for (const [, ref] of text(file).matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g)) {
    assert.ok(realpathSync(resolve(dirname(file), ref)).startsWith(root + sep), path + " → " + ref);
  }
}
console.log({ integrity: pack.integrity, root, files: pack.files.map(f => f.path) });

process.chdir(consumer);
const home = mkdtempSync(join(consumer, "home-"));
const windows = process.platform === "win32";
const env = {
  HOME: home, USERPROFILE: home, APPDATA: join(home, "Roaming"), LOCALAPPDATA: join(home, "Local"),
  TMPDIR: home, TMP: home, TEMP: home, NODE_OPTIONS: "--require=../package-source.cjs",
  PATH: [resolve("bin"), dirname(process.execPath), windows ? join(process.env.SystemRoot, "System32") : "/usr/bin:/bin"].join(delimiter),
  NO_COLOR: "1", GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1",
};
if (windows) Object.assign(env, {
  SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
});
mkdirSync("bin");
if (windows) writeFileSync("bin/cursor.cmd", "@exit /b 0\r\n");
else writeFileSync("bin/cursor", "#!/bin/sh\nexit 0\n", { mode: 0o755 });
mkdirSync("fixture/skills/demo", { recursive: true });
writeFileSync("fixture/skills/demo/SKILL.md", "---\nname: demo\n---\nExample\n");
mkdirSync("fixture/plugins/example/.cursor-plugin", { recursive: true });
writeFileSync("fixture/plugins/example/.cursor-plugin/plugin.json", JSON.stringify({ name: "example", version: "1.0.0" }));

function run(args, code = 0, online = false) {
  writeFileSync("requests.log", "");
  // Windows 的 npm shim 必须由 cmd.exe 执行。这里只传固定实参和纯十六进制确认摘要。
  const bin = windows ? env.ComSpec : "./node_modules/.bin/luminae-helper";
  const argv = windows ? ["/d", "/s", "/c", ["node_modules\\.bin\\luminae-helper.cmd", ...args].join(" ")] : args;
  const input = args.length ? "" : "\x1b[B".repeat(3) + "\r";
  const { status, stdout, stderr, error } = spawnSync(bin, argv, { env, input, timeout: 20000, encoding: "utf8" });
  if (error) throw error;
  const requests = text("requests.log");
  console.log({ args, status, stdout, stderr, requests });
  assert.equal(status, code);
  assert.equal(Boolean(requests), online);
  return code ? stderr : stdout;
}

assert.match(run([]), /查看已安装/);
assert.match(run(["--help"]), /luminae-helper/);
assert.ok(run(["--version"]).includes(manifest.version));
for (const command of ["skill", "plugin"]) assert.ok(run([command, "--help"]).includes(command));
run(["list"]);
run(["outdated"], 0, true);
assert.deepEqual(text("requests.log").trim().split("\n").sort(), ["ls-remote", "registry"]);
run(["--unknown"], 1);

const install = ["skill", "install", "demo", "--tool", "cursor"];
const skill = join(home, ".cursor/skills/demo/SKILL.md");
env.FAIL_FIRST_PUBLISH = dirname(skill);
run(install, 0, true);
delete env.FAIL_FIRST_PUBLISH;
assert.equal(text("publish.log"), "busy\nok\n");
const saved = text(skill);
assert.match(saved, /managed-by: luminae-helper/);
writeFileSync(skill, saved + "edited\n");
const refusal = run(install, 1, true);
assert.equal(text(skill), saved + "edited\n");
const token = refusal.match(/--confirm-change ([0-9a-f]{64})/)?.[1];
assert.ok(token, "未提供重试所需的确认摘要");
run([...install, "--confirm-change", token], 0, true);
assert.equal(text(skill), saved);
run(["skill", "uninstall", "demo", "--tool", "cursor"]);
assert.ok(!existsSync(dirname(skill)));

const plugin = join(home, ".cursor/plugins/local/example");
for (const source of [[], ["--source", "fixture/plugins/example"]]) {
  run(["plugin", "install", "example", "--tool", "cursor", ...source], 0, !source.length);
  assert.equal(text(join(plugin, ".luminae-helper-plugin")).trim(), "luminae-helper");
  assert.match(run(["list"]), /example/);
  run(["plugin", "uninstall", "example", "--tool", "cursor"]);
  assert.ok(!existsSync(plugin));
}
