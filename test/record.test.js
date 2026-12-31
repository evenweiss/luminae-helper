import { it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { prepareWork, writeRecord, readTargetRecord, ownedWork, dataDir, digest, pendingOperations } from "../src/lib/installation-record.js";
import { discoverInstalledSkills } from "../src/lib/constants.js";

let home, target, record;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "helper-work-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  target = { kind: "skill", toolId: "codex", id: "test", mode: "dir", path: join(home, ".codex/skills/test") };
  record = { target, action: "install", approval: digest(1), batch: randomUUID(), operation: randomUUID(), steps: ["files"] };
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it("keeps nonempty backup trees outside discovery and rejects damaged ownership", () => {
  const root = prepareWork(record);
  expect(ownedWork(record.operation)).toBe(root);
  for (const name of ["backup", "next"]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, "SKILL.md"), "---\nmanaged-by: luminae-helper\n---\n");
  }
  expect(discoverInstalledSkills()).toEqual([]);
  expect(pendingOperations().items).toMatchObject([record]);
  writeFileSync(join(root, "owner"), "unknown");
  expect(() => ownedWork(record.operation)).toThrow(/归属/);
});

it.each(["baseline", "work", "pending"])("stops before mutation when %s storage is unavailable", name => {
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(join(dataDir(), name), "occupied");
  expect(() => prepareWork(record)).toThrow();
  expect(existsSync(target.path)).toBe(false);
  expect(readFileSync(join(dataDir(), name), "utf8")).toBe("occupied");
});

it("does not overwrite foreign pending records or an older verified baseline", () => {
  writeRecord("baseline", { target, operation: randomUUID(), fingerprint: digest(2) });
  prepareWork(record);
  expect(() => prepareWork({ ...record, operation: randomUUID() })).toThrow(/待收尾/);
  expect(readTargetRecord("baseline", target).fingerprint).toBe(digest(2));
  expect(readTargetRecord("pending", target)).toMatchObject(record);
});

it("serializes the same physical target from two processes without serializing unrelated targets", async () => {
  const run = promisify(execFile);
  const module = new URL("../src/lib/target-lock.js", import.meta.url).href;
  const script = [
    'import { withTargetLocks } from "' + module + '"',
    'import { appendFileSync } from "node:fs"',
    'const [path, log, id] = process.argv.slice(1)',
    'await withTargetLocks([{ plan: {target: {path, source: id}} }], async () => {',
    'appendFileSync(log, id); await new Promise(r => setTimeout(r, 100)); appendFileSync(log, id);',
    '})',
  ].join("\n");
  const log = resolve(home, "trace");
  await Promise.all(["a", "b"].map(id => run(process.execPath, ["--input-type=module", "-e", script, target.path, log, id])));
  expect(readFileSync(log, "utf8")).toMatch(/^(aabb|bbaa)$/);
});

it.each([
  ["files", "transient", 3, true], ["files", "persistent", 3, false], ["files", "conflict", 1, false],
  ["register", "timeout", 1, true], ["register", "ambiguous", 1, false],
])("rechecks %s on %s before deciding whether to retry", async (step, fault, count, success) => {
  const { transact } = await import("../src/lib/transaction.js");
  let changed = false;
  const run = vi.fn(() => {
    if (fault === "timeout" || fault === "ambiguous") changed = true;
    if (fault === "transient" && run.mock.calls.length === 3) { changed = true; return; }
    throw Object.assign(new Error(fault), { code: fault === "conflict" ? "EPERM" : "EBUSY" });
  });
  const job = { plan: { target, action: "install", record: true, steps: [step], candidate: { fingerprint: digest(1) } },
    run, check: () => {
      if (changed && fault === "ambiguous") throw Object.assign(new Error("uncertain"), { unknown: true });
      return changed;
    } };
  const res = await transact(job, { batch: record.batch, approval: record.approval, request: { names: ["test"] } });
  expect(res.success).toBe(success);
  expect(run).toHaveBeenCalledTimes(count);
  expect(Boolean(readTargetRecord("baseline", target))).toBe(success);
  expect(Boolean(readTargetRecord("pending", target))).toBe(!success);
  if (fault === "ambiguous") expect(res.status).toBe("unknown");
});

it("fails closed when a parseable record was edited outside the transaction", async () => {
  const { recordPath } = await import("../src/lib/installation-record.js");
  prepareWork(record);
  const path = recordPath("pending", target);
  const value = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...value, action: "uninstall" }));
  expect(pendingOperations().issues).toHaveLength(1);
  expect(() => writeRecord("pending", record)).toThrow(/记录内容已变/);
  expect(JSON.parse(readFileSync(path, "utf8")).action).toBe("uninstall");
});
