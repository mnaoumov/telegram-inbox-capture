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
 * Everything the service reads from the configuration, resolved to absolute paths.
 */
export interface CaptureConfig {
  readonly allowedUserIds: ReadonlySet<number>;
  readonly apiBase: string;
  readonly botTokenFile: string;
  readonly filesDirectory: string;
  readonly format: NoteFormat;
  readonly notePath: string;
  readonly stateDirectory: string;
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
  'sectionDelimiter',
  'sectionTemplate',
  'stateDirectory'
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
    if (localAppData !== undefined) {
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
  if (inboxDirectory === undefined) {
    throw new ConfigError('inboxDirectory is required: the folder the inbox note is written to');
  }
  const filesDirectory = readString(record, 'filesDirectory') ?? DEFAULT_FILES_DIRECTORY;
  if (isAbsolute(filesDirectory) || filesDirectory.startsWith('~')) {
    throw new ConfigError('filesDirectory must be relative to the note\'s folder, so the links in the note stay relative');
  }
  const noteName = readString(record, 'noteName') ?? DEFAULT_NOTE_NAME;
  if (/[/\\]/u.test(noteName)) {
    throw new ConfigError('noteName must be a file name, not a path; set inboxDirectory for the folder');
  }
  const inboxPath = resolvePath(inboxDirectory, configDirectory, environment.homeDirectory);
  const sectionTemplate = readString(record, 'sectionTemplate') ?? DEFAULT_NOTE_FORMAT.sectionTemplate;
  if (!sectionTemplate.includes('{{text}}') || !sectionTemplate.includes('{{files}}')) {
    throw new ConfigError('sectionTemplate must contain {{text}} and {{files}}');
  }
  const linkFolder = filesDirectory.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '');

  return {
    allowedUserIds: readUserIds(record),
    apiBase: (readString(record, 'apiBase') ?? DEFAULT_API_BASE).replace(/\/+$/u, ''),
    botTokenFile: resolvePath(readString(record, 'botTokenFile') ?? DEFAULT_BOT_TOKEN_FILE, configDirectory, environment.homeDirectory),
    filesDirectory: resolve(inboxPath, filesDirectory),
    format: {
      dateFormat: readString(record, 'dateFormat') ?? DEFAULT_NOTE_FORMAT.dateFormat,
      filesLinkPrefix: `./${linkFolder}/`,
      noteHeader: readString(record, 'noteHeader', true) ?? DEFAULT_NOTE_FORMAT.noteHeader,
      sectionDelimiter: readString(record, 'sectionDelimiter', true) ?? DEFAULT_NOTE_FORMAT.sectionDelimiter,
      sectionTemplate
    },
    notePath: join(inboxPath, noteName),
    stateDirectory: resolvePath(readString(record, 'stateDirectory') ?? defaultStateDirectory(environment), configDirectory, environment.homeDirectory)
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

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

function readString(record: Readonly<Record<string, unknown>>, key: string, canBeEmpty = false): string | undefined {
  const value = record[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || (!canBeEmpty && value === '')) {
    throw new ConfigError(`${key} must be a ${canBeEmpty ? '' : 'non-empty '}string`);
  }
  return value;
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
