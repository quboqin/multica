import type { SheetStyle } from "@multica/core/documents/sheet";

export const sheetColumnPixels = (width = 16): number =>
  Math.max(60, width * 7 + 12);
export const sheetRowPoints = (height = 21): number => Math.max(21, height);

export function sheetPrintBands(widths: number[]) {
  if (widths.reduce((sum, width) => sum + width, 0) <= 9000)
    return [{ start: 0, end: widths.length, widths, split: false }];
  const bands: {
    start: number;
    end: number;
    widths: number[];
    split: boolean;
  }[] = [];
  let start = 0,
    current: number[] = [],
    total = 0;
  widths.forEach((original, index) => {
    const width = Math.min(original, 8520);
    if (current.length && total + width > 8520) {
      bands.push({ start, end: index, widths: current, split: true });
      start = index;
      current = [];
      total = 0;
    }
    current.push(width);
    total += width;
  });
  if (current.length)
    bands.push({ start, end: widths.length, widths: current, split: true });
  return bands;
}

// Excelize's border numbers are source values; keep their weight and line pattern
// when projecting the same confirmed sheet into CSS and Office markup.
export function sheetBorder(
  border: NonNullable<SheetStyle["borders"]>[number],
) {
  const patterns = [
    "nil",
    "single",
    "single",
    "dashed",
    "dotted",
    "single",
    "double",
    "single",
    "dashed",
    "dotDash",
    "dotDash",
    "dotDotDash",
    "dotDotDash",
    "dashDotStroked",
  ] as const;
  const style = patterns[border.style] ?? "single";
  const points =
    border.style === 7
      ? 0.25
      : border.style === 5
        ? 2.25
        : [2, 8, 10, 12, 13].includes(border.style)
          ? 1.5
          : 0.75;
  const color = /^[0-9a-f]{6}$/i.test(border.color ?? "")
    ? border.color!
    : "000000";
  const cssStyle =
    style === "nil"
      ? "none"
      : style === "single"
        ? "solid"
        : style === "double"
          ? "double"
          : style === "dotted"
            ? "dotted"
            : "dashed";
  return {
    style,
    size: Math.round(points * 8),
    color,
    css: `${points}pt ${cssStyle} #${color}`,
  };
}
