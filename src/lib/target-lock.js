import { join } from "node:path";
import { withCacheLock } from "./cache-lifecycle.js";
import { assertParents, dataDir, digest, targetKey } from "./installation-record.js";

// 使用全局一致的顺序，避免迁移和单独卸载在两把锁间互等。
export async function withTargetLocks(jobs, action) {
  const resources = new Set();
  for (const { plan, resources: extra = [] } of jobs) {
    resources.add(targetKey(plan.target));
    if (plan.evidence?.sibling) resources.add(targetKey({ path: plan.evidence.sibling }));
    if (plan.legacy) resources.add(targetKey(plan.legacy.target));
    for (const name of extra) resources.add(digest(["shared", name]));
    if (plan.target.kind === "plugin") resources.add(digest(["host", plan.target.toolId]));
  }
  const locks = [...resources].sort();
  const acquire = index => {
    if (index === locks.length) return action();
    const dir = join(dataDir(), "locks", locks[index]);
    assertParents(join(dir, "operation.lock", "owner"));
    return withCacheLock(dir, () => acquire(index + 1));
  };
  return acquire(0);
}
