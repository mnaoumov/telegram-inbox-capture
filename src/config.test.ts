import {
  join,
  resolve
} from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import type { ConfigEnvironment } from './config.ts';

import { DEFAULT_NOTE_FORMAT } from './capture.ts';
import {
  ConfigError,
  defaultConfigPath,
  defaultStateDirectory,
  parseConfig,
  resolvePath
} from './config.ts';

const HOME = resolve('/home/user');
const CONFIG_PATH = join(HOME, '.config', 'telegram-inbox-capture', 'config.json');
const LINUX: ConfigEnvironment = { env: {}, homeDirectory: HOME, platform: 'linux' };

describe('defaultConfigPath', () => {
  it('prefers the variable, then XDG_CONFIG_HOME, then ~/.config', () => {
    expect(defaultConfigPath({ ...LINUX, env: { TELEGRAM_INBOX_CAPTURE_CONFIG: '/etc/capture.json' } })).toBe(resolve('/etc/capture.json'));
    expect(defaultConfigPath({ ...LINUX, env: { XDG_CONFIG_HOME: '/xdg' } })).toBe(join('/xdg', 'telegram-inbox-capture', 'config.json'));
    expect(defaultConfigPath({ ...LINUX, env: { TELEGRAM_INBOX_CAPTURE_CONFIG: '' } })).toBe(CONFIG_PATH);
  });
});

describe('defaultStateDirectory', () => {
  it('uses LOCALAPPDATA on Windows and the XDG state folder elsewhere', () => {
    expect(defaultStateDirectory({ ...LINUX, env: { LOCALAPPDATA: 'C:/Local' }, platform: 'win32' })).toBe(join('C:/Local', 'telegram-inbox-capture'));
    expect(defaultStateDirectory({ ...LINUX, platform: 'win32' })).toBe(join(HOME, '.local', 'state', 'telegram-inbox-capture'));
    expect(defaultStateDirectory({ ...LINUX, env: { XDG_STATE_HOME: '/state' } })).toBe(join('/state', 'telegram-inbox-capture'));
    expect(defaultStateDirectory(LINUX)).toBe(join(HOME, '.local', 'state', 'telegram-inbox-capture'));
  });
});

describe('resolvePath', () => {
  it('expands ~ and resolves relative paths against the configuration folder', () => {
    expect(resolvePath('~', '/cfg', HOME)).toBe(HOME);
    expect(resolvePath('~/notes', '/cfg', HOME)).toBe(join(HOME, 'notes'));
    expect(resolvePath(String.raw`~\notes`, '/cfg', HOME)).toBe(join(HOME, 'notes'));
    expect(resolvePath('token', '/cfg', HOME)).toBe(resolve('/cfg', 'token'));
    expect(resolvePath('/abs/token', '/cfg', HOME)).toBe(resolve('/abs/token'));
  });
});

