import {
  describe,
  expect,
  it
} from 'vitest';

import {
  expandDates,
  formatDate,
  formatOffset
} from './dates.ts';

const DATE = new Date(2026, 10, 2, 14, 56, 20);

describe('formatDate', () => {
  it('replaces the tokens and keeps other text', () => {
    expect(formatDate(DATE, 'YYYY-MM-DD HH-mm-ss')).toBe('2026-11-02 14-56-20');
    expect(formatDate(DATE, 'DD.MM.YYYY at HH:mm')).toBe('02.11.2026 at 14:56');
    expect(formatDate(DATE, 'YYYY-MM-DDTHH:mm:ssZ')).toMatch(/^2026-11-02T14:56:20[+-]\d\d:\d\d$/u);
  });

  it('formats an offset on either side of UTC', () => {
    expect(formatOffset(0)).toBe('+00:00');
    expect(formatOffset(330)).toBe('+05:30');
    expect(formatOffset(-210)).toBe('-03:30');
  });
});

describe('expandDates', () => {
  it('replaces date placeholders only', () => {
    expect(expandDates('comments/{{date:YYYY}}/{{date:YYYY-MM-DD}} {{title}}.md', DATE)).toBe('comments/2026/2026-11-02 {{title}}.md');
  });
});
