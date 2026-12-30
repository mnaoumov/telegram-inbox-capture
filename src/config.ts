/**
 * @file
 *
 * Reads the configuration file: where the bot token is, who may write, where the inbox note and its files go, how a
 * section looks, and where the service keeps its state. Pure apart from what the caller passes in, so it is unit-tested
 * without touching the file system.
 */

import {
  dirname,
  isAbsolute,
  join,
  resolve
} from 'node:path';

import type { NoteFormat } from './capture.ts';
import type { CaptureRoute } from './routes.ts';

import { DEFAULT_NOTE_FORMAT } from './capture.ts';

/**
 * The service's name: the configuration and state folder name, and the log prefix.
 */
export const APP_NAME = 'telegram-inbox-capture';

/**
 * The Bot API base URL used when the configuration sets none.
 */
export const DEFAULT_API_BASE = 'https://api.telegram.org';

/**
 * The inbox note name used when the configuration sets none.
 */
export const DEFAULT_NOTE_NAME = 'Telegram.md';

/**
 * The files folder, relative to the note's folder, used when the configuration sets none.
 */
export const DEFAULT_FILES_DIRECTORY = 'telegram-files';

/**
 * The token file name, beside the configuration file, used when the configuration sets none.
 */
export const DEFAULT_BOT_TOKEN_FILE = 'bot-token';

/**
 * The date format of a route's section used when the route sets none.
 */
export const DEFAULT_ROUTE_DATE_FORMAT = 'HH:mm';

/**
 * A route's section used when the route sets none.
 */
export const DEFAULT_ROUTE_SECTION_TEMPLATE = '**{{date}}**\n\n{{text}}\n\n{{files}}\n';

/**
 * Everything the service reads from the configuration, resolved to absolute paths.
 */
export interface CaptureConfig {
  readonly allowedUserIds: ReadonlySet<number>;
  readonly apiBase: string;
  readonly botTokenFile: string;
  readonly filesDirectory: string;
  readonly format: NoteFormat;
  readonly notePath: string;
  readonly routes: readonly CaptureRoute[];
  readonly stateDirectory: string;
  /**
   * How voice messages are transcribed, or `null` when they are not.
   */
  readonly transcription: null | TranscriptionConfig;
}

/**
 * The machine facts the defaults are computed from.
 */
export interface ConfigEnvironment {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  readonly platform: string;
}

/**
 * The command that transcribes a voice message.
 */
export interface TranscriptionConfig {
  /**
   * The program and its arguments. The audio file's path is added as the last argument.
   */
  readonly command: readonly [string, ...string[]];
  readonly timeoutMinutes: number;
}

/**
 * A configuration the service cannot run with. The CLI reports its message and exits 2.
 */
