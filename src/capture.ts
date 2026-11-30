/**
 * @file
 *
 * The capture itself: turns one Telegram update into a section of the inbox note, saves the files it carries, and says
 * whether the message may be deleted from the chat.
 *
 * Everything here is pure or takes its API, file system and clock as parameters, so the unit tests touch nothing real.
 * The long-poll loop is `src/cli.ts`.
 */

const BYTES_PER_MEGABYTE = 1_048_576;
const MAX_DOWNLOAD_MEGABYTES = 20;
const MILLISECONDS_PER_HOUR = 3_600_000;
const DELETE_WINDOW_HOURS = 48;

/**
 * The Bot API's limit on a file `getFile` can download.
 */
export const MAX_DOWNLOAD_BYTES = MAX_DOWNLOAD_MEGABYTES * BYTES_PER_MEGABYTE;

/**
 * How long after it was sent a bot may delete an incoming private-chat message.
 */
export const DELETE_WINDOW_MILLISECONDS = DELETE_WINDOW_HOURS * MILLISECONDS_PER_HOUR;

const RANDOM_ID_LENGTH = 12;
const RANDOM_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const DATE_PART_WIDTH = 2;
const MILLISECONDS_PER_SECOND = 1000;
const LINK_TEXT_SPECIAL = /[\\[\]_*`]/gu;
const WHITESPACE = /\s/u;
const DATE_TOKENS = /YYYY|MM|DD|HH|mm|ss/gu;
const SECTION_PLACEHOLDERS = /\{\{(?:date|files|text)\}\}/gu;
const PLACEHOLDER_BRACES = '{{'.length;

/**
 * A Bot API call as far as the capture uses it.
 */
export interface CaptureApi {
  readonly deleteMessage: (chatId: number, messageId: number) => Promise<void>;
  readonly downloadFile: (filePath: string) => Promise<Uint8Array>;
  readonly getFile: (fileId: string) => Promise<RemoteFile>;
}

/**
 * What {@link processUpdate} needs.
 */
export interface CaptureContext {
  readonly allowedUserIds: ReadonlySet<number>;
  readonly api: CaptureApi;
  readonly fileSystem: CaptureFileSystem;
  readonly format: NoteFormat;
  readonly now: () => Date;
  readonly randomId: () => string;
}

/**
 * The file system as far as the capture uses it.
 */
export interface CaptureFileSystem {
  readonly appendNote: (text: string) => void;
  readonly fileExists: (name: string) => boolean;
  readonly readNote: () => null | string;
  readonly removeFile: (name: string) => void;
  readonly writeFile: (name: string, bytes: Uint8Array) => void;
}

/**
 * What {@link processUpdate} did with one update.
 */
export interface CaptureOutcome {
  /**
   * The message to delete once the offset past it is saved, or `null` to keep it in the chat.
   */
  readonly deleteTarget: DeleteTarget | null;
  /**
   * One line for the log.
   */
  readonly summary: string;
  /**
   * Whether a section was appended to the note.
   */
  readonly written: boolean;
}

/**
 * A message to delete.
 */
export interface DeleteTarget {
  readonly chatId: number;
  readonly messageId: number;
}

/**
 * A file a message carries.
 */
export interface FilePick {
  readonly fileId: string;
  /**
   * The message field it came from: `photo`, `document`, `video` and so on.
   */
  readonly kind: string;
  /**
   * The name shown as the link text: the sender's file name, or a name made from the kind.
   */
  readonly originalName: string;
  /**
   * The size Telegram reported, or `null` when it reported none.
   */
  readonly size: null | number;
}

/**
 * A formatting entity of a message text.
 */
export interface MessageEntity {
  readonly language?: string;
  readonly length: number;
  readonly offset: number;
  readonly type: string;
  readonly url?: string;
}

/**
 * How the inbox note is written.
 */
export interface NoteFormat {
  /**
   * The heading date, with the tokens `YYYY`, `MM`, `DD`, `HH`, `mm` and `ss`, in local time.
   */
  readonly dateFormat: string;
  /**
   * The link to a saved file is this prefix plus the saved name, for example `./telegram-files/`.
   */
  readonly filesLinkPrefix: string;
  /**
   * The text a new note starts with.
   */
  readonly noteHeader: string;
  /**
   * What goes between two sections.
   */
  readonly sectionDelimiter: string;
  /**
   * One section, with the placeholders `{{date}}`, `{{text}}` and `{{files}}`.
   */
  readonly sectionTemplate: string;
}

/**
 * What `getFile` answers.
 */
export interface RemoteFile {
  readonly filePath: null | string;
  readonly fileSize: null | number;
}

/**
 * The parts of a Telegram message the capture reads. Every field is checked by {@link parseUpdates}.
 */
export interface TelegramMessage {
  readonly caption: null | string;
  readonly captionEntities: readonly MessageEntity[];
  readonly chatId: number;
  readonly chatType: string;
  /**
   * The message date, in seconds since the epoch.
   */
  readonly date: number;
  readonly entities: readonly MessageEntity[];
  readonly files: readonly FilePick[];
  readonly fromId: null | number;
  readonly fromIsBot: boolean;
  readonly messageId: number;
  readonly text: null | string;
  /**
   * The first field naming a kind of content the capture does not save (`sticker`, `location`, ...), or `null`.
   */
  readonly unsupportedKind: null | string;
}

/**
 * One update, with its message when it carries one.
 */
export interface TelegramUpdate {
  readonly message: null | TelegramMessage;
  readonly updateId: number;
}

interface MarkerSpec {
  readonly close: string;
  readonly open: string;
}

interface NormalizedEntity {
  readonly end: number;
  readonly index: number;
  readonly language: string;
  readonly start: number;
  readonly type: string;
  readonly url: string;
}

/**
 * The format used when the configuration sets none.
 */
export const DEFAULT_NOTE_FORMAT: NoteFormat = {
  dateFormat: 'YYYY-MM-DD HH-mm-ss',
  filesLinkPrefix: './telegram-files/',
  noteHeader: '# Telegram\n\n\n',
  sectionDelimiter: '\n\n***\n\n',
  sectionTemplate: '## {{date}}\n\n{{text}}\n\n{{files}}\n'
};

const UNSUPPORTED_KINDS = ['sticker', 'location', 'venue', 'contact', 'poll', 'dice', 'game', 'story', 'invoice'] as const;

/**
 * Builds what to append to the note so the section joins it: a new note gets its header first, a note that holds
 * nothing but its header gets a line break, and any other note gets the section delimiter.
 *
 * @param note - The note's current text, or `null` when there is no note.
 * @param section - The section.
 * @param format - The note format.
 * @returns The text to append, in one write.
 */
export function buildAppend(note: null | string, section: string, format: NoteFormat): string {
  if (note === null || note === '') {
    return `${format.noteHeader}${section}`;
  }
  const lineEnd = note.endsWith('\n') ? '' : '\n';
  const hasContent = note.trimEnd() !== format.noteHeader.trimEnd();
  return `${lineEnd}${hasContent ? format.sectionDelimiter : '\n'}${section}`;
}

/**
 * The extension to save a file under: the original name's, else the one of Telegram's own file path, else none.
 *
 * @param originalName - The original name.
 * @param remotePath - Telegram's file path, or `null`.
 * @returns The extension with its dot, or `''`.
 */
export function chooseExtension(originalName: string, remotePath: null | string): string {
  for (const candidate of [originalName, remotePath ?? '']) {
    const base = candidate.slice(candidate.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    if (dot > 0 && dot < base.length - 1) {
      return base.slice(dot).toLowerCase();
    }
  }
  return '';
}

/**
 * Says whether updates were lost between the offset last confirmed and the first update now delivered. Telegram keeps
 * an undelivered update for 24 hours only, so a machine off for longer loses what was sent meanwhile.
 *
 * @param storedOffset - The offset last saved, or `null` on the first run.
 * @param firstUpdateId - The first update id delivered.
 * @returns A log line, or `null` when nothing is missing.
 */
export function describeGap(storedOffset: null | number, firstUpdateId: number): null | string {
  return storedOffset === null || firstUpdateId <= storedOffset
    ? null
    : `gap: updates ${String(storedOffset)} to ${String(firstUpdateId - 1)} were never delivered (Telegram drops an update after 24 h, and after a week without updates the next id is random)`;
}

/**
 * Converts a message text and its entities to Markdown: bold, italic, strikethrough, underline, inline code, code
 * blocks, named links and quotes. Other entities (plain URLs, mentions, hashtags) are already text. The text itself is
 * not escaped, so a link or a `#tag` reads as it was typed.
 *
 * @param text - The text.
 * @param entities - Its entities, with UTF-16 offsets as Telegram sends them.
 * @returns The Markdown.
 */
export function entitiesToMarkdown(text: string, entities: readonly MessageEntity[]): string {
  const normalized = normalizeEntities(text, entities);
  if (normalized.length === 0) {
    return text;
  }
  let output = '';
  let quoteDepth = 0;
  for (let position = 0; position <= text.length; position++) {
    const closing = normalized.filter((entity) => entity.end === position).toSorted((left, right) => right.index - left.index);
    for (const entity of closing) {
      if (isQuote(entity)) {
        quoteDepth--;
        continue;
      }
      output += markers(entity).close;
    }
    if (position === text.length) {
      break;
    }
    const opening = normalized.filter((entity) => entity.start === position).toSorted((left, right) => left.index - right.index);
    for (const entity of opening) {
      if (isQuote(entity)) {
        quoteDepth++;
        output += '> ';
        continue;
      }
      const open = markers(entity).open;
      output += output !== '' && entity.type === 'pre' && !output.endsWith('\n') ? `\n${open}` : open;
    }
    const character = text.charAt(position);
    output += character === '\n' && quoteDepth > 0 ? `\n${'> '.repeat(quoteDepth)}` : character;
  }
  return output;
}

/**
 * The link to a saved file: relative, in angle brackets, the link text the original name.
 *
 * @param originalName - The name shown.
 * @param savedName - The name on disk.
 * @param filesLinkPrefix - The link prefix of the files folder.
 * @returns The link.
 */
export function fileLink(originalName: string, savedName: string, filesLinkPrefix: string): string {
  return `[${originalName.replaceAll(LINK_TEXT_SPECIAL, (character) => `\\${character}`)}](<${filesLinkPrefix}${savedName}>)`;
}

/**
 * Formats a date in local time with the tokens `YYYY`, `MM`, `DD`, `HH`, `mm` and `ss`; any other text is kept.
 *
 * @param date - The date.
 * @param pattern - The pattern.
 * @returns The formatted date.
 */
export function formatDate(date: Date, pattern: string): string {
  return pattern.replaceAll(DATE_TOKENS, (token) => {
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
      default: {
        return String(date.getFullYear());
      }
    }
  });
}

