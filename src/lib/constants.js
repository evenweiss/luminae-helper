import { homedir } from "os";
import { join } from "path";
import { readSkillCatalog, readInstalledSkills } from "./skill-catalog.js";
import { commandExists } from "../utils/platform.js";

// ── Tools ──

export const TOOLS = [
  {
    id: "claude-code",
    name: "Claude Code",
    command: "claude",
    commandDir: () => join(homedir(), ".claude", "commands"),
    skillDir: () => join(homedir(), ".claude", "skills"),
    installHint: "npm install -g @anthropic-ai/claude-code",
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex",
    commandDir: null,
    skillDir: () => join(homedir(), ".codex", "skills"),
    installHint: "npm install -g @openai/codex",
  },
  {
    id: "cursor",
    name: "Cursor",
    command: "cursor",
    commandDir: null,
    skillDir: () => join(homedir(), ".cursor", "skills"),
    installHint: "Download from https://cursor.com",
  },
  {
    id: "hermes-agent",
    name: "Hermes Agent",
    command: "hermes",
    commandDir: null,
    skillDir: () => join(homedir(), ".hermes", "skills"),
    installHint: "pip install hermes-ai",
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: "opencode",
    commandDir: null,
    skillDir: () => join(homedir(), ".opencode", "skills"),
    installHint: "npm install -g opencode-ai",
  },
  {
    id: "pi",
    name: "Pi",
    command: "pi",
    commandDir: null,
    skillDir: () => join(homedir(), ".pi", "agent", "skills"),
    installHint: "npm install -g --registry=https://registry.npmjs.org @earendil-works/pi-coding-agent",
  },
];

// ── Skill auto-discovery ──

export function discoverSkills(packageDir) {
  return readSkillCatalog(packageDir, TOOLS);
}

export function snapshotSkills(snapshot) {
  return snapshot.skills ?? discoverSkills(snapshot.root);
}

export function scanInstalledSkills(tools = TOOLS) {
  return readInstalledSkills(tools);
}

export function discoverInstalledSkills(tools = TOOLS) {
  const { items, issues } = scanInstalledSkills(tools);
  if (issues.length) throw new Error(issues.join("\n"));
  return items;
}

export function detectInstalledTools() {
  return TOOLS.map((tool) => ({
    ...tool,
    installed: commandExists(tool.command),
  }));
}
