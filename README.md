# luminae-helper

用一个命令管理 Claude Code、Cursor、Codex、Hermes Agent、OpenCode 和 Pi 的技能。除 OpenCode 外，这些工具也支持通过 Helper 管理插件。

启动和查看已安装内容时只读取本地状态。卸载也不访问技能与插件源仓库。首次进入安装页或从已安装清单更新时，Helper 会同步最新正式 Tag。技能和插件共用这份快照。再次使用前会核验快照，若内容已变，本次操作停止，重新进入安装页可再次获取。

## 前置条件

- Node.js `^20.17.0`、`^22.13.0` 或 `>=23.5.0`。
- 从正式源安装或更新需要 Git 和网络。同步失败时，交互模式可选择已验证的旧缓存。
- 交互模式按终端中可用的命令识别已安装工具。安装技能需能找到对应命令。调用宿主命令安装插件时，Helper 会核验该命令是否可用。

## 安装

```bash
npm install -g luminae-helper
```

安装后全局可用 `luminae-helper` 命令。

## 使用

### 交互操作

运行 `luminae-helper` 进入主菜单。

1. 选「安装 / 更新 → 技能」或「安装 / 更新 → 插件」。内容默认全选，可按空格调整。按回车继续，再选择已安装的目标工具。
2. 在预览中核对每一行的工具、条目、形态和操作。多项时可选「调整操作清单」，按状态筛选或逐项选择。只有当前预览中打勾的目标会执行。无需更新、待核实和不支持的组合不会执行。
3. 受保护的项目默认不勾选。逐项选择「核对风险」，看清影响并确认加入清单后，再确认整体操作。
4. 安装、更新或卸载执行结束后，Helper 会显示各项结果，重新扫描本机清单。无论成功、部分完成还是失败，都按一次回车返回主菜单。

多选页用 ↑↓ 移动，空格勾选，`/` 开始搜索，回车结束搜索，`Esc` 清空搜索词。`a` 全选或取消全选，`i` 反选，都只影响当前筛选结果。搜索隐藏的勾选仍保留并随本页提交，请留意已选数量。用「上一步」可返回修改。

### 技能命令

```bash
luminae-helper skill install git-flow --tool codex
luminae-helper skill install git-flow git-push --tool claude-code
luminae-helper skill install --all --tool codex
luminae-helper skill uninstall git-flow --tool codex
luminae-helper skill uninstall --all --tool codex
luminae-helper skill --help
```

`skill install` 用最新正式 Tag 校验技能 ID。可给多个 ID 或用 `--all` 选择全部技能，必须指定已安装的工具。若某个 ID 不存在，会列出可安装项并停止。命令行无法获取正式源时会报错，可改用交互模式选择已验证的旧缓存。

`skill uninstall` 只处理指定工具上的受管技能和旧命令。可给多个 ID，或用 `--all` 处理该工具的全部受管技能。卸载及其风险确认无需联网，也不要求该工具的命令仍在本机。

### 插件命令

命令行每次操作一个插件和一个工具，省略 `--tool` 时使用 Codex。交互模式支持多选，按本机可用工具汇总各自的插件清单。正式来源中的 `ai-development-workflow` 支持以下五个工具。ai-skills 发布新 Tag 后，下一次启动 Helper 并进入安装页即可获取，无需升级 Helper。

```bash
luminae-helper plugin install ai-development-workflow --tool codex
luminae-helper plugin install ai-development-workflow --tool claude-code
luminae-helper plugin install ai-development-workflow --tool cursor
luminae-helper plugin install ai-development-workflow --tool hermes-agent
luminae-helper plugin install ai-development-workflow --tool pi
luminae-helper plugin install my-plugin --tool claude-code --source "/path/to/local-plugin"
luminae-helper plugin uninstall ai-development-workflow --tool cursor
luminae-helper plugin --help
```

`--source` 仅用于命令行安装本地插件，接受独立插件目录或本地来源目录，不会同步正式源。Codex 和 Claude Code 的本地调试来源与 Helper 的受管市场分开，请用对应工具管理本地来源的插件。请只填插件名，不带 `@来源名`。

| 工具 | 清单 | 安装方式 |
|------|------|----------|
| Codex | `.codex-plugin/plugin.json`，优先读 `.agents/plugins/marketplace.json` | `codex plugin add`（经 marketplace 注册） |
| Claude Code | `.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json` | `claude plugin install`（经 marketplace 注册） |
| Cursor | `.cursor-plugin/plugin.json` | 复制到 `~/.cursor/plugins/local/<名字>/` |
| Hermes Agent | `plugin.yaml` | 复制到 `~/.hermes/plugins/<名字>/` 后 `hermes plugins enable` |
| Pi | `package.json` 的 `pi` 字段 | 复制到 `~/.local/share/luminae-helper/pi-packages/<名字>/` 后 `pi install` |