/**
 * Decides whether a sender may write to the inbox: a real user on the allow-list, in a private chat with the bot.
 *
 * @param message - The message.
 * @param allowedUserIds - The allowed user ids.
 * @returns Whether to capture it.
 */
export function isAllowedSender(message: TelegramMessage, allowedUserIds: ReadonlySet<number>): boolean {
  return message.chatType === 'private' && !message.fromIsBot && message.fromId !== null && allowedUserIds.has(message.fromId);
}

/**
 * Makes a random 12-character lowercase id to save a file under, so a name never collides and never leaks the
 * sender's file name into the file system.
 *
 * @param randomBytes - Gives that many random bytes.
 * @returns The id.
 */
export function makeRandomId(randomBytes: (count: number) => Uint8Array): string {
  const bytes = randomBytes(RANDOM_ID_LENGTH);
  let id = '';
  for (const byte of bytes) {
    id += RANDOM_ID_ALPHABET.charAt(byte % RANDOM_ID_ALPHABET.length);
  }
  return id;
}

/**
 * Reads a Telegram message object.
 *
 * @param value - The `message` field of an update.
 * @returns The message, or `null` when it is not one.
 */
export function parseMessage(value: unknown): null | TelegramMessage {
  if (!isRecord(value) || typeof value['message_id'] !== 'number' || typeof value['date'] !== 'number' || !isRecord(value['chat'])) {
    return null;
  }
  const chat = value['chat'];
  if (typeof chat['id'] !== 'number') {
    return null;
  }
  const from = isRecord(value['from']) ? value['from'] : null;
  const files = pickFiles(value);
  const text = typeof value['text'] === 'string' ? value['text'] : null;
  const caption = typeof value['caption'] === 'string' ? value['caption'] : null;
  const unsupportedKind = text === null && files.length === 0
    ? UNSUPPORTED_KINDS.find((kind) => Object.hasOwn(value, kind)) ?? (caption === null ? 'unknown' : null)
    : null;
  return {
    caption,
    captionEntities: parseEntities(value['caption_entities']),
    chatId: chat['id'],
    chatType: typeof chat['type'] === 'string' ? chat['type'] : 'unknown',
    date: value['date'],
    entities: parseEntities(value['entities']),
    files,
    fromId: from !== null && typeof from['id'] === 'number' ? from['id'] : null,
    fromIsBot: from?.['is_bot'] === true,
    messageId: value['message_id'],
    text,
    unsupportedKind
  };
}

