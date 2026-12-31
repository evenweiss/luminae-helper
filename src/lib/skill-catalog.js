import { join } from "path";
import { lstatSync, readdirSync, readFileSync } from "fs";
import { assertParents } from "./installation-record.js";
import { isManagedSkill } from "./managed-by.js";

function parseSkillMeta(skillId, content) {
  let name = null;
  let description = null;

  const fmMatch = content.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const m = line.match(/^(\w+):\s*(.+)/);
      if (m) {
        let value = m[2].trim();
        if (!((value.startsWith('"') && value.endsWith('"')) ||
              (value.startsWith("'") && value.endsWith("'")))) {
          const hashIdx = value.indexOf(" #");
          if (hashIdx !== -1) value = value.slice(0, hashIdx).trim();
        }
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        if (m[1] === "name") name = value;
        if (m[1] === "description") description = value;
      }
    }
  }

  if (!name) {
    name = skillId
      .replace(/(^|-)(\w)/g, (_, p, c) => (p === "-" ? " " : "") + c.toUpperCase());
  }

  if (!description) {
    const bq = content.match(/^>\s*(.+)/m);
    if (bq) description = bq[1].trim();
  }

  return { name, description };
}

function generateInstallTargets(skillId, tools) {
  return tools.filter(tool => tool.skillDir).map(tool => ({
    toolId: tool.id,
    installMode: "dir",
    destPath: () => join(tool.skillDir(), skillId),
  }));
}

export function readSkillCatalog(packageDir, tools) {
  const skills = [];
  const seenIds = new Set();

  for (const dir of ["skills", "commands"]) {
    const typePath = join(packageDir, dir);
    const stat = lstatSync(typePath, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory()) throw new Error(`技能源目录无效：${typePath}`);

    for (const entry of readdirSync(typePath)) {
      const skillPath = join(typePath, entry);
      if (!lstatSync(skillPath).isDirectory()) continue;

      const skillFile = join(skillPath, "SKILL.md");
      if (!lstatSync(skillFile, { throwIfNoEntry: false })?.isFile()) continue;

      const skillId = entry;

      if (seenIds.has(skillId)) {
        console.warn(`[luminae-helper] 警告：skillId "${skillId}" 在 commands/ 和 skills/ 中重复，优先使用 skills/ 下的条目`);
        continue;
      }
      seenIds.add(skillId);

      const content = readFileSync(skillFile, "utf-8");
      const { name, description } = parseSkillMeta(skillId, content);

      skills.push({
        id: skillId,
        name,
        description,
        sourceDir: skillPath,
        installTargets: generateInstallTargets(skillId, tools),
      });
    }
  }

  return skills;
}

function readInstalledRoot(tool, mode, parent) {
  const items = [];
  const issues = [];
  let entries;
  try {
    assertParents(parent);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (!stat) return { items, issues, status: "empty" };
    if (!stat.isDirectory()) throw new Error("需要普通目录");
    entries = readdirSync(parent, { withFileTypes: true });
  } catch (error) {
    return { items, issues: [`${tool.name} 技能目录读取失败：${parent}（${error.code ?? error.message}）`], status: "failed" };
  }

  for (const entry of entries) {
    const legacy = mode === "file";
    if (legacy ? !entry.isFile() || !entry.name.endsWith(".md") : !entry.isDirectory()) continue;
    const dest = join(parent, entry.name);
    const file = legacy ? dest : join(dest, "SKILL.md");
    try {
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const content = readFileSync(file, "utf8");
      if (!isManagedSkill(content)) continue;
      const id = legacy ? entry.name.slice(0, -3) : entry.name;
      items.push({
        id: `${mode}:${id}`, ...parseSkillMeta(id, content), legacyCommand: legacy,
        installTargets: [{ toolId: tool.id, installMode: mode, destPath: () => dest }],
      });
    } catch (error) {
      issues.push(`${tool.name} 技能读取失败：${file}（${error.code ?? error.message}）`);
    }
  }
  return { items, issues, status: issues.length ? "partial" : items.length ? "complete" : "empty" };
}

// 逐个根目录保留可信度，防止一个工具读失败时丢失其他工具的已核实结果。
export function readInstalledSkills(tools) {
  const scans = [];
  const found = new Map();
  for (const tool of tools) {
    for (const mode of ["file", "dir"]) {
      const parent = mode === "file" ? tool.commandDir?.() : tool.skillDir?.();
      if (!parent) continue;
      const result = readInstalledRoot(tool, mode, parent);
      scans.push({ kind: "skill", toolId: tool.id, mode, status: result.status, issues: result.issues });
      for (const skill of result.items) {
        const existing = found.get(skill.id);
        if (existing) existing.installTargets.push(...skill.installTargets);
        else found.set(skill.id, skill);
      }
    }
  }
  const items = [...found.values()];
  const issues = scans.flatMap(scan => scan.issues);
  const status = issues.length ? (scans.every(scan => scan.status === "failed") ? "failed" : "partial")
    : items.length ? "complete" : "empty";
  return { items, issues, scans, status };
}
