import chalk from "chalk";
import gradientString from "gradient-string";
import { select as Select, input, Separator } from "@inquirer/prompts";
import checkboxWithActionRows from "./checkbox-with-action-rows.js";
import { TERM_GUTTER, displayWidth } from "./ui-output.js";

const PROMPT_PREFIX = chalk.cyan.bold(" ▌");
const PROMPT_THEME = { prefix: PROMPT_PREFIX, style: { highlight: (t) => chalk.cyan(t) } };
const SELECT_THEME = { prefix: chalk.cyan.bold("▌"), style: { highlight: (t) => chalk.cyan(t) } };

const context = { clearPromptOnDone: true };

// 前一个 prompt 结束后，先让 readline 与输出缓冲区完成收尾再绘制下一屏。
export async function screen(label = "") {
  await new Promise(resolve => setImmediate(resolve));
  console.clear();
  const banner = gradientString(["#4facfe", "#a855f7", "#f472b6"])("LUMINAE HELPER");
  console.log("\n" + TERM_GUTTER + banner);
  console.log(chalk.gray(TERM_GUTTER + "AI coding tools' skills manager\n"));
  if (label) console.log(TERM_GUTTER + label + "\n");
}

export function padChoice(text, targetWidth = 20) {
  return text + " ".repeat(Math.max(0, targetWidth - displayWidth(text)));
}

export function pick(config) {
  return Select({ loop: false, theme: SELECT_THEME, ...config }, context);
}

export function ask(message, value) {
  return input({ message, default: value }, context);
}

export function withNavChoices(items, backLabel, action) {
  return [
    ...items, new Separator(),
    ...(action ? [{ name: chalk.green("✓ " + action), value: "__next__" }] : []),
    { name: backLabel, value: "__back__" },
    { name: "✕ 退出", value: "__exit__" },
  ];
}

export function parseCheckboxResult(ans) {
  if (ans === "exit" || ans === "__exit__") return "exit";
  if (ans === "back" || ans === "__back__") return "back";
  if (ans === "esc_timeout") return "back";
  if (Array.isArray(ans)) {
    if (ans.includes("__exit__")) return "exit";
    if (ans.includes("__back__")) return "back";
    return ans.filter((x) => x !== "__back__" && x !== "__exit__");
  }
  return "back";
}

// 每一页保留自己的未提交选择，空数组表示用户主动清空。
export async function chooseMany(message, options, state, { all = false, first = false } = {}) {
  const choices = options.map(option => ({
    ...option, checked: !option.disabled && (state.selected?.includes(option.value) ?? all),
  }));
  const answer = await checkboxWithActionRows({
    theme: PROMPT_THEME, message, required: true, loop: false,
    choices: withNavChoices(choices, first ? "↩ 返回主菜单" : "↩ 上一步", "下一步"),
    initialActive: state.active, initialQuery: state.query,
    onChange: next => Object.assign(state, next),
  }, context);
  const result = parseCheckboxResult(answer);
  if (!Array.isArray(result)) return result;
  const valid = new Set(options.filter(option => !option.disabled).map(option => option.value));
  state.selected = result.filter(id => valid.has(id));
  return state.selected.length ? state.selected : "back";
}