/**
 * Reads a `getUpdates` result. An update or message missing a field the capture relies on keeps its id, so the
 * offset still moves past it, with its message read as `null`.
 *
 * @param value - The `result` of the call.
 * @returns The updates.
 */
export function parseUpdates(value: unknown): TelegramUpdate[] {
  if (!Array.isArray(value)) {
    throw new TypeError('getUpdates returned no update list');
  }
  const updates: TelegramUpdate[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry['update_id'] !== 'number') {
      continue;
    }
    updates.push({ message: parseMessage(entry['message']), updateId: entry['update_id'] });
  }
  return updates;
}

/**
 * The files a message carries, largest photo size only. An animation is also sent as a `document`, so that copy is
 * skipped.
 *
 * @param message - The raw message.
 * @returns The files.
 */
export function pickFiles(message: Readonly<Record<string, unknown>>): FilePick[] {
  const picks: FilePick[] = [];
  const photo = message['photo'];
  if (Array.isArray(photo) && photo.length > 0) {
    const largest: unknown = photo.at(-1);
    if (isRecord(largest) && typeof largest['file_id'] === 'string') {
      picks.push({ fileId: largest['file_id'], kind: 'photo', originalName: 'photo.jpg', size: numberOrNull(largest['file_size']) });
    }
  }
  const named: readonly (readonly [string, string])[] = [
    ['animation', 'animation.mp4'],
    ['document', 'document'],
    ['video', 'video.mp4'],
    ['audio', 'audio'],
    ['voice', 'voice.ogg'],
    ['video_note', 'video_note.mp4']
  ];
  for (const [kind, fallbackName] of named) {
    const file = message[kind];
    if (kind === 'document' && isRecord(message['animation'])) {
      continue;
    }
    if (!isRecord(file) || typeof file['file_id'] !== 'string') {
      continue;
    }
    const fileName = typeof file['file_name'] === 'string' && file['file_name'] !== '' ? file['file_name'] : fallbackName;
    picks.push({ fileId: file['file_id'], kind, originalName: fileName, size: numberOrNull(file['file_size']) });
  }
  return picks;
}