export class ConfigError extends Error {
  /**
   * Makes the error.
   *
   * @param message - What is wrong with the configuration.
   */
  public constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * How long the transcription command may run when the configuration sets nothing.
 */
export const DEFAULT_TRANSCRIPTION_TIMEOUT_MINUTES = 30;

const MINUTES_PER_DAY = 1440;
const HOME_PREFIX_LENGTH = '~/'.length;

const KNOWN_KEYS = new Set([
  '$schema',
  'allowedUserIds',
  'apiBase',
  'botTokenFile',
  'dateFormat',
  'filesDirectory',
  'inboxDirectory',
  'noteHeader',
  'noteName',
  'routes',
  'sectionDelimiter',
  'sectionTemplate',
  'stateDirectory',
  'transcription'
]);

const KNOWN_TRANSCRIPTION_KEYS = new Set(['command', 'timeoutMinutes']);

const KNOWN_ROUTE_KEYS = new Set([
  'dateFormat',
  'embedImages',
  'filesDirectory',
  'heading',
  'note',
  'noteTemplateFile',
  'prefixes',
  'sectionTemplate',
  'voiceWindowMinutes'
]);

/**
 * The configuration file to read: the `TELEGRAM_INBOX_CAPTURE_CONFIG` variable, else `config.json` in the
 * `telegram-inbox-capture` folder under `XDG_CONFIG_HOME`, else under `~/.config`.
 *
 * @param environment - The machine facts.
 * @returns The absolute path.
 */
export function defaultConfigPath(environment: ConfigEnvironment): string {
  const explicit = environment.env['TELEGRAM_INBOX_CAPTURE_CONFIG'];
  if (explicit !== undefined && explicit !== '') {
    return resolve(explicit);
  }
  const base = nonEmpty(environment.env['XDG_CONFIG_HOME']) ?? join(environment.homeDirectory, '.config');
  return join(base, APP_NAME, 'config.json');
}

/**
 * The state folder used when the configuration sets none: `%LOCALAPPDATA%\telegram-inbox-capture` on Windows, else
 * `telegram-inbox-capture` under `XDG_STATE_HOME`, else under `~/.local/state`.
 *
 * @param environment - The machine facts.
 * @returns The absolute path.
 */
export function defaultStateDirectory(environment: ConfigEnvironment): string {
  if (environment.platform === 'win32') {
    const localAppData = nonEmpty(environment.env['LOCALAPPDATA']);
    if (localAppData !== null) {
      return join(localAppData, APP_NAME);
    }
  }
  const base = nonEmpty(environment.env['XDG_STATE_HOME']) ?? join(environment.homeDirectory, '.local', 'state');
  return join(base, APP_NAME);
}

/**
 * Checks a parsed configuration file and fills in the defaults.
 *
 * @param raw - The parsed JSON.
 * @param configPath - The configuration file's absolute path; relative paths in it resolve against its folder.
 * @param environment - The machine facts.
 * @returns The configuration.
 * @throws {ConfigError} When a required setting is missing or a setting has the wrong shape.
 */
export function parseConfig(raw: unknown, configPath: string, environment: ConfigEnvironment): CaptureConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError('the configuration must be a JSON object');
  }
  const record = raw as Readonly<Record<string, unknown>>;
  const unknownKeys = Object.keys(record).filter((key) => !KNOWN_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new ConfigError(`unknown setting(s): ${unknownKeys.join(', ')}`);
  }
  const configDirectory = dirname(configPath);

  const inboxDirectory = readString(record, 'inboxDirectory');
  if (inboxDirectory === null) {
    throw new ConfigError('inboxDirectory is required: the folder the inbox note is written to');
  }
  const filesDirectory = readFilesDirectory(record);
  const noteName = readString(record, 'noteName') ?? DEFAULT_NOTE_NAME;
  if (/[/\\]/u.test(noteName)) {
    throw new ConfigError('noteName must be a file name, not a path; set inboxDirectory for the folder');
  }
  const inboxPath = resolvePath(inboxDirectory, configDirectory, environment.homeDirectory);
  const sectionTemplate = readSectionTemplate(record, DEFAULT_NOTE_FORMAT.sectionTemplate);

  return {
    allowedUserIds: readUserIds(record),
    apiBase: (readString(record, 'apiBase') ?? DEFAULT_API_BASE).replace(/\/+$/u, ''),
    botTokenFile: resolvePath(readString(record, 'botTokenFile') ?? DEFAULT_BOT_TOKEN_FILE, configDirectory, environment.homeDirectory),
    filesDirectory: resolve(inboxPath, filesDirectory),
    format: {
      dateFormat: readString(record, 'dateFormat') ?? DEFAULT_NOTE_FORMAT.dateFormat,
      filesLinkPrefix: `./${toLinkFolder(filesDirectory)}/`,
      noteHeader: readString(record, 'noteHeader', true) ?? DEFAULT_NOTE_FORMAT.noteHeader,
      sectionDelimiter: readString(record, 'sectionDelimiter', true) ?? DEFAULT_NOTE_FORMAT.sectionDelimiter,
      sectionTemplate
    },
    notePath: join(inboxPath, noteName),
    routes: readRoutes(record, configDirectory, environment.homeDirectory),
    stateDirectory: resolvePath(readString(record, 'stateDirectory') ?? defaultStateDirectory(environment), configDirectory, environment.homeDirectory),
    transcription: readTranscription(record, environment.homeDirectory)
  };
}

/**
 * Resolves a path from the configuration: a leading `~` is the home folder, and a relative path is relative to the
 * configuration file's folder.
 *
 * @param value - The path as written.
 * @param configDirectory - The configuration file's folder.
 * @param homeDirectory - The home folder.
 * @returns The absolute path.
 */
export function resolvePath(value: string, configDirectory: string, homeDirectory: string): string {
  if (value === '~') {
    return homeDirectory;
  }
  return value.startsWith('~/') || value.startsWith('~\\') ? join(homeDirectory, value.slice(HOME_PREFIX_LENGTH)) : resolve(configDirectory, value);
}

function nonEmpty(value: string | undefined): null | string {
  return value === undefined || value === '' ? null : value;
}

function readFilesDirectory(record: Readonly<Record<string, unknown>>): string {
  const filesDirectory = readString(record, 'filesDirectory') ?? DEFAULT_FILES_DIRECTORY;
  if (isAbsolute(filesDirectory) || filesDirectory.startsWith('~')) {
    throw new ConfigError('filesDirectory must be relative to the note\'s folder, so the links in the note stay relative');
  }
  return filesDirectory;
}

function readMinutes(record: Readonly<Record<string, unknown>>, key: string): null | number {
  const value = record[key];
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'number' || value <= 0 || value > MINUTES_PER_DAY) {
    throw new ConfigError(`${key} must be a number of minutes above 0, a day (${String(MINUTES_PER_DAY)}) at most`);
  }
  return value;
}

function readPrefixes(record: Readonly<Record<string, unknown>>): readonly string[] {
  const value = record['prefixes'];
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError('prefixes is required: a list of the words that send a message to this route');
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || !/^\S+$/u.test(entry)) {
      throw new ConfigError(`prefixes holds ${String(JSON.stringify(entry))}, which is not one word`);
    }
    return entry;
  });
}

