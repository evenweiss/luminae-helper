import { createHash } from "node:crypto";
import { readFileSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { digest } from "./installation-record.js";
import { isManagedSkill, withManagedBy } from "./managed-by.js";

const ignored = new Set(["node_modules", ".git", ".DS_Store", "Thumbs.db", "README.md"]);
export const pluginMarker = ".luminae-helper-plugin";
const managed = "luminae-helper";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

export function hasPluginMarker(directory) {
  const marker = join(directory, pluginMarker);
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > managed.length + 1) return false;
  const value = readFileSync(marker, "utf8");
  return value === managed || value === managed + "\n";
}

// 预览和实际暂存共用同一个遍历器。目标树绝不按来源的排除规则过滤。
export function inspectTree(root, { kind, candidate = false, emit } = {}) {
  const files = [];
  function visit(relative, info) {
    const path = join(root, relative);
    if (info.isSymbolicLink() && candidate) return;
    if (info.isDirectory()) {
      if (relative) {
        files.push([relative, "dir"]);
        emit?.(relative);
      }
      for (const name of readdirSync(path).sort()) {
        if (candidate && kind === "skill" && ignored.has(name)) continue;
        if (kind === "plugin" && !relative && name === pluginMarker) continue;
        visit(relative ? relative + "/" + name : name, lstatSync(join(path, name)));
      }
      return;
    }
    if (!info.isFile()) throw new Error("内容中含链接或特殊文件，已停止：" + path);
    let bytes = readFileSync(path);
    if (kind === "skill" && relative === "SKILL.md") {
      const text = bytes.toString("utf8");
      if (!candidate && !isManagedSkill(text)) throw new Error("技能归属冲突：" + path);
      if (candidate) bytes = Buffer.from(withManagedBy(text));
    }
    files.push([relative, "file", info.mode & 0o111, sha(bytes)]);
    emit?.(relative, bytes, info.mode & 0o777);
  }
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory()) throw new Error("不是普通目录：" + root);
  visit("", rootInfo);
  if (kind === "skill" && !files.some(([name, type]) => name === "SKILL.md" && type === "file")) {
    throw new Error("SKILL.md 不是普通文件：" + root);
  }
  if (kind === "plugin") {
    const marker = join(root, pluginMarker);
    if (!candidate && !hasPluginMarker(root)) throw new Error("插件归属冲突：" + marker);
    emit?.(pluginMarker, Buffer.from(managed + "\n"), 0o644);
  }
  return { fingerprint: digest(files), files: files.map(([name]) => name) };
}

export function inspectLocal(target) {
  const info = lstatSync(target.path, { throwIfNoEntry: false });
  if (!info) return null;
  const stamp = [info.dev, info.ino, info.birthtimeMs];
  if (target.mode === "file") {
    if (!info.isFile()) throw new Error("旧命令不是普通文件：" + target.path);
    const bytes = readFileSync(target.path);
    if (!isManagedSkill(bytes.toString("utf8"))) throw new Error("旧命令归属冲突：" + target.path);
    return { stamp, fingerprint: sha(bytes) };
  }
  return { stamp, ...inspectTree(target.path, { kind: target.kind }) };
}
