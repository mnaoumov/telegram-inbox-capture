/**
 * @file
 *
 * Routes: a message that opens with a route's prefix goes to that route's note, whose path may hold the message date
 * (a daily note), instead of the inbox note.
 *
 * Pure: the note and the template are passed in as text.
 */

import {
  expandDates,
  formatDate
} from './dates.ts';

/**
 * Where a message with one of its prefixes goes. The settings are described in `README.md`.
 */
export interface CaptureRoute {
  /**
   * The date format of a section.
   */
  readonly dateFormat: string;
  /**
   * Whether an image is embedded (`![name](...)`) instead of linked.
   */
  readonly embedImages: boolean;
  /**
   * The files folder, relative to the note's folder, with forward slashes; may hold `{{date:PATTERN}}`.
   */
  readonly filesDirectory: string;
  /**
   * The Markdown heading the sections go under, for example `## Log`, or `null` for none.
   */
  readonly heading: null | string;
  /**
   * The note's absolute path; may hold `{{date:PATTERN}}`.
   */
  readonly note: string;
  /**
   * The absolute path of the template a missing note is made from, or `null` for a plain title.
   */
  readonly noteTemplateFile: null | string;
  readonly prefixes: readonly string[];
  readonly sectionTemplate: string;
  /**
   * How many minutes a prefix sent alone sends voice messages to this route, or `0` for never.
   */
  readonly voiceWindowMinutes: number;
}

const CODE_FENCE = /^ {0,3}(?:`{3}|~{3})/u;
const HEADING = /^(?<marks>#{1,6})\s/u;
const LINE_BREAK = /\r?\n/u;
const TEMPLATER_TAG = /<%(?<kind>[*+]?)[-_]?\s*(?<code>[\s\S]*?)\s*(?<trim>[-_]?)%>(?<lineBreak>\r?\n)?/gu;
const TEMPLATER_CURSOR = /<%[-_]?\s*tp\.file\.cursor\([^)]*\)\s*[-_]?%>/u;
const TEMPLATER_NOW = /^tp\.date\.now\((?:(?<quote>["'])(?<pattern>[^"']*)\k<quote>)?\)$/u;
const TEMPLATER_DEFAULT_DATE = 'YYYY-MM-DD';

/**
 * Builds what to append to a route's note. The route's heading is written unless the note already ends inside it, so
 * the sections stay under it even when something was added below it, and the note is only ever appended to.
 *
 * @param note - The note's current text, or `null` when there is no note.
 * @param header - The text a new note starts with.
 * @param heading - The route's heading, or `null`.
 * @param section - The section.
 * @returns The text to append, in one write.
 */
export function buildRouteAppend(note: null | string, header: string, heading: null | string, section: string): string {
  const isNew = note === null || note.trim() === '';
  const current = isNew ? header : note;
  const headingText = heading === null || isEndingInside(current, heading) ? '' : `${heading}\n\n`;
  return `${isNew ? header : ''}${blankLineAfter(current)}${headingText}${section}`;
}

/**
 * Finds the length of the route prefix a text opens with, the white space after it included. Case is ignored, because
 * a phone capitalizes the first word of a message.
 *
 * @param text - The message text or caption.
 * @param prefixes - The prefixes.
 * @returns The length to strip, or `0` when no prefix matches.
 */
export function matchPrefix(text: string, prefixes: readonly string[]): number {
  const word = /^\S+/u.exec(text)?.[0] ?? '';
  return prefixes.every((prefix) => prefix.toLowerCase() !== word.toLowerCase()) ? 0 : text.length - text.slice(word.length).trimStart().length;
}

/**
 * Turns a note template into the text a new note starts with. `{{title}}` and `{{date:PATTERN}}` are replaced, and so
 * are the Templater tags `tp.file.title` and `tp.date.now("PATTERN")`. The text ends at `tp.file.cursor()`, where the
 * writing starts: prompts below it are for a note begun by hand. A Templater script block is dropped, and any other
 * tag is kept as it is, so it is seen.
 *
 * @param template - The template.
 * @param title - The note's title.
 * @param now - The time the note is made.
 * @returns The text.
 */
export function renderNoteTemplate(template: string, title: string, now: Date): string {
  const cursor = TEMPLATER_CURSOR.exec(template);
  const head = cursor === null ? template : template.slice(0, cursor.index);
  const text = head.replaceAll(TEMPLATER_TAG, (...parts: unknown[]) => {
    const { code = '', kind = '', lineBreak = '', trim = '' } = parts.at(-1) as Partial<Record<string, string>>;
    const rest = trim === '' ? lineBreak : '';
    if (kind === '*') {
      return rest;
    }
    if (code === 'tp.file.title') {
      return `${title}${rest}`;
    }
    const nowTag = TEMPLATER_NOW.exec(code);
    return nowTag === null ? String(parts[0]) : `${formatDate(now, nowTag.groups?.['pattern'] ?? TEMPLATER_DEFAULT_DATE)}${rest}`;
  });
  return `${expandDates(text, now).replaceAll('{{title}}', () => title).trimEnd()}\n`;
}

function blankLineAfter(text: string): string {
  if (text.endsWith('\n\n') || text.endsWith('\n\r\n')) {
    return '';
  }
  return text.endsWith('\n') ? '\n' : '\n\n';
}

/**
 * Whether text appended to the note would belong to the heading: the last heading of its level or a higher one is it.
 *
 * @param note - The note.
 * @param heading - The heading line.
 * @returns Whether the note ends inside the heading's section.
 */
function isEndingInside(note: string, heading: string): boolean {
  const level = HEADING.exec(heading)?.groups?.['marks']?.length ?? 0;
  let last = '';
  let isCode = false;
  for (const line of note.split(LINE_BREAK)) {
    if (CODE_FENCE.test(line)) {
      isCode = !isCode;
    }
    const marks = isCode ? undefined : HEADING.exec(line)?.groups?.['marks'];
    if (marks !== undefined && marks.length <= level) {
      last = line.trimEnd();
    }
  }
  return last === heading;
}
