export const UPDATE_WINDOW_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

// why: a start after the end crosses midnight; the window is open from its start minute up to, not including, its end minute.
export function inWindow(window: string | undefined, localMinute: number): boolean {
  if (window === undefined) return true;
  const match = UPDATE_WINDOW_PATTERN.exec(window);
  if (match === null) return true;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  return start < end
    ? localMinute >= start && localMinute < end
    : localMinute >= start || localMinute < end;
}