function readRoute(value: unknown, configDirectory: string, homeDirectory: string): CaptureRoute {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError('a route must be a JSON object');
  }
  const record = value as Readonly<Record<string, unknown>>;
  const unknownKeys = Object.keys(record).filter((key) => !KNOWN_ROUTE_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new ConfigError(`unknown setting(s): ${unknownKeys.join(', ')}`);
  }
  const note = readString(record, 'note');
  if (note === null) {
    throw new ConfigError('note is required: the path of the note this route writes to');
  }
  const heading = readString(record, 'heading');
  if (heading !== null && !/^#{1,6} \S(?:.*\S)?$/u.test(heading)) {
    throw new ConfigError('heading must be one Markdown heading line, for example "## Log"');
  }
  const embedImages = record['embedImages'] ?? false;
  if (typeof embedImages !== 'boolean') {
    throw new ConfigError('embedImages must be true or false');
  }
  const noteTemplateFile = readString(record, 'noteTemplateFile');
  return {
    dateFormat: readString(record, 'dateFormat') ?? DEFAULT_ROUTE_DATE_FORMAT,
    embedImages,
    filesDirectory: toLinkFolder(readFilesDirectory(record)),
    heading,
    note: resolvePath(note, configDirectory, homeDirectory),
    noteTemplateFile: noteTemplateFile === null ? null : resolvePath(noteTemplateFile, configDirectory, homeDirectory),
    prefixes: readPrefixes(record),
    sectionTemplate: readSectionTemplate(record, DEFAULT_ROUTE_SECTION_TEMPLATE),
    voiceWindowMinutes: readMinutes(record, 'voiceWindowMinutes') ?? 0
  };
}

function readRoutes(record: Readonly<Record<string, unknown>>, configDirectory: string, homeDirectory: string): readonly CaptureRoute[] {
  const value = record['routes'] ?? [];
  if (!Array.isArray(value)) {
    throw new ConfigError('routes must be a list');
  }
  return value.map((entry, index) => {
    try {
      return readRoute(entry, configDirectory, homeDirectory);
    } catch (error) {
      throw error instanceof ConfigError ? new ConfigError(`routes[${String(index)}]: ${error.message}`) : error;
    }
  });
}

function readSectionTemplate(record: Readonly<Record<string, unknown>>, fallback: string): string {
  const sectionTemplate = readString(record, 'sectionTemplate') ?? fallback;
  if (!sectionTemplate.includes('{{text}}') || !sectionTemplate.includes('{{files}}')) {
    throw new ConfigError('sectionTemplate must contain {{text}} and {{files}}');
  }
  return sectionTemplate;
}

function readString(record: Readonly<Record<string, unknown>>, key: string, canBeEmpty = false): null | string {
  const value = record[key];
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'string' || (!canBeEmpty && value === '')) {
    throw new ConfigError(`${key} must be a ${canBeEmpty ? '' : 'non-empty '}string`);
  }
  return value;
}

function readTranscription(record: Readonly<Record<string, unknown>>, homeDirectory: string): null | TranscriptionConfig {
  const value = record['transcription'];
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError('transcription must be a JSON object');
  }
  const settings = value as Readonly<Record<string, unknown>>;
  const unknownKeys = Object.keys(settings).filter((key) => !KNOWN_TRANSCRIPTION_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new ConfigError(`transcription: unknown setting(s): ${unknownKeys.join(', ')}`);
  }
  const command: unknown = settings['command'];
  const parts: unknown[] = Array.isArray(command) ? command : [];
  // Only a home path is resolved: the first part may be a program on PATH, and the others may be anything.
  const [program, ...rest] = parts.map((part) => {
    if (typeof part !== 'string' || part === '') {
      throw new ConfigError('transcription: command must hold only non-empty strings');
    }
    return /^~[/\\]/u.test(part) ? resolvePath(part, homeDirectory, homeDirectory) : part;
  });
  if (program === undefined) {
    throw new ConfigError('transcription: command is required: a list of the program and its arguments');
  }
  return { command: [program, ...rest], timeoutMinutes: readMinutes(settings, 'timeoutMinutes') ?? DEFAULT_TRANSCRIPTION_TIMEOUT_MINUTES };
}

function readUserIds(record: Readonly<Record<string, unknown>>): ReadonlySet<number> {
  const value = record['allowedUserIds'];
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError('allowedUserIds is required: a list of the numeric Telegram user ids allowed to write to the inbox');
  }
  const ids = new Set<number>();
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry <= 0) {
      throw new ConfigError(`allowedUserIds holds ${String(JSON.stringify(entry))}, which is not a user id (a positive integer)`);
    }
    ids.add(entry);
  }
  return ids;
}

function toLinkFolder(filesDirectory: string): string {
  return filesDirectory.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');
}