Codex 用户可在 Settings → Hooks 或 `/hooks` 审阅并信任 Hook。Claude Code 在新会话或 `/reload-plugins` 后加载，可在 `/hooks` 查看。Cursor 需重启或执行 `Developer: Reload Window`，且组织策略要允许本地插件导入。Hermes Agent 安装时启用，Pi 安装时登记到全局设置，两者均在新会话加载。`ai-development-workflow` 的压缩续接依赖 Python 3.9+，各工具分别登记统筹会话。

### 卸载

在主菜单选择「卸载 → 技能」或「卸载 → 插件」，先选工具，再为每个工具单独选择项目。工具和项目默认都不勾选。

- **技能**只处理带有效 `managed-by: luminae-helper` 标识的内容。旧命令文件与同名技能目录会分开列出。按 ID 卸载时若两者均受管，命令会匹配两处。若任一处受保护，先核对仅文件、仅目录或两者的影响，再选择对应的确认命令。
- **插件**按工具核实归属。Codex 和 Claude Code 识别 `@luminae-helper` 的用户级记录。Cursor、Hermes Agent 和 Pi 检查目录里的 `.luminae-helper-plugin` 标记。Cursor 直接移除受管目录。其余工具需要执行原生卸载动作时，须有对应的 `codex`、`claude`、`hermes` 或 `pi` 命令。

### 查看已安装与检查更新

「查看已安装」复用最近一次本机扫描结果。可按名称或 ID 搜索，按工具、类型筛选，或选择「刷新本地清单」。选中一行可查看具体位置、更新或卸载该项。标记为「可能过期」或「待核实」的条目只供查看，请检查提示并刷新。旧命令迁移需从「安装 / 更新」进入，以便同时核对两个位置。

```bash
luminae-helper list
luminae-helper outdated
luminae-helper --version
luminae-helper --help
```

`list` 只读本机清单，待收尾项单独提示。清单完整或为空时返回 0。技能版本显示 `—`，插件只缺可选版本时显示「未知」，均不影响退出码。若部分位置读取失败，仍输出有效行，向标准错误写入诊断并返回 1。

「主动检查更新」和 `outdated` 查询 npm 上的 Helper 版本与技能、插件源的正式 Tag，不下载内容，也不替换本次交互已选快照。来源版本只反映可用快照，实际安装内容是否有变化请看安装预览。若本次已选快照较旧，重启 Helper 后再进入安装页即可获取新 Tag。`outdated` 查询失败时会提示具体项目，仍返回 0。

### 受保护的操作

受管内容有本地改动，或历史安装缺少可信记录时，替换或删除前需确认。来源变更、可能降级和迁移旧命令也会提示。请核对将被覆盖或删除的文件，先备份要保留的内容。归属不明、目标冲突或关键状态无法核实的项目会停止，不能通过确认绕过。

命令行遇到受保护项目会列出影响和带 `--confirm-change` 的完整命令。确认后仅重发与所需范围对应的那一条。摘要只适用于一个工具和一个明确 ID，不能与多个 ID 或 `--all` 同用。原命令中其他独立项目可能已完成。若摘要失效，请先核对当前目标和来源，再按新提示操作。命令行安装或卸载成功、无需操作时返回 0，有未完成项目时返回 1。

### 退出与中断恢复

选择时按 `Ctrl+C` 或使用「退出」结束交互。交互执行期间按 `Ctrl+C` 后，尚未启动的项目会取消，已完成的更改保留。重启后先运行 `luminae-helper list` 核对结果，若有「待收尾」提示，请保留恢复记录和备份。

- **卸载中断**时，先选「卸载」和对应类型，再选待收尾项，即使安装清单已空也可核验。也可不带上次的确认摘要重发原卸载命令。Helper 优先核验原操作，后来新增的目标要另行处理。
- **安装中断**时，从「安装 / 更新」选择原项目和工具，或用原来源和目标重新执行安装命令，不带原确认摘要。若原来源、候选内容或目标状态无法核实，请保留现场，按提示排查后重试。

## 技能

| 技能 ID | 用途 |
|---------|------|
| `generate-refactor-docs` | 生成页面、接口和后端链路的重构文档 |
| `git-flow` | 管理 Git Flow feature、release 和 hotfix 分支 |
| `git-push` | 按用户授权执行提交前检查、提交和推送 |
| `identity` | 检测项目类型并设定 Agent 身份 |

