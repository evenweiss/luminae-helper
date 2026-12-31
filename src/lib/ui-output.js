import chalk from "chalk";
import wcswidth from "wcwidth";

export const TERM_GUTTER = "  ";

function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;]*m/g, "");
}

export function displayWidth(text) {
  const width = wcswidth(stripAnsi(text));
  return width < 0 ? stripAnsi(text).length : width;
}

function padCell(text, width) {
  const value = String(text);
  return value + " ".repeat(Math.max(0, width - displayWidth(value)));
}

export function printTable(title, headers, data) {
  if (data.length === 0) return;

  const widths = headers.map((header, idx) => Math.max(displayWidth(header), ...data.map(row => displayWidth(row[idx]))));
  const gap = "  ";
  const width = widths.reduce((sum, n) => sum + n, TERM_GUTTER.length + gap.length * (widths.length - 1));
  if (process.stdout.isTTY && width > process.stdout.columns) {
    console.log(chalk.cyan.bold(TERM_GUTTER + title));
    for (const row of data) {
      for (const [i, cell] of row.entries()) {
        if (cell) console.log(TERM_GUTTER + chalk.gray(headers[i] + "  ") + cell);
      }
      console.log();
    }
    return;
  }
  const formatRow = (cells) => TERM_GUTTER + cells.map((cell, idx) => padCell(cell, widths[idx])).join(gap);

  console.log(chalk.cyan.bold(TERM_GUTTER + title));
  console.log(formatRow(headers.map(header => chalk.gray(header))));
  console.log(TERM_GUTTER + widths.map(width => chalk.gray("─".repeat(width))).join(gap));
  for (const row of data) {
    console.log(formatRow(row));
  }
  console.log();
}