describe('parseConfig', () => {
  it('fills in every default', () => {
    const config = parseConfig({ allowedUserIds: [42], inboxDirectory: '~/Inbox' }, CONFIG_PATH, LINUX);
    expect(config).toEqual({
      allowedUserIds: new Set([42]),
      apiBase: 'https://api.telegram.org',
      botTokenFile: join(HOME, '.config', 'telegram-inbox-capture', 'bot-token'),
      filesDirectory: join(HOME, 'Inbox', 'telegram-files'),
      format: { ...DEFAULT_NOTE_FORMAT, filesLinkPrefix: './telegram-files/' },
      notePath: join(HOME, 'Inbox', 'Telegram.md'),
      routes: [],
      stateDirectory: join(HOME, '.local', 'state', 'telegram-inbox-capture'),
      transcription: null
    });
  });

  it('takes every setting', () => {
    const config = parseConfig(
      {
        $schema: 'x',
        allowedUserIds: [1, 2, 1],
        apiBase: 'http://127.0.0.1:8081/',
        botTokenFile: '~/.secrets/token',
        dateFormat: 'YYYY',
        filesDirectory: String.raw`.\media\telegram\\`,
        inboxDirectory: '/vault/Inbox',
        noteHeader: '',
        noteName: 'Inbox.md',
        sectionDelimiter: '',
        sectionTemplate: '{{text}} {{files}}',
        stateDirectory: 'state'
      },
      CONFIG_PATH,
      LINUX
    );
    expect(config.allowedUserIds).toEqual(new Set([1, 2]));
    expect(config.apiBase).toBe('http://127.0.0.1:8081');
    expect(config.botTokenFile).toBe(join(HOME, '.secrets', 'token'));
    expect(config.filesDirectory).toBe(resolve('/vault/Inbox', String.raw`.\media\telegram\\`));
    expect(config.format).toEqual({ dateFormat: 'YYYY', filesLinkPrefix: './media/telegram/', noteHeader: '', sectionDelimiter: '', sectionTemplate: '{{text}} {{files}}' });
    expect(config.notePath).toBe(join(resolve('/vault/Inbox'), 'Inbox.md'));
    expect(config.stateDirectory).toBe(join(HOME, '.config', 'telegram-inbox-capture', 'state'));
  });

  it('reads a route, filling in its defaults', () => {
    const minimal = { note: 'daily/{{date:YYYY}}.md', prefixes: ['d'] };
    const full = {
      dateFormat: 'ss',
      embedImages: true,
      filesDirectory: String.raw`.\media\{{date:DD}}\\`,
      heading: '## Log',
      note: '~/d.md',
      noteTemplateFile: '~/t.md',
      prefixes: ['дн', 'd'],
      sectionTemplate: '{{text}}{{files}}',
      voiceWindowMinutes: 5
    };
    const config = parseConfig({ allowedUserIds: [1], inboxDirectory: 'x', routes: [minimal, full] }, CONFIG_PATH, LINUX);
    expect(config.routes).toEqual([
      {
        dateFormat: 'HH:mm',
        embedImages: false,
        filesDirectory: 'telegram-files',
        heading: null,
        note: join(HOME, '.config', 'telegram-inbox-capture', 'daily', '{{date:YYYY}}.md'),
        noteTemplateFile: null,
        prefixes: ['d'],
        sectionTemplate: '**{{date}}**\n\n{{text}}\n\n{{files}}\n',
        voiceWindowMinutes: 0
      },
      { ...full, filesDirectory: 'media/{{date:DD}}', note: join(HOME, 'd.md'), noteTemplateFile: join(HOME, 't.md') }
    ]);
  });

  it('reads the transcription command, resolving a home path and nothing else', () => {
    function read(transcription: unknown): unknown {
      return parseConfig({ allowedUserIds: [1], inboxDirectory: 'x', transcription }, CONFIG_PATH, LINUX).transcription;
    }
    expect(read({ command: ['node', '~/bin/transcribe.ts', '--fast'] })).toEqual({ command: ['node', join(HOME, 'bin', 'transcribe.ts'), '--fast'], timeoutMinutes: 30 });
    expect(read({ command: ['whisper'], timeoutMinutes: 2 })).toEqual({ command: ['whisper'], timeoutMinutes: 2 });
  });

  it.each([
    ['whisper', 'transcription must be a JSON object'],
    [{ command: ['x'], typo: 1 }, 'transcription: unknown setting(s): typo'],
    [{}, 'transcription: command is required'],
    [{ command: [] }, 'transcription: command is required'],
    [{ command: ['x', 5] }, 'transcription: command must hold only non-empty strings'],
    [{ command: ['x'], timeoutMinutes: 0 }, 'timeoutMinutes must be a number of minutes above 0'],
    [{ command: ['x'], timeoutMinutes: 1441 }, 'a day (1440) at most']
  ])('refuses the transcription %j', (transcription, message) => {
    const raw = { allowedUserIds: [1], inboxDirectory: 'x', transcription };
    expect(() => parseConfig(raw, CONFIG_PATH, LINUX)).toThrow(ConfigError);
    expect(() => parseConfig(raw, CONFIG_PATH, LINUX)).toThrow(message);
  });

  it.each([
    [{}, 'routes must be a list'],
    [['x'], 'routes[0]: a route must be a JSON object'],
    [[{ note: 'a', prefixes: ['d'] }, { typo: 1 }], 'routes[1]: unknown setting(s): typo'],
    [[{ prefixes: ['d'] }], 'routes[0]: note is required'],
    [[{ note: 'a' }], 'routes[0]: prefixes is required'],
    [[{ note: 'a', prefixes: [] }], 'routes[0]: prefixes is required'],
    [[{ note: 'a', prefixes: ['two words'] }], 'routes[0]: prefixes holds "two words"'],
    [[{ note: 'a', prefixes: [5] }], 'routes[0]: prefixes holds 5'],
    [[{ heading: 'Log', note: 'a', prefixes: ['d'] }], 'routes[0]: heading must be one Markdown heading line'],
    [[{ embedImages: 'yes', note: 'a', prefixes: ['d'] }], 'routes[0]: embedImages must be true or false'],
    [[{ note: 'a', prefixes: ['d'], voiceWindowMinutes: '5' }], 'routes[0]: voiceWindowMinutes must be a number'],
    [[{ filesDirectory: '/abs', note: 'a', prefixes: ['d'] }], 'routes[0]: filesDirectory must be relative'],
    [[{ note: 'a', prefixes: ['d'], sectionTemplate: 'x' }], 'routes[0]: sectionTemplate must contain']
  ])('refuses the routes %j', (routes, message) => {
    const raw = { allowedUserIds: [1], inboxDirectory: 'x', routes };
    expect(() => parseConfig(raw, CONFIG_PATH, LINUX)).toThrow(ConfigError);
    expect(() => parseConfig(raw, CONFIG_PATH, LINUX)).toThrow(message);
  });

  it.each([
    [null, 'must be a JSON object'],
    [[], 'must be a JSON object'],
    [{ allowedUserIds: [1], inboxDirectory: 'x', typo: 1 }, 'unknown setting(s): typo'],
    [{ allowedUserIds: [1] }, 'inboxDirectory is required'],
    [{ allowedUserIds: [1], inboxDirectory: '' }, 'inboxDirectory must be a non-empty string'],
    [{ allowedUserIds: [1], inboxDirectory: 5 }, 'inboxDirectory must be a non-empty string'],
    [{ allowedUserIds: [1], inboxDirectory: 'x', noteHeader: 5 }, 'noteHeader must be a string'],
    [{ inboxDirectory: 'x' }, 'allowedUserIds is required'],
    [{ allowedUserIds: [], inboxDirectory: 'x' }, 'allowedUserIds is required'],
    [{ allowedUserIds: ['1'], inboxDirectory: 'x' }, 'allowedUserIds holds "1"'],
    [{ allowedUserIds: [-5], inboxDirectory: 'x' }, 'allowedUserIds holds -5'],
    [{ allowedUserIds: [1], filesDirectory: '/abs', inboxDirectory: 'x' }, 'filesDirectory must be relative'],
    [{ allowedUserIds: [1], filesDirectory: '~/f', inboxDirectory: 'x' }, 'filesDirectory must be relative'],
    [{ allowedUserIds: [1], inboxDirectory: 'x', noteName: 'a/b.md' }, 'noteName must be a file name'],
    [{ allowedUserIds: [1], inboxDirectory: 'x', sectionTemplate: '{{text}}' }, 'sectionTemplate must contain']
  ])('refuses %j', (raw, message) => {
    expect(() => parseConfig(raw, CONFIG_PATH, LINUX)).toThrow(ConfigError);
    expect(() => parseConfig(raw, CONFIG_PATH, LINUX)).toThrow(message);
  });
});
