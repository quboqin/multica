import type { SheetStyle } from "@multica/core/documents/sheet";

export const sheetColumnPixels = (width = 16): number =>
  Math.max(60, width * 7 + 12);
export const sheetRowPoints = (height = 21): number => Math.max(21, height);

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
