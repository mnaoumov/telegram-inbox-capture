import {
  join,
  resolve
} from 'node:path';
import {
  describe,
  expect,
  it
} from 'vitest';

import type {
  CaptureContext,
  NoteFormat,
  RemoteFile,
  TelegramUpdate
} from './capture.ts';
import type { CaptureRoute } from './routes.ts';

import {
  buildAppend,
  chooseExtension,
  DEFAULT_NOTE_FORMAT,
  describeGap,
  entitiesToMarkdown,
  fileLink,
  isAllowedSender,
  makeRandomId,
  MAX_DOWNLOAD_BYTES,
  parseMessage,
  parseUpdates,
  processUpdate,
  renderSection
} from './capture.ts';

const OWNER = 4242;
const NOW = new Date(2026, 10, 22, 12, 0, 0);
const SECONDS = 1000;
const FORMAT: NoteFormat = { ...DEFAULT_NOTE_FORMAT, filesLinkPrefix: './files/' };
const DIARY_ROUTE: CaptureRoute = {
  dateFormat: 'HH:mm',
  embedImages: true,
  filesDirectory: 'files/{{date:YYYY-MM-DD}}',
  heading: '## Raw',
  note: '/vault/Diary/{{date:YYYY}}/{{date:YYYY-MM-DD}}.md',
  noteTemplateFile: '/vault/template.md',
  prefixes: ['дн', 'd'],
  sectionTemplate: '**{{date}}**\n\n{{text}}\n\n{{files}}\n',
  voiceWindowMinutes: 0
};
const DIARY_FILES = resolve('/vault/Diary/2026/files/2026-11-22');
const DIARY_NOTE = '/vault/Diary/2026/2026-11-22.md';
const DIARY_START = '# 2026-11-22\n\n## Raw\n\n**11:59**\n\n';

interface Fake {
  readonly context: CaptureContext;
  readonly files: Map<string, Uint8Array>;
  /**
   * The routes' files, by absolute path.
   */
  readonly routeFiles: Map<string, Uint8Array>;
  /**
   * The routes' notes, by path.
   */
  readonly routeNotes: Map<string, string>;
  readonly store: NoteStore;
}

interface FakeOptions {
  /**
   * The file id whose download fails.
   */
  readonly failOn?: string;
  /**
   * The note template, or `null` when it cannot be read.
   */
  readonly template?: null | string;
}

class NoteStore {
  public note: null | string = null;
}

describe('entitiesToMarkdown', () => {
  it('returns plain text unchanged, links and tags included', () => {
    expect(entitiesToMarkdown('todo https://x.y/?a=1 #tag', [{ length: 15, offset: 5, type: 'url' }])).toBe('todo https://x.y/?a=1 #tag');
  });

  it('marks bold, italic, strikethrough, underline, code and named links', () => {
    const text = 'bold ital strike code link under';
    const markdown = entitiesToMarkdown(text, [
      { length: 4, offset: 0, type: 'bold' },
      { length: 4, offset: 5, type: 'italic' },
      { length: 6, offset: 10, type: 'strikethrough' },
      { length: 4, offset: 17, type: 'code' },
      { length: 4, offset: 22, type: 'text_link', url: 'https://example.com' },
      { length: 5, offset: 27, type: 'underline' }
    ]);
    expect(markdown).toBe('**bold** *ital* ~~strike~~ `code` [link](https://example.com) <u>under</u>');
  });

  it('keeps a trailing space outside the markers, which Markdown needs', () => {
    expect(entitiesToMarkdown('bold rest', [{ length: 5, offset: 0, type: 'bold' }])).toBe('**bold** rest');
  });

  it('drops an entity that covers only whitespace or a link with no URL', () => {
    expect(entitiesToMarkdown('a  b', [{ length: 2, offset: 1, type: 'bold' }, { length: 1, offset: 0, type: 'text_link' }])).toBe('a  b');
  });

  it('nests entities in the right order', () => {
    expect(entitiesToMarkdown('ab', [{ length: 2, offset: 0, type: 'bold' }, { length: 2, offset: 0, type: 'italic' }])).toBe('***ab***');
    expect(entitiesToMarkdown('a link', [{ length: 6, offset: 0, type: 'bold' }, { length: 4, offset: 2, type: 'text_link', url: 'u' }]))
      .toBe('**a [link](u)**');
  });

  it('counts offsets in UTF-16 units, as Telegram does', () => {
    expect(entitiesToMarkdown('😀 hi', [{ length: 2, offset: 3, type: 'bold' }])).toBe('😀 **hi**');
  });

  it('writes a code block on its own lines and quotes every line', () => {
    expect(entitiesToMarkdown('see x = 1', [{ language: 'ts', length: 5, offset: 4, type: 'pre' }])).toBe('see \n```ts\nx = 1\n```');
    expect(entitiesToMarkdown('x = 1', [{ length: 5, offset: 0, type: 'pre' }])).toBe('```\nx = 1\n```');
    expect(entitiesToMarkdown('one\ntwo', [{ length: 7, offset: 0, type: 'blockquote' }])).toBe('> one\n> two');
    expect(entitiesToMarkdown('one\ntwo', [{ length: 7, offset: 0, type: 'expandable_blockquote' }])).toBe('> one\n> two');
  });
});

