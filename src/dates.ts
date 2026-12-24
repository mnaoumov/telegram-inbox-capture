/**
 * @file
 *
 * Formats a date in local time with a small token set, for section headings, note paths and note templates.
 */

const PART_WIDTH = 2;
const MINUTES_PER_HOUR = 60;
const TOKENS = /YYYY|MM|DD|HH|mm|ss|Z/gu;
const DATE_PLACEHOLDERS = /\{\{date:(?<pattern>[^{}]+)\}\}/gu;

/**
 * Replaces every `{{date:PATTERN}}` placeholder with the date in that pattern.
 *
 * @param text - The text, for example `Diary/{{date:YYYY}}/{{date:YYYY-MM-DD}}.md`.
 * @param date - The date.
 * @returns The text with the placeholders replaced.
 */
export function expandDates(text: string, date: Date): string {
  return text.replaceAll(DATE_PLACEHOLDERS, (_placeholder, pattern) => formatDate(date, String(pattern)));
}

/**
 * Formats a date in local time with the tokens `YYYY`, `MM`, `DD`, `HH`, `mm`, `ss` and `Z` (the offset from UTC, for
 * example `-06:00`); any other text is kept.
 *
 * @param date - The date.
 * @param pattern - The pattern.
 * @returns The formatted date.
 */
export function formatDate(date: Date, pattern: string): string {
  return pattern.replaceAll(TOKENS, (token) => {
    switch (token) {
      case 'DD': {
        return pad(date.getDate());
      }
      case 'HH': {
        return pad(date.getHours());
      }
      case 'mm': {
        return pad(date.getMinutes());
      }
      case 'MM': {
        return pad(date.getMonth() + 1);
      }
      case 'ss': {
        return pad(date.getSeconds());
      }
      case 'Z': {
        return formatOffset(-date.getTimezoneOffset());
      }
      default: {
        return String(date.getFullYear());
      }
    }
  });
}

/**
 * Formats an offset from UTC.
 *
 * @param minutes - The minutes ahead of UTC, negative when behind.
 * @returns The offset, for example `+05:30`.
 */
export function formatOffset(minutes: number): string {
  const size = Math.abs(minutes);
  return `${minutes < 0 ? '-' : '+'}${pad(Math.floor(size / MINUTES_PER_HOUR))}:${pad(size % MINUTES_PER_HOUR)}`;
}

function pad(value: number): string {
  return String(value).padStart(PART_WIDTH, '0');
}
