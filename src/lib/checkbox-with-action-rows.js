/**
 * 带「功能行」的多选 Checkbox：与 @inquirer/checkbox 行为一致，
 * 但列表末尾的 `__back__` / `__exit__` 为功能项——仅支持方向键聚焦 + 回车触发，
 * 不参与空格勾选；普通选项仍用空格多选、回车提交。
 *
 * 用于避免 stock Checkbox 把返回/退出做成 disabled（回车报错）或可勾选（与产品预期不符），
 * 同时避免自管 stdin raw 与 @inquirer 竞态。
 */
import { cursorHide } from "@inquirer/ansi";
import {
  Separator,
  ValidationError,
  createPrompt,
  isDownKey,
  isEnterKey,
  isNumberKey,
  isSpaceKey,
  isUpKey,
  makeTheme,
  useKeypress,
  useEffect,
  useRef,
  usePagination,
  usePrefix,
  useState,
} from "@inquirer/core";
import figures from "@inquirer/figures";
import { styleText } from "node:util";

/** 与 ui.js 中 parseCheckboxResult 约定的导航返回值 */
export const NAV_BACK = "__back__";
export const NAV_EXIT = "__exit__";
export const NAV_NEXT = "__next__";

const checkboxTheme = {
  icon: {
    checked: styleText("green", figures.circleFilled),
    unchecked: figures.circle,
    cursor: figures.pointer,
    disabledChecked: styleText("green", figures.circleDouble),
    disabledUnchecked: "-",
  },
  style: {
    disabled: (text) => styleText("dim", text),
    renderSelectedChoices: (selectedChoices) => selectedChoices.map((choice) => choice.short).join(", "),
    description: (text) => styleText("cyan", text),
    keysHelpTip: (keys) =>
      keys.map(([key, action]) => `${styleText("bold", key)} ${styleText("dim", action)}`).join(styleText("dim", " • ")),
  },
  i18n: {
    disabledError: "该项不可选择",
    /** 焦点在功能行时用户按了空格：提示改用回车 */
    actionRowUseEnter: "此项为功能操作，请按回车确认",
    actionRowEmpty: "请至少选择一项",
  },
  keybindings: [],
};

/**
 * @param {unknown} item
 * @returns {boolean}
 */
function isActionRow(item) {
  if (Separator.isSeparator(item) || item == null || typeof item !== "object") return false;
  const v = /** @type {{ value?: unknown }} */ (item).value;
  return v === NAV_BACK || v === NAV_EXIT || v === NAV_NEXT;
}

function isSelectable(item) {
  return !Separator.isSeparator(item) && !item.disabled && !isActionRow(item);
}

function isNavigable(item) {
  return !Separator.isSeparator(item);
}

function normalizeChoices(choices) {
  return choices.map((choice) => {
    if (Separator.isSeparator(choice)) return choice;
    if (typeof choice !== "object" || choice === null || !("value" in choice)) {
      const name = String(choice);
      return {
        value: choice,
        name,
        short: name,
        checkedName: name,
        disabled: false,
        checked: false,
      };
    }
    const name = choice.name ?? String(choice.value);
    const normalizedChoice = {
      value: choice.value,
      name,
      search: choice.search ?? choice.item?.description,
      short: choice.short ?? name,
      checkedName: choice.checkedName ?? name,
      disabled: choice.disabled ?? false,
      checked: choice.checked ?? false,
    };
    if (choice.description) {
      normalizedChoice.description = choice.description;
    }
    return normalizedChoice;
  });
}

export function filterChoices(choices, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return choices;
  return choices.filter(item => isActionRow(item) || (isNavigable(item) &&
    [item.name, item.value, item.description, item.search].some(text => String(text ?? "").toLowerCase().includes(needle))));
}

export function toggleVisible(items, visible, invert) {
  const all = visible.some(item => isSelectable(item) && !item.checked);
  const scope = new Set(visible);
  return items.map(item => scope.has(item) && isSelectable(item)
    ? { ...item, checked: invert ? !item.checked : all } : item);
}