实际可安装列表由正式 Tag 决定。`skills/` 优先，旧版本的 `commands/<id>/SKILL.md` 仍可读取和安装为技能。旧受管命令在卸载菜单中标为「旧命令文件」。

## 支持的工具

| 工具 | `--tool` | 技能安装目录 |
|------|----------|----------------|
| Claude Code | `claude-code` | `~/.claude/skills/*/` |
| Codex | `codex` | `~/.codex/skills/*/` |
| Cursor | `cursor` | `~/.cursor/skills/*/` |
| Hermes Agent | `hermes-agent` | `~/.hermes/skills/*/` |
| OpenCode | `opencode` | `~/.opencode/skills/*/` |
| Pi | `pi` | `~/.pi/agent/skills/*/` |

插件操作按默认用户目录核实目标。若 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`HERMES_HOME` 或 `PI_CODING_AGENT_DIR` 指向其他位置，对应插件操作会停止。在 Windows 上，需要调用宿主命令的插件操作支持可运行的 `.exe`，以及能定位到 `@openai/codex/bin/codex.js` 的 Codex `.cmd`。其他 `.cmd` 入口不支持。

## 工作原理

### managed-by 标识

复制安装或更新技能时，Helper 在目标文件的 YAML frontmatter 中写入 `metadata.managed-by`，源文件保持不变。

```yaml
---
name: git-push
description: ...
metadata:
  managed-by: luminae-helper
---
```

读取兼容顶层旧字段和 `metadata` 新字段。正文示例、其他管理者、重复键、冲突或损坏内容不会被认领。安装不会接管非受管的同名内容、软链目录或链接形式的 `SKILL.md`。已确认迁移的旧命令仅在新技能核验成功后移除。查看和卸载不会触发迁移。

### 写入与恢复记录

Helper 在 `~/.local/share/luminae-helper/state/` 保存安装记录、未完成步骤和恢复材料。执行前会重新核对目标、来源和操作范围。内容与必要登记均满足要求时，无需重复安装。替换前会准备新内容并保留必要的备份。若中途中断，请先按上面的恢复流程核验，避免手动移走或删除相关文件。

## 卸载 luminae-helper

```bash
npm uninstall -g luminae-helper
```

卸载 CLI 不会清除已安装的技能、旧命令或插件。若需移除这些内容，请先用 Helper 核验未完成操作，再移除所选项目，最后卸载 CLI。

## 开发

### 技能来源与缓存

源仓库为 `https://github.com/evenweiss/ai-skills.git`。从正式源安装技能和插件时，Helper 会选择版本号最高的正式 Tag（`X.Y.Z` 或 `vX.Y.Z`，不含预发布版本），不跟随未发布的 main。界面显示的正式版本号不带 `v`，内部用提交 SHA 校验快照。

缓存位于 `~/.cache/luminae-helper/public-skills/`。首次 clone，后续 fetch。只长期保留最近一次成功获取的正式版本，临时目录和无人使用的历史快照会自动清理。并发安装登记独立占用，旧快照在最后一个使用者退出后才回收，下载与清理不会中断其他安装。交互模式在退出时释放所持快照，拒绝旧缓存时当场释放。异常退出的遗留占用与临时数据在下次缓存操作时回收。

不要编辑缓存。若快照的工作树或 HEAD 被修改，Helper 会提示并保留现场。请先备份改动，再按提示处理。

交互安装遇到更新失败时，会显示有效旧缓存的 Tag，默认返回。只有明确选择才使用旧缓存安装，且提示未确认是最新版本。没有有效缓存时停止本次安装。删除缓存后，下次安装会重新下载。已安装的受管内容仍可离线卸载，包括新版本中已移除的条目。

更新缓存不会自动修改已安装内容，需要再次选择「安装 / 更新」。

### 测试与发布

```bash
npm test
npm pack
```

技能测试使用临时源码、Git 仓库和目标目录。插件测试使用内置 fixture 快照目录。受管插件源码位于 ai-skills 仓库的 `plugins/` 目录（[ai-skills 仓库](https://github.com/evenweiss/ai-skills)），安装时从最新正式 Tag 的快照读取，不再随包分发，也不需要预生成。

在 Codex 和 Claude Code 中，`ai-development-workflow` 的受管插件标识仍为 `ai-development-workflow@luminae-helper`。测试、打包和通过 npm 安装 Helper 时均无需下载技能。`commands/` 和 `skills/` 的旧生成目录不进入 npm 包。

需要正式发布 CLI 时再执行 `npm publish`，技能的新 Tag 不要求 CLI 同步发版。
