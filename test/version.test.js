import { it, vi, expect, afterEach } from "vitest";
import { checkOutdated } from "../src/utils/version.js";
import { readCachedSource, remotePublicTag } from "../src/lib/public-source.js";

vi.mock("../src/lib/public-source.js", () => ({ readCachedSource: vi.fn(), remotePublicTag: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["1.0.0", "1.0.0", "本地来源快照已是最新"],
  ["1.0.0", "1.1.0", "来源有新版本"],
  ["1.1.0", "1.0.0", "快照高于远端"],
  [null, "1.1.0", "无已验证快照"],
  ["1.0.0", null, "无法检查正式来源"],
])("compares only local snapshot %s with remote tag %s", async (tag, latest, expected) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  readCachedSource.mockReturnValue(tag && { tag });
  if (latest) remotePublicTag.mockResolvedValue(latest);
  else remotePublicTag.mockRejectedValue(new Error("offline"));
  await checkOutdated();
  const output = log.mock.calls.flat().join("\n");
  expect(output).toContain(expected);
  expect(output).not.toMatch(/技能与插件已是最新|技能与插件有更新/);
  expect(output).toContain("Helper");
  expect(remotePublicTag).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
});