describe('the section shape', () => {
  it('renders the default template', () => {
    const date = new Date(2026, 10, 2, 14, 56, 20);
    expect(renderSection(date, 'text', [], FORMAT)).toBe('## 2026-11-02 14-56-20\n\ntext\n\n\n');
    expect(renderSection(date, '', ['[a.pdf](<./files/a.pdf>)'], FORMAT)).toBe('## 2026-11-02 14-56-20\n\n\n\n[a.pdf](<./files/a.pdf>)\n');
  });

  it('renders a custom template and replaces each placeholder once', () => {
    const format = { ...FORMAT, dateFormat: 'YYYY', sectionTemplate: '- {{date}}: {{text}} {{files}}\n' };
    expect(renderSection(NOW, 'say {{files}}', ['F'], format)).toBe('- 2026: say {{files}} F\n');
  });

  it('joins a section with the delimiter after an earlier one', () => {
    const previous = '# Telegram\n\n\n## 2026-11-19 20-48-46\n\nhttps://x\n\n\n';
    const joined = previous + buildAppend(previous, renderSection(NOW, 'next', [], FORMAT), FORMAT);
    expect(joined).toBe('# Telegram\n\n\n## 2026-11-19 20-48-46\n\nhttps://x\n\n\n\n\n***\n\n## 2026-11-22 12-00-00\n\nnext\n\n\n');
  });

  it('starts a missing note with its header, and the first section of a header-only note with a line break', () => {
    expect(buildAppend(null, 'S', FORMAT)).toBe('# Telegram\n\n\nS');
    expect(buildAppend('# Telegram\n\n', 'S', FORMAT)).toBe('\nS');
    expect(buildAppend('# Telegram', 'S', FORMAT)).toBe('\n\nS');
  });

  it('links a file relative and in angle brackets, escaping the link text', () => {
    expect(fileLink('photo_1 [x].jpg', 'abc.jpg', './files/')).toBe(String.raw`[photo\_1 \[x\].jpg](<./files/abc.jpg>)`);
  });
});

describe('isAllowedSender', () => {
  const message = parseMessage({ chat: { id: OWNER, type: 'private' }, date: 1, from: { id: OWNER, is_bot: false }, message_id: 1, text: 'x' });

  it('allows a listed user in a private chat only', () => {
    expect(message).not.toBeNull();
    if (message === null) {
      return;
    }
    expect(isAllowedSender(message, new Set([OWNER]))).toBe(true);
    expect(isAllowedSender(message, new Set([1]))).toBe(false);
    expect(isAllowedSender({ ...message, chatType: 'group' }, new Set([OWNER]))).toBe(false);
    expect(isAllowedSender({ ...message, fromIsBot: true }, new Set([OWNER]))).toBe(false);
    expect(isAllowedSender({ ...message, fromId: null }, new Set([OWNER]))).toBe(false);
  });
});

