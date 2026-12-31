import { executeJobs } from "./executor.js";
import { describePlan, targetLabel } from "./operation-labels.js";

function quote(value) {
  if (/^[a-z0-9_./-]+$/i.test(value)) return value;
  return "'" + value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
}

function retry({ target, action }, sourceDir, token) {
  const args = ["luminae-helper", target.kind, action, target.id, "--tool", target.toolId];
  if (sourceDir) args.push("--source", sourceDir);
  return args.concat("--confirm-change", token).map(quote).join(" ");
}

export async function runCommandJobs(jobs, options) {
  const results = await executeJobs(jobs, options);
  const shown = new Set();
  for (const row of results) {
    const { target, success, message, choices } = row;
    const report = success ? console.log : console.error;
    report("  " + target.toolId + " / " + target.id + " / " + targetLabel(target) + " · " + message);
    if (!choices || shown.has(choices)) continue;
    shown.add(choices);
    for (const { selected, token } of choices) {
      for (const plan of selected) report("  " + describePlan(plan));
      report("  " + retry(row, options.sourceDir, token));
    }
  }
  const failures = results.filter(row => !row.success);
  if (failures.length) throw new Error(failures.length + " 项未完成。请核对上方提示后重试。");
  return results;
}
