import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { TOOLS } from "../src/lib/constants.js";
import { confirmation, skillJob } from "../src/lib/operation-plan.js";
import { prepareWork, pendingOperations } from "../src/lib/installation-record.js";
import { result } from "../src/lib/transaction.js";
import { executeSelection, selectRecovery } from "../src/lib/ui-execution.js";

let home, tool;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "helper-execution-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  tool = TOOLS.find(t => t.id === "codex");
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function remove(id) {
  const path = join(tool.skillDir(), id);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), "---\nmanaged-by: luminae-helper\n---\nlocal\n");
  return skillJob({ tool, action: "uninstall", id });
}

it("allows a verified cleanup even without an installed row and does not repeat the original deletion", async () => {
  const job = remove("demo");
  const operation = randomUUID();
  prepareWork({ ...job.plan, operation, batch: randomUUID(), request: { names: ["demo"] },
    completed: [], started: "remove", approval: confirmation([job.plan]) });
  rmSync(job.plan.target.path, { recursive: true });
  const inventory = { rows: [], pending: pendingOperations().items };
  const session = { inventory };
  const select = pick => selectRecovery({ kind: "skill", session, pick });
  expect(await select(async () => "back")).toBe("back");
  expect(await select(async () => "normal")).toBe(null);
  const jobs = await select(async () => operation);
  expect(await executeSelection(jobs)).toBe("done");
  expect(pendingOperations().items).toEqual([]);
  expect(console.log.mock.calls.flat().join("\n")).toContain("已收尾 1 项");
  expect(await select(async () => operation)).toBe("back");
  expect(session.notice).toMatch(/原操作已变化.*刷新/);
});

it("limits each approval to its group and reports skipped targets separately", async () => {
  const a = remove("one"), b = remove("two");
  const confirm = new Map([[a, confirmation([a.plan])]]);
  expect(await executeSelection([a, b], { confirm })).toBe("done");
  expect(existsSync(a.plan.target.path)).toBe(false);
  expect(existsSync(b.plan.target.path)).toBe(true);
  expect(console.log.mock.calls.flat().join("\n")).toContain("已卸载 1 项，已跳过 1 项");
});

it("keeps the first completed result when interrupted and removes the signal handler", async () => {
  const a = remove("first"), b = remove("second");
  const refresh = a.refresh;
  const count = process.listenerCount("SIGINT");
  a.refresh = () => {
    const interrupt = process.listeners("SIGINT").at(-1);
    setImmediate(interrupt);
    return refresh();
  };
  const confirm = new Map([a, b].map(job => [job, confirmation([job.plan])]));
  expect(await executeSelection([a, b], { confirm })).toBe("exit");
  expect(existsSync(a.plan.target.path)).toBe(false);
  expect(existsSync(b.plan.target.path)).toBe(true);
  expect(console.log.mock.calls.flat().join("\n")).toContain("已卸载 1 项，已取消 1 项");
  expect(process.listenerCount("SIGINT")).toBe(count);
});

it("reports what was completed instead of calling every change a fresh install", () => {
  const plan = { ...remove("managed").plan, action: "install", decision: "A2" };
  expect(result(plan, "success").message).toBe("已更新");
  expect(result({ ...plan, legacy: {} }, "success").message).toBe("已迁移");
  expect(result({ ...plan, decision: "A1" }, "success").message).toBe("已修复登记");
});