describe('parsing', () => {
  it('picks the largest photo and skips the document copy of an animation', () => {
    const message = parseMessage({
      animation: { file_id: 'anim', file_name: 'clip.mp4', file_size: 10 },
      chat: { id: 1, type: 'private' },
      date: 1,
      document: { file_id: 'anim-doc', file_name: 'clip.mp4' },
      message_id: 1,
      photo: [{ file_id: 'small', file_size: 1 }, { file_id: 'large', file_size: 9 }]
    });
    expect(message?.files.map((file) => file.fileId)).toEqual(['large', 'anim']);
    expect(message?.files[0]?.originalName).toBe('photo.jpg');
  });

  it('names a file by its kind when it has no name', () => {
    const message = parseMessage({ chat: { id: 1, type: 'private' }, date: 1, message_id: 1, voice: { file_id: 'v' } });
    expect(message?.files[0]?.originalName).toBe('voice.ogg');
    expect(message?.files[0]?.size).toBeNull();
  });

  it('names a content kind it does not save', () => {
    expect(parseMessage({ chat: { id: 1, type: 'private' }, date: 1, message_id: 1, sticker: { file_id: 's' } })?.unsupportedKind).toBe('sticker');
    expect(parseMessage({ chat: { id: 1, type: 'private' }, date: 1, message_id: 1 })?.unsupportedKind).toBe('unknown');
    expect(parseMessage({ chat: { id: 1, type: 'private' }, date: 1, message_id: 1, text: 'x' })?.unsupportedKind).toBeNull();
  });

  it('reads a message missing its chat id or its type', () => {
    expect(parseMessage({ chat: {}, date: 1, message_id: 1 })).toBeNull();
    expect(parseMessage({ chat: { id: 1 }, date: 1, message_id: 1, text: 'x' })?.chatType).toBe('unknown');
  });

  it('keeps the id of an update whose message is malformed', () => {
    expect(parseUpdates([{ message: { date: 1 }, update_id: 7 }, 'junk'])).toEqual([{ message: null, updateId: 7 }]);
    expect(() => parseUpdates(null)).toThrow('no update list');
  });

  it('reads entities and drops malformed ones', () => {
    const message = parseMessage({
      chat: { id: 1, type: 'private' },
      date: 1,
      entities: [{ language: 'ts', length: 1, offset: 0, type: 'pre', url: 'u' }, { type: 'bold' }],
      message_id: 1,
      text: 'x'
    });
    expect(message?.entities).toEqual([{ language: 'ts', length: 1, offset: 0, type: 'pre', url: 'u' }]);
  });

  it('takes the extension from the name, else from Telegram\'s path', () => {
    expect(chooseExtension('Report.PDF', 'documents/file_1')).toBe('.pdf');
    expect(chooseExtension('photo', 'photos/file_2.jpg')).toBe('.jpg');
    expect(chooseExtension('noext', null)).toBe('');
  });

  it('makes a 12-character lowercase id', () => {
    expect(makeRandomId((count) => new Uint8Array(count).fill(37))).toBe('bbbbbbbbbbbb');
    expect(makeRandomId((count) => new Uint8Array(count))).toMatch(/^[a-z0-9]{12}$/u);
  });

  it('reports a gap between the saved offset and the first update', () => {
    expect(describeGap(null, 50)).toBeNull();
    expect(describeGap(50, 50)).toBeNull();
    expect(describeGap(50, 53)).toContain('updates 50 to 52');
  });
});

