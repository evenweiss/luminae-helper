import { afterEach, vi } from "vitest";
import { confirmation, skillJob } from "../src/lib/operation-plan.js";
import { executeJobs } from "../src/lib/executor.js";

export function isolateHome(root) {
  vi.stubEnv("HOME", root);
  vi.stubEnv("USERPROFILE", root);
}

afterEach(() => vi.unstubAllEnvs());

export async function executeSkill(skill, tool, action = "install", approve = false) {
  const id = skill.id.replace(/^(file|dir):/, "");
  const job = skillJob({ skill, tool, id, action, mode: skill.legacyCommand ? "file" : "dir" });
  const confirm = approve ? confirmation([job.plan]) : undefined;
  const [result] = await executeJobs([job], { confirm, all: false, names: [id] });
  return result;
}
