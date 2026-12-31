import { once } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { TOOLS } from "../../src/lib/constants.js";
import { executeJobs } from "../../src/lib/executor.js";
import { skillJob } from "../../src/lib/operation-plan.js";

const mode = process.argv[2];
const tool = TOOLS.find(t => t.id === "codex");
if (homedir() !== process.env.HOME) throw new Error("Unexpected test home");
const job = skillJob({ tool, action: "install", id: "demo", skill: { sourceDir: join(homedir(), "source") } });

async function pause() {
  console.log("ready");
  await once(process.stdin, "data");
  process.stdin.pause();
}

// 通过执行器的两个回调精确暂停，不替换文件系统或锁实现。
if (mode === "locked") {
  const refresh = job.refresh;
  job.refresh = async () => { await pause(); return refresh(); };
}
if (mode === "published") job.verify = pause;

const [result] = await executeJobs([job]);
console.log(JSON.stringify(result));