describe('processUpdate', () => {
  it('writes a text message and asks to delete it', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ text: 'hello' }), fake.context);
    expect(fake.store.note).toBe('# Telegram\n\n\n## 2026-11-22 11-59-00\n\nhello\n\n\n');
    expect(outcome.deleteTarget).toEqual({ chatId: OWNER, messageId: 5 });
  });

  it('saves a document under a random id and links it by its own name', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ caption: 'scan', document: { file_id: 'doc', file_name: 'Scan_1.pdf', file_size: 3 } }), fake.context);
    expect(fake.files.keys().toArray()).toEqual(['id0.pdf']);
    expect(fake.store.note).toContain('scan\n\n[Scan\\_1.pdf](<./files/id0.pdf>)\n');
    expect(outcome.summary).toContain('1 file(s)');
    expect(outcome.deleteTarget).not.toBeNull();
  });

  it('picks another id when one is taken', async () => {
    const fake = makeFake();
    fake.files.set('id0.pdf', new Uint8Array());
    await processUpdate(update({ document: { file_id: 'doc', file_name: 'a.pdf' } }), fake.context);
    expect(fake.files.has('id1.pdf')).toBe(true);
  });

  it('skips an update with no message', async () => {
    const fake = makeFake();
    const outcome = await processUpdate({ message: null, updateId: 3 }, fake.context);
    expect(outcome).toEqual({ deleteTarget: null, summary: 'update 3: no message, skipped', voices: [], written: false });
  });

  it('ignores a stranger and never touches the note', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ text: 'spam' }, 999), fake.context);
    expect(outcome.written).toBe(false);
    expect(outcome.deleteTarget).toBeNull();
    expect(outcome.summary).toContain('user 999');
    expect(fake.store.note).toBeNull();
  });

  it('ignores a message with no sender', async () => {
    const fake = makeFake();
    const message = parseMessage({ chat: { id: 1, type: 'channel' }, date: 1, message_id: 1, text: 'x' });
    const outcome = await processUpdate({ message, updateId: 4 }, fake.context);
    expect(outcome.summary).toContain('unknown sender in a channel chat');
  });

  it('notes a file over 20 MB and keeps the message', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ video: { file_id: 'big', file_name: 'big.mp4', file_size: MAX_DOWNLOAD_BYTES + 1 } }), fake.context);
    expect(fake.store.note).toContain('big.mp4 (20.0 MB) is over the Bot API\'s 20 MB download limit');
    expect(fake.files.size).toBe(0);
    expect(outcome.deleteTarget).toBeNull();
  });

  it('notes a file Telegram will not hand over, and keeps the message', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ document: { file_id: 'nopath', file_name: 'x.bin' } }), fake.context);
    expect(fake.store.note).toContain('x.bin (size unknown) is over');
    expect(outcome.deleteTarget).toBeNull();
  });

  it('keeps a message older than 48 hours, which a bot cannot delete', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ date: NOW.getTime() / SECONDS - 49 * 3600, text: 'old' }), fake.context);
    expect(outcome.written).toBe(true);
    expect(outcome.deleteTarget).toBeNull();
    expect(outcome.summary).toContain('older than 48 h');
  });

  it('writes a section for a sticker and keeps it in the chat', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ sticker: { file_id: 's' } }), fake.context);
    expect(fake.store.note).toContain('(A Telegram sticker message, which this service does not save; it stays in the chat.)');
    expect(outcome.deleteTarget).toBeNull();
  });

  it('removes the files it saved and writes nothing when a download fails', async () => {
    const fake = makeFake({ failOn: 'second' });
    const raw = { chat: { id: OWNER, type: 'private' }, date: 1, from: { id: OWNER, is_bot: false }, message_id: 1 };
    const message = parseMessage({ ...raw, audio: { file_id: 'second', file_name: 'b.mp3' }, document: { file_id: 'first', file_name: 'a.pdf' } });
    await expect(processUpdate({ message, updateId: 1 }, fake.context)).rejects.toThrow('network down');
    expect(fake.files.size).toBe(0);
    expect(fake.store.note).toBeNull();
  });
});