/**
 * Captures one update: saves its files, appends its section in one write, and says whether to delete it.
 *
 * Nothing is appended unless every file that can be downloaded was saved; on a failure the files already saved for
 * this update are removed and the error is thrown, so the caller retries the update and leaves no orphan behind.
 *
 * @param update - The update.
 * @param context - The API, file system, clock, note format and allow-list.
 * @returns What was done.
 */
export async function processUpdate(update: TelegramUpdate, context: CaptureContext): Promise<CaptureOutcome> {
  const message = update.message;
  if (message === null) {
    return { deleteTarget: null, summary: `update ${String(update.updateId)}: no message, skipped`, written: false };
  }
  if (!isAllowedSender(message, context.allowedUserIds)) {
    const from = message.fromId === null ? 'unknown sender' : `user ${String(message.fromId)}`;
    return { deleteTarget: null, summary: `update ${String(update.updateId)}: ignored, ${from} in a ${message.chatType} chat is not allowed`, written: false };
  }
  const body = message.text === null ? entitiesToMarkdown(message.caption ?? '', message.captionEntities) : entitiesToMarkdown(message.text, message.entities);
  const fileLines: string[] = [];
  const saved: string[] = [];
  let isComplete = message.unsupportedKind === null;
  try {
    for (const file of message.files) {
      if (file.size !== null && file.size > MAX_DOWNLOAD_BYTES) {
        fileLines.push(overLimitLine(file.originalName, file.size));
        isComplete = false;
        continue;
      }
      const remote = await context.api.getFile(file.fileId);
      if (remote.filePath === null) {
        fileLines.push(overLimitLine(file.originalName, remote.fileSize ?? file.size));
        isComplete = false;
        continue;
      }
      const savedName = uniqueName(context, chooseExtension(file.originalName, remote.filePath));
      context.fileSystem.writeFile(savedName, await context.api.downloadFile(remote.filePath));
      saved.push(savedName);
      fileLines.push(fileLink(file.originalName, savedName, context.format.filesLinkPrefix));
    }
  } catch (error) {
    for (const name of saved) {
      context.fileSystem.removeFile(name);
    }
    throw error;
  }
  const text = message.unsupportedKind === null
    ? body
    : [body, `(A Telegram ${message.unsupportedKind} message, which this service does not save; it stays in the chat.)`].filter((part) => part !== '').join('\n\n');
  const date = new Date(message.date * MILLISECONDS_PER_SECOND);
  const section = renderSection(date, text, fileLines, context.format);
  context.fileSystem.appendNote(buildAppend(context.fileSystem.readNote(), section, context.format));
  const age = context.now().getTime() - date.getTime();
  const id = `update ${String(update.updateId)}, message ${String(message.messageId)}`;
  const files = saved.length === 0 ? '' : `, ${String(saved.length)} file(s)`;
  if (!isComplete) {
    return { deleteTarget: null, summary: `${id}: written${files}, kept in the chat (not everything could be saved)`, written: true };
  }
  return age >= DELETE_WINDOW_MILLISECONDS
    ? { deleteTarget: null, summary: `${id}: written${files}, kept in the chat (older than 48 h, which a bot cannot delete)`, written: true }
    : { deleteTarget: { chatId: message.chatId, messageId: message.messageId }, summary: `${id}: written${files}`, written: true };
}

