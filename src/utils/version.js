import { readFileSync } from "fs";
import { join } from "path";
import chalk from "chalk";
import { remotePublicTag, readCachedSource } from "../lib/public-source.js";

export const TERM_GUTTER = "  ";

/**
 * 读取当前包的 package.json。
 * import.meta.dirname = <package>/src/utils
 * package.json 在 <package>/，需要上跳两级
 */
function readPackageJson() {
  return JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf-8"));
}

/**
 * 获取当前包名。
 */
export function getPackageName() {
  return readPackageJson().name;
}

/**
 * 获取当前版本号。
 */
export function getVersion() {
  return readPackageJson().version;
}

/**
 * 获取当前包的 registry URL。
 * 优先读 publishConfig.registry，否则用 npm 默认 registry。
 */
function getRegistry() {
  const pkg = readPackageJson();
  return pkg.publishConfig?.registry || "https://registry.npmjs.org/";
}

/**
 * 从 registry 查询指定包的最新版本。
 * @param {string} packageName
 * @param {string} registry
 * @returns {Promise<string|null>} 最新版本号，查询失败返回 null
 */
async function fetchLatestVersion(packageName, registry) {
  const url = `${registry}${packageName}`;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;
    const data = await res.json();
    // npmjs 返回 data["dist-tags"].latest，其他 npm registry 格式类似
    return data?.["dist-tags"]?.latest ?? data?.version ?? null;
  } catch {
    return null;
  }
}

/**
 * 比较两个 semver 版本号（简单比较，仅支持 x.y.z 格式）。
 * @returns {number} 正数=a>b, 0=相等, 负数=a<b
 */
export function compareSemver(a, b) {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * 打印当前版本号。
 */
export function printVersion() {
  const pkg = readPackageJson();
  console.log(`${pkg.name}@${pkg.version}`);
}

// 只查版本元数据。菜单所持的安装快照由会话维护，不随检查结果变化。
export async function queryVersions() {
  const { name, version } = readPackageJson();
  const [latest, remote] = await Promise.all([
    fetchLatestVersion(name, getRegistry()),
    Promise.resolve().then(() => remotePublicTag()).then(tag => ({ tag }), error => ({ error: error.message })),
  ]);
  return { name, version, latest, cached: readCachedSource()?.tag, ...remote };
}

export function printVersions({ name, version, latest, cached, tag, error }) {
  const line = text => console.log(TERM_GUTTER + text);
  line(`Luminae Helper · ${name}@${version}`);
  if (typeof latest !== "string" || !/^v?\d+\.\d+\.\d+$/.test(latest)) {
    line(chalk.yellow("无法获取工具最新版本，请检查网络连接"));
  } else if (compareSemver(version, latest) < 0) {
    line(`工具有新版本 ${latest}，可运行 npm install -g ${name}`);
  } else {
    line(`工具无需更新（已发布 ${latest}）`);
  }

  line(`技能与插件来源 · 本地 ${cached || "无已验证快照"}`);
  if (!tag) {
    line(chalk.yellow(`无法检查正式来源：${error || "未找到正式版本"}`));
    return;
  }
  line(`最新来源 ${tag}`);
  if (cached) {
    const order = compareSemver(cached, tag);
    line(order === 0 ? "本地来源快照已是最新" : order < 0 ? "来源有新版本" : "本地来源快照高于远端");
  }
  line("进入「安装 / 更新」可检查具体内容变化。");
}

export async function checkOutdated() {
  printVersions(await queryVersions());
}