describe('processUpdate with a route', () => {
  it.each(['дн Привет', 'Дн Привет', 'd Привет', 'D\nПривет'])('sends %j to the day note with the prefix stripped', async (text) => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ text }), fake.context);
    expect(fake.routeNotes.get(DIARY_NOTE)).toBe(`${DIARY_START}Привет\n`);
    expect(fake.store.note).toBeNull();
    expect(outcome.summary).toBe('update 100, message 5: written to 2026-11-22.md');
    expect(outcome.deleteTarget).toEqual({ chatId: OWNER, messageId: 5 });
  });

  it.each(['днём был дождь', 'do it', 'дн', 'D'])('leaves %j to the inbox', async (text) => {
    const fake = makeFake();
    await processUpdate(update({ text }), fake.context);
    expect(fake.routeNotes.size).toBe(0);
    expect(fake.store.note).toContain(`\n\n${text}\n`);
  });

  it('adds later messages under the same heading and leaves what is there alone', async () => {
    const fake = makeFake();
    fake.routeNotes.set(DIARY_NOTE, '# Mine\n\nwritten by hand');
    await processUpdate(update({ text: 'd one' }), fake.context);
    await processUpdate(update({ text: 'd two' }), fake.context);
    expect(fake.routeNotes.get(DIARY_NOTE)).toBe('# Mine\n\nwritten by hand\n\n## Raw\n\n**11:59**\n\none\n\n**11:59**\n\ntwo\n');
  });

  it('shifts the formatting past the prefix', async () => {
    const fake = makeFake();
    const entities = [{ length: 1, offset: 0, type: 'italic' }, { length: 6, offset: 0, type: 'bold' }];
    await processUpdate(update({ entities, text: 'd bold rest' }), fake.context);
    expect(fake.routeNotes.get(DIARY_NOTE)).toBe(`${DIARY_START}**bold** rest\n`);
  });

  it('embeds a photo from the day\'s files folder, and links any other file', async () => {
    const fake = makeFake();
    await processUpdate(update({ caption: 'дн вид', photo: [{ file_id: 'p' }] }), fake.context);
    expect(fake.routeFiles.keys().toArray()).toEqual([resolve(DIARY_FILES, 'id0.jpg')]);
    expect(fake.routeNotes.get(DIARY_NOTE)).toBe(`${DIARY_START}вид\n\n![photo.jpg](<./files/2026-11-22/id0.jpg>)\n`);
    await processUpdate(update({ caption: 'd', document: { file_id: 'doc', file_name: 'a.pdf' } }), fake.context);
    expect(fake.routeNotes.get(DIARY_NOTE)).toMatch(/\n\n\*\*11:59\*\*\n\n\[a\.pdf\]\(<\.\/files\/2026-11-22\/id1\.pdf>\)\n$/u);
    expect(fake.files.size).toBe(0);
  });

  it('sends the rest of an album after the photo that carries the prefix', async () => {
    const fake = makeFake();
    await processUpdate(update({ caption: 'дн', media_group_id: 'g', photo: [{ file_id: 'a' }] }), fake.context);
    await processUpdate(update({ media_group_id: 'g', photo: [{ file_id: 'b' }] }), fake.context);
    await processUpdate(update({ media_group_id: 'other', photo: [{ file_id: 'c' }] }), fake.context);
    expect(fake.routeFiles.size).toBe(2);
    expect(fake.files.size).toBe(1);
  });

  it('makes the note from the template, or with a plain title when it cannot be read or none is set', async () => {
    const fake = makeFake({ template: '---\ntitle: <% tp.file.title %>\n---\n<% tp.file.cursor() %>\n## Prompt' });
    await processUpdate(update({ text: 'd x' }), fake.context);
    expect(fake.routeNotes.get(DIARY_NOTE)).toBe('---\ntitle: 2026-11-22\n---\n\n## Raw\n\n**11:59**\n\nx\n');
    const plain = makeFake({ template: 'unused' });
    const routing = { ...plain.context.routing, routes: [{ ...DIARY_ROUTE, noteTemplateFile: null }] };
    await processUpdate(update({ text: 'd x' }), { ...plain.context, routing });
    expect(plain.routeNotes.get(DIARY_NOTE)).toBe(`${DIARY_START}x\n`);
  });
});

