import { afterEach, beforeEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./fixtures/install-process.js", import.meta.url));
const children = [];
let home, state, source, installed;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "helper-io-"));
  state = join(home, ".local/share/luminae-helper/state");
  source = join(home, "source/SKILL.md");
  installed = join(home, ".codex/skills/demo/SKILL.md");
  mkdirSync(join(home, "source"));
  writeFileSync(source, "---\nname: demo\n---\nfirst version\n");
});

afterEach(async () => {
  for (const { child, closed } of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

function start(command, args, extra = {}) {
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home,
    SystemRoot: process.env.SystemRoot, ...extra,
  };
  const child = spawn(command, args, { cwd: home, env, windowsHide: true, timeout: 20000 });
  const closed = once(child, "close");
  children.push({ child, closed });
  let output = "", error = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { error += chunk; });
  return {
    child, closed,
    async ready() {
      await expect.poll(() => output.trim() || error, { timeout: 10000 }).toBe("ready");
    },
    async result() {
      const [code] = await closed;
      expect(code, error).toBe(0);
      return JSON.parse(output.trim().split("\n").at(-1));
    },
  };
}

const install = (mode = "run") => start(process.execPath, [worker, mode]);
const read = path => readFileSync(path, "utf8");

function recordFile(type) {
  const dir = join(state, type);
  const entries = readdirSync(dir);
  expect(entries).toHaveLength(1);
  return join(dir, entries[0]);
}

function expectClean() {
  for (const dir of ["pending", "work"]) expect(readdirSync(join(state, dir))).toEqual([]);
  const locks = join(state, "locks");
  for (const key of readdirSync(locks)) expect(readdirSync(join(locks, key))).toEqual([]);
}

it("serializes two first installs and rejects the second stale preview", async () => {
  const first = install("locked");
  await first.ready();
  const second = install();
  const locks = join(state, "locks");
  const lock = join(locks, readdirSync(locks)[0]);
  // 第二个进程已对空目录做过预览，且正在等待同一把锁。
  await expect.poll(() => readdirSync(lock).some(name => name.startsWith(`lock-${second.child.pid}-`)),
    { timeout: 10000 }).toBe(true);
  expect(existsSync(installed)).toBe(false);
  first.child.stdin.end("continue\n");
  expect(await first.result()).toMatchObject({ status: "success" });
  expect(await second.result()).toMatchObject({ status: "skipped", message: expect.stringContaining("重新预览") });
  expect(read(installed)).toContain("first version");
  expect(JSON.parse(read(recordFile("baseline"))).target.path).toBe(join(home, ".codex/skills/demo"));
  expectClean();
}, 30000);

async function prepareUpdate() {
  expect(await install().result()).toMatchObject({ status: "success" });
  writeFileSync(source, "---\nname: demo\n---\nsecond version\n");
  return read(recordFile("baseline"));
}

async function recover(original) {
  const record = JSON.parse(read(recordFile("pending")));
  expect(record.completed).toEqual(["files"]);
  expect(read(recordFile("baseline"))).toBe(original);
  expect(read(join(state, "work", record.operation, "backup/SKILL.md"))).toContain("first version");
  expect(read(installed)).toContain("second version");
  const identity = statSync(installed, { bigint: true }).ino;
  expect(await install().result()).toMatchObject({ status: "recovered" });
  expect(statSync(installed, { bigint: true }).ino).toBe(identity);
  expect(JSON.parse(read(recordFile("baseline"))).operation).toBe(record.operation);
  expectClean();
}

it("recovers the published update and dead lock after process termination before commit", async () => {
  const original = await prepareUpdate();
  const writer = install("published");
  await writer.ready();
  expect(writer.child.kill("SIGKILL")).toBe(true);
  await writer.closed;
  await recover(original);
}, 30000);

it.runIf(process.platform === "win32")("preserves the backup while a Windows handle prevents baseline replacement", async () => {
  const original = await prepareUpdate();
  // 允许读取，但不允许替换或删除文件。Node 自身的普通打开方式会共享删除权限。
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$f = [IO.File]::Open($env:BASELINE, "Open", "Read", "Read")',
    'try { [Console]::WriteLine("ready"); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }',
  ].join("\n");
  const holder = start(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], { BASELINE: recordFile("baseline") });
  await holder.ready();
  expect(await install().result()).toMatchObject({ status: "partial", success: false });
  expect(read(recordFile("baseline"))).toBe(original);
  holder.child.stdin.end("release\n");
  expect((await holder.closed)[0]).toBe(0);
  await recover(original);
}, 30000);