export default createPrompt((config, done) => {
  const { loop = true, required, validate = () => true } = config;
  const shortcuts = { all: "a", invert: "i", ...config.shortcuts };
  const theme = makeTheme(checkboxTheme, config.theme);
  const [status, setStatus] = useState("idle");
  const prefix = usePrefix({ status, theme });
  const [items, setItems] = useState(() => normalizeChoices(config.choices));
  const [cursor, setCursor] = useState(config.initialActive);
  const [query, setQuery] = useState(config.initialQuery ?? "");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState();
  const [height, setHeight] = useState(process.stdout.rows || 24);
  const submitting = useRef(false);
  useEffect(() => {
    const resize = () => setHeight(process.stdout.rows || 24);
    process.stdout.on("resize", resize);
    return () => process.stdout.off("resize", resize);
  }, []);

  // 过滤只改变当前视图。选择始终以完整集合中的稳定值为准。
  const visible = filterChoices(items, query);
  const options = visible.filter(isSelectable);
  const navigable = visible.filter(isNavigable);
  const current = navigable.find(item => item.value === cursor) ?? navigable[0];
  if (!current) throw new ValidationError("没有可用选项或导航项");
  const selection = items.filter(item => isSelectable(item) && item.checked);
  const hidden = selection.length - options.filter(item => item.checked).length;
  const remember = (next = items, active = current.value, text = query) => config.onChange?.({
    selected: next.filter(item => isSelectable(item) && item.checked).map(item => item.value),
    active, query: text,
  });

  function search(text) {
    const matches = filterChoices(items, text);
    const active = matches.includes(current) && !isActionRow(current) ? current : matches.find(isNavigable);
    setQuery(text);
    setCursor(active?.value);
    remember(items, active?.value, text);
  }

  function change(next, item = current) {
    setItems(next);
    setCursor(item.value);
    remember(next, item.value);
  }

  useKeypress(async key => {
    if (submitting.current) return;
    setError(undefined);
    if (editing) {
      if (isEnterKey(key)) setEditing(false);
      else if (key.name === "escape") { search(""); setEditing(false); }
      else if (key.name === "backspace") search([...query].slice(0, -1).join(""));
      else if (!key.ctrl && !key.meta && key.sequence && !/[\x00-\x1f\x7f]/.test(key.sequence)) {
        search(query + key.sequence);
      }
      return;
    }
    if (key.sequence === "/") { setEditing(true); return; }
    if (key.name === "escape") { search(""); return; }
    if (isEnterKey(key)) {
      remember();
      if ([NAV_BACK, NAV_EXIT].includes(current.value)) {
        setStatus("done");
        done([current.value]);
        return;
      }
      // 普通行和「下一步」只走这一处校验，避免空选从功能行绕过。
      if (required && !selection.length) { setError(theme.i18n.actionRowEmpty); return; }
      submitting.current = true;
      try {
        const valid = await validate(selection);
        if (valid !== true) { setError(valid || "请选择有效项目"); return; }
        setStatus("done");
        done(selection.map(item => item.value));
      } catch (e) { setError(e.message || "无法验证选择"); }
      finally { submitting.current = false; }
      return;
    }
    const up = isUpKey(key, theme.keybindings);
    if (up || isDownKey(key, theme.keybindings)) {
      const next = navigable.indexOf(current) + (up ? -1 : 1);
      if (loop || navigable[next]) change(items, navigable[(next + navigable.length) % navigable.length]);
      return;
    }
    if (key.name === shortcuts.all || key.name === shortcuts.invert) {
      change(toggleVisible(items, visible, key.name === shortcuts.invert));
      return;
    }
    if (isSpaceKey(key) || isNumberKey(key)) {
      const item = isSpaceKey(key) ? current : navigable[Number(key.name) - 1];
      if (!item) return;
      if (isActionRow(item)) {
        change(items, item);
        if (isSpaceKey(key)) setError(theme.i18n.actionRowUseEnter);
      } else if (item.disabled) setError(theme.i18n.disabledError);
      else change(items.map(row => row === item ? { ...row, checked: !row.checked } : row), item);
    }
  });

  const page = usePagination({
    items: visible,
    active: visible.indexOf(current),
    pageSize: Math.max(2, Math.min(config.pageSize ?? 16, height - 9)),
    loop,
    renderItem({ item, isActive }) {
      if (Separator.isSeparator(item)) return " " + item.separator;
      const cursor = isActive ? theme.icon.cursor : " ";
      const paint = isActive ? theme.style.highlight : value => value;
      if (isActionRow(item)) return paint(cursor + item.name);
      if (item.disabled) {
        const note = typeof item.disabled === "string" ? item.disabled : "不可选";
        return theme.style.disabled(cursor + " - " + item.name + " " + note);
      }
      const icon = item.checked ? theme.icon.checked : theme.icon.unchecked;
      return paint(cursor + " " + icon + " " + (item.checked ? item.checkedName : item.name));
    },
  });
  const message = theme.style.message(config.message, status);
  if (status === "done") return prefix + " " + message;
  const keys = editing ? [["回车", "结束搜索"], ["Esc", "清空"]]
    : [["↑↓", "移动"], ["空格", "勾选"], [shortcuts.all, "全选"], [shortcuts.invert, "反选"],
      ["/", "搜索"], ...(query ? [["Esc", "清空"]] : []), ["回车", "确认"]];
  const count = "已选 " + selection.length + " / " + items.filter(isSelectable).length;
  return [
    prefix + " " + message + "  " + count + (hidden ? "（隐藏 " + hidden + " 项）" : ""),
    (query || editing) && "  搜索 " + query + (editing ? "▏" : ""),
    query && !visible.some(row => isNavigable(row) && !isActionRow(row)) && "  当前无匹配，已有选择仍保留",
    page.split("\n").map(line => " " + line).join("\n"),
    current.description && theme.style.description(current.description),
    error && theme.style.error(error),
    "  " + theme.style.keysHelpTip(keys.filter(([key]) => key)),
  ].filter(Boolean).join("\n") + cursorHide;
});
