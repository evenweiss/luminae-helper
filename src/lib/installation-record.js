import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, statSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const dataDir = () => join(homedir(), ".local", "share", "luminae-helper", "state");
export const stat = path => lstatSync(path, { throwIfNoEntry: false });

export function assertParents(path, root = homedir()) {
  const parts = relative(root, path).split(sep);
  if (isAbsolute(relative(root, path)) || parts[0] === ".." || resolve(root, ...parts) !== resolve(path)) throw new Error("目标超出用户目录");
  // Windows 上从普通文件继续查找子路径也可能得到 ENOENT。用户目录本身允许指向有效目录的链接。
  const home = statSync(root, { throwIfNoEntry: false });
  if (home && !home.isDirectory()) throw new Error("用户目录不是目录：" + root);
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    const info = stat(dir);
    if (!info) break;
    if (!info.isDirectory()) throw new Error("路径含链接或非目录：" + dir);
  }
}

// 同一物理位置不能因来源更换而得到另一个基线或锁。
export function targetKey(target) {
  const { toolId, kind, id, mode, path, market, scope } = target;
  if (mode === "market" || !path) return digest([toolId, kind, scope, market, id]);
  const full = resolve(path).normalize("NFC");
  return digest(["path", ["win32", "darwin"].includes(process.platform) ? full.toLowerCase() : full]);
}

export const recordPath = (type, target) => join(dataDir(), type, targetKey(target) + ".json");
export const isDigest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function readRecord(type, path) {
  assertParents(path);
  const info = stat(path);
  if (!info) return null;
  if (!info.isFile()) throw new Error("记录不是普通文件：" + path);
  let record;
  try { record = JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("无法读取记录，已保留：" + path); }
  const t = record?.target;
  if (record?.format !== 1 || !t || !t.toolId || !t.id || !["skill", "plugin"].includes(t.kind)
    || !["dir", "file", "market"].includes(t.mode) || path !== recordPath(type, t)) {
    throw new Error("无法识别安装记录，已保留：" + path);
  }
  const { checksum, ...payload } = record;
  if (digest(payload) !== checksum || !/^[0-9a-f-]{36}$/.test(record.operation)) {
    throw new Error("记录内容已变，未授予写入权限：" + path);
  }
  if (type === "baseline" && !isDigest(record.fingerprint)) throw new Error("基线内容无效：" + path);
  if (type === "pending" && (!isDigest(record.approval) || !record.batch || !record.operation
    || !["install", "uninstall"].includes(record.action) || !Array.isArray(record.steps))) {
    throw new Error("未完成操作记录无效：" + path);
  }
  return payload;
}

export function readTargetRecord(type, target) {
  const record = readRecord(type, recordPath(type, target));
  if (record && ["id", "toolId", "mode", "kind", "path", "market", "scope"]
    .some(k => record.target[k] !== target[k])) throw new Error("目标身份与记录不符，请核对安装位置");
  return record;
}

export function pendingOperations() {
  const root = join(dataDir(), "pending");
  const items = [], issues = [];
  try {
    assertParents(join(root, "entry"));
    if (stat(root)) {
      for (const name of readdirSync(root)) {
        if (!name.endsWith(".json")) continue;
        try {
          const record = readRecord("pending", join(root, name));
          if (record) items.push(record);
        } catch (error) { issues.push(name + "：" + error.message); }
      }
    }
  } catch (error) { issues.push(error.message); }
  return { items, issues };
}

function prepareDirectory(directory) {
  assertParents(join(directory, "entry"));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}

export function writeRecord(type, record) {
  const path = recordPath(type, record.target);
  const previous = readTargetRecord(type, record.target);
  if (type === "pending" && previous && previous.operation !== record.operation) {
    throw new Error("目标还有待收尾操作：" + previous.operation);
  }
  prepareDirectory(dirname(path));
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    const payload = { ...record, format: 1 };
    writeFileSync(temp, JSON.stringify({ ...payload, checksum: digest(payload) }), { mode: 0o600, flag: "wx", flush: true });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function eraseRecord(type, target, expected) {
  const before = readTargetRecord(type, target);
  if (!before) return;
  if (expected !== before.operation) throw new Error("记录已发生变化，停止清理");
  rmSync(recordPath(type, target));
}

export function workPath(operation) {
  if (!/^[a-f0-9-]{36}$/.test(operation)) throw new Error("无效操作标识");
  return join(dataDir(), "work", operation);
}

export function prepareWork(record) {
  const work = workPath(record.operation);
  const baseline = dirname(recordPath("baseline", record.target));
  prepareDirectory(baseline);
  const probe = join(baseline, record.operation + ".probe");
  writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
  rmSync(probe);
  prepareDirectory(dirname(work));
  mkdirSync(work, { mode: 0o700 });
  try {
    for (const target of [record.target, record.legacy?.target]) {
      if (!target?.path) continue;
      assertParents(target.path);
      let ancestor = target.path;
      while (!stat(ancestor)) ancestor = dirname(ancestor);
      if (stat(ancestor).dev !== stat(work).dev) throw new Error("备份与目标不在同一文件系统：" + target.path);
    }
    writeFileSync(join(work, "owner"), record.operation, { mode: 0o600, flag: "wx", flush: true });
    writeRecord("pending", record);
  } catch (error) {
    rmSync(work, { force: true, recursive: true });
    throw error;
  }
  return work;
}

export function ownedWork(operation) {
  const work = workPath(operation);
  assertParents(join(work, "owner"));
  if (!stat(work)) return null;
  const owner = join(work, "owner");
  if (!stat(owner)?.isFile() || readFileSync(owner, "utf8") !== operation) {
    throw new Error("无法确认恢复材料归属：" + work);
  }
  return work;
}