describe('processUpdate with a voice message', () => {
  const PREFIX_DATE = NOW.getTime() / SECONDS - 3600;

  function makeVoiceFake(): Fake {
    const fake = makeFake();
    return { ...fake, context: { ...fake.context, routing: { ...fake.context.routing, routes: [{ ...DIARY_ROUTE, voiceWindowMinutes: 10 }] } } };
  }

  it('says where the audio and its note are, for a voice message only', async () => {
    const fake = makeFake();
    const outcome = await processUpdate(update({ voice: { file_id: 'v' } }), fake.context);
    expect(outcome.voices).toEqual([{ audioPath: join('/vault/Inbox/files', 'id0.ogg'), notePath: '/vault/Inbox/Telegram.md' }]);
    const song = await processUpdate(update({ audio: { file_id: 'a', file_name: 'song.mp3' } }), fake.context);
    expect(song.voices).toEqual([]);
  });

  it('sends the voice messages after a prefix sent alone to its route, until the window ends', async () => {
    const fake = makeVoiceFake();
    const opened = await processUpdate(update({ date: PREFIX_DATE, text: 'Дн' }), fake.context);
    expect(opened).toEqual({
      deleteTarget: { chatId: OWNER, messageId: 5 },
      summary: 'update 100, message 5: a prefix alone, voice messages of the next 10 min go to its route',
      voices: [],
      written: false
    });
    expect(fake.store.note).toBeNull();
    const first = await processUpdate(update({ date: PREFIX_DATE + 60, voice: { file_id: 'a' } }), fake.context);
    expect(first.voices).toEqual([{ audioPath: join(DIARY_FILES, 'id0.ogg'), notePath: DIARY_NOTE }]);
    expect(fake.routeNotes.get(DIARY_NOTE)).toContain('**11:01**\n\n[voice.ogg](<./files/2026-11-22/id0.ogg>)\n');
    await processUpdate(update({ date: PREFIX_DATE + 600, voice: { file_id: 'b' } }), fake.context);
    expect(fake.routeFiles.size).toBe(2);
    await processUpdate(update({ date: PREFIX_DATE + 601, voice: { file_id: 'c' } }), fake.context);
    expect(fake.files.size).toBe(1);
    // Sent after the window, but its recording started in it.
    await processUpdate(update({ date: PREFIX_DATE + 700, voice: { duration: 690, file_id: 'd' } }), fake.context);
    expect(fake.routeFiles.size).toBe(3);
  });

  it('leaves a voice message before the window, and any other message in it, to the inbox', async () => {
    const fake = makeVoiceFake();
    await processUpdate(update({ voice: { file_id: 'a' } }), fake.context);
    await processUpdate(update({ text: 'd' }), fake.context);
    await processUpdate(update({ text: 'buy milk' }), fake.context);
    expect(fake.files.size).toBe(1);
    expect(fake.store.note).toContain('buy milk');
    expect(fake.routeNotes.size).toBe(0);
  });
});

function makeFake(options: FakeOptions = {}): Fake {
  let counter = 0;
  const files = new Map<string, Uint8Array>();
  const routeFiles = new Map<string, Uint8Array>();
  const routeNotes = new Map<string, string>();
  const fake: Fake = {
    context: {
      allowedUserIds: new Set([OWNER]),
      api: {
        // The caller deletes, once the offset is saved; processUpdate never does.
        deleteMessage: () => Promise.reject(new Error('processUpdate must not delete')),
        downloadFile: (filePath) => filePath === `files/${options.failOn ?? ''}` ? Promise.reject(new Error('network down')) : Promise.resolve(new Uint8Array([1, 2, 3])),
        getFile: (fileId): Promise<RemoteFile> => Promise.resolve(fileId === 'nopath' ? { filePath: null, fileSize: null } : { filePath: `files/${fileId}`, fileSize: 3 })
      },
      fileSystem: {
        appendNote: (text) => {
          fake.store.note = (fake.store.note ?? '') + text;
        },
        fileExists: (name) => files.has(name),
        filesDirectory: '/vault/Inbox/files',
        notePath: '/vault/Inbox/Telegram.md',
        readNote: () => fake.store.note,
        removeFile: (name) => {
          files.delete(name);
        },
        writeFile: (name, bytes) => {
          files.set(name, bytes);
        }
      },
      format: FORMAT,
      now: () => NOW,
      randomId: () => `id${String(counter++)}`,
      routing: {
        albums: new Map(),
        openFileSystem: (notePath, filesDirectory) => ({
          appendNote: (text): void => {
            routeNotes.set(notePath, (routeNotes.get(notePath) ?? '') + text);
          },
          fileExists: (name) => routeFiles.has(resolve(filesDirectory, name)),
          filesDirectory,
          notePath,
          readNote: () => routeNotes.get(notePath) ?? null,
          removeFile: (name): void => {
            routeFiles.delete(resolve(filesDirectory, name));
          },
          writeFile: (name, bytes): void => {
            routeFiles.set(resolve(filesDirectory, name), bytes);
          }
        }),
        readTemplate: () => options.template ?? null,
        routes: [DIARY_ROUTE],
        voiceWindows: new Map()
      }
    },
    files,
    routeFiles,
    routeNotes,
    store: new NoteStore()
  };
  return fake;
}

function update(fields: Record<string, unknown>, fromId = OWNER): TelegramUpdate {
  const message = parseMessage({
    chat: { id: fromId, type: 'private' },
    date: NOW.getTime() / SECONDS - 60,
    from: { id: fromId, is_bot: false },
    message_id: 5,
    ...fields
  });
  return { message, updateId: 100 };
}
