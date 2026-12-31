import { expect, it } from "vitest";
import { Separator } from "@inquirer/core";
import { filterChoices, toggleVisible, NAV_NEXT, NAV_EXIT } from "../src/lib/checkbox-with-action-rows.js";

const choices = [
  { value: "demo", name: "Alpha", description: "中文匹配", checked: false },
  { value: "other", name: "Beta", checked: true },
  { value: "disabled", name: "Alpha", disabled: true, checked: false },
  new Separator(), { value: NAV_NEXT }, { value: NAV_EXIT },
];

it.each(["中文", "DEMO", "alpha"])("matches %s and preserves navigation", text => {
  const visible = filterChoices(choices, text);
  expect(visible).toContain(choices[0]);
  expect(visible).not.toContain(choices[1]);
  expect(visible.slice(-2)).toEqual(choices.slice(-2));
});

it.each([false, true])("retains hidden selections and disabled rows during visible toggle (%s)", invert => {
  const result = toggleVisible(choices, filterChoices(choices, "alpha"), invert);
  expect(result[0].checked).toBe(true);
  expect(result.slice(1)).toEqual(choices.slice(1));
  expect(toggleVisible(result, filterChoices(result, "alpha"), invert)).toEqual(choices);
  expect(toggleVisible(result, filterChoices(result, "zz"), invert)).toEqual(result);
});
