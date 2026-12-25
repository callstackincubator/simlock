// why: config validation (`UPDATE_WINDOW_PATTERN`, src/core/config) holds the grammar `HH:MM-HH:MM`, so a value that gets here is read by position; one that is not that shape leaves the window open. A start after the end crosses midnight; the window is open from its start minute up to, not including, its end minute.
export function inWindow(window: string | undefined, localMinute: number): boolean {
  if (window === undefined || window.length !== 11) return true;
  const minuteOf = (text: string): number =>
    Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));
  const start = minuteOf(window.slice(0, 5));
  const end = minuteOf(window.slice(6));
  if (Number.isNaN(start) || Number.isNaN(end)) return true;
  return start < end
    ? localMinute >= start && localMinute < end
    : localMinute >= start || localMinute < end;
}