/**
 * Renders one section from the format's template. Each placeholder is replaced once, so a message that itself contains
 * `{{files}}` is written as it was sent.
 *
 * @param date - The message date.
 * @param text - The message text as Markdown.
 * @param fileLines - One line per file: a link, or a note saying why the file was not saved.
 * @param format - The note format.
 * @returns The section.
 */
export function renderSection(date: Date, text: string, fileLines: readonly string[], format: NoteFormat): string {
  const values: Readonly<Record<string, string>> = {
    date: formatDate(date, format.dateFormat),
    files: fileLines.join('\n'),
    text
  };
  return format.sectionTemplate.replaceAll(SECTION_PLACEHOLDERS, (placeholder) => values[placeholder.slice(PLACEHOLDER_BRACES, -PLACEHOLDER_BRACES)] ?? placeholder);
}

function isQuote(entity: NormalizedEntity): boolean {
  return entity.type === 'blockquote' || entity.type === 'expandable_blockquote';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function markers(entity: NormalizedEntity): MarkerSpec {
  switch (entity.type) {
    case 'bold': {
      return { close: '**', open: '**' };
    }
    case 'code': {
      return { close: '`', open: '`' };
    }
    case 'italic': {
      return { close: '*', open: '*' };
    }
    case 'pre': {
      return { close: '\n```', open: `\`\`\`${entity.language}\n` };
    }
    case 'strikethrough': {
      return { close: '~~', open: '~~' };
    }
    case 'text_link': {
      return { close: `](${entity.url})`, open: '[' };
    }
    case 'underline': {
      return { close: '</u>', open: '<u>' };
    }
    default: {
      return { close: '', open: '' };
    }
  }
}

function normalizeEntities(text: string, entities: readonly MessageEntity[]): NormalizedEntity[] {
  const supported = new Set(['blockquote', 'bold', 'code', 'expandable_blockquote', 'italic', 'pre', 'strikethrough', 'text_link', 'underline']);
  const result: NormalizedEntity[] = [];
  const sorted = entities.toSorted((left, right) => left.offset - right.offset || right.length - left.length);
  for (const entity of sorted) {
    if (!supported.has(entity.type) || (entity.type === 'text_link' && (entity.url ?? '') === '')) {
      continue;
    }
    let start = Math.max(0, entity.offset);
    let end = Math.min(text.length, entity.offset + entity.length);
    // Markdown emphasis cannot open or close on whitespace, and Telegram entities often take a trailing space.
    if (entity.type !== 'pre' && entity.type !== 'blockquote' && entity.type !== 'expandable_blockquote') {
      while (start < end && WHITESPACE.test(text.charAt(start))) {
        start++;
      }
      while (end > start && WHITESPACE.test(text.charAt(end - 1))) {
        end--;
      }
    }
    if (end <= start) {
      continue;
    }
    result.push({ end, index: result.length, language: entity.language ?? '', start, type: entity.type, url: entity.url ?? '' });
  }
  return result;
}

function numberOrNull(value: unknown): null | number {
  return typeof value === 'number' ? value : null;
}

function overLimitLine(name: string, size: null | number): string {
  const shown = size === null ? 'size unknown' : `${(size / BYTES_PER_MEGABYTE).toFixed(1)} MB`;
  return `${name} (${shown}) is over the Bot API's 20 MB download limit, so it stays in the Telegram chat.`;
}

function pad(value: number): string {
  return String(value).padStart(DATE_PART_WIDTH, '0');
}

function parseEntities(value: unknown): MessageEntity[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entities: MessageEntity[] = [];
  for (const entry of value) {
    if (isRecord(entry) && typeof entry['type'] === 'string' && typeof entry['offset'] === 'number' && typeof entry['length'] === 'number') {
      entities.push({
        length: entry['length'],
        offset: entry['offset'],
        type: entry['type'],
        ...((typeof entry['url'] === 'string') && { url: entry['url'] }),
        ...((typeof entry['language'] === 'string') && { language: entry['language'] })
      });
    }
  }
  return entities;
}

function uniqueName(context: CaptureContext, extension: string): string {
  for (;;) {
    const name = `${context.randomId()}${extension}`;
    if (!context.fileSystem.fileExists(name)) {
      return name;
    }
  }
}
