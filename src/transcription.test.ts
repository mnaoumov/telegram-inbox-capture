import {
  describe,
  expect,
  it
} from 'vitest';

import type {
  PendingVoice,
  TranscriptionContext
} from './transcription.ts';

import {
  insertTranscript,
  parsePendingVoices,
  TranscriptionQueue
} from './transcription.ts';

const NOTE = '/vault/day.md';
const VOICE = { audioPath: '/vault/files/abc.ogg', notePath: NOTE };
const SECTION = '# day\n\n**11:59**\n\n[voice.ogg](<./files/abc.ogg>)\n';
const MINUTE = 60_000;

class Fake {
  public readonly context: TranscriptionContext;
  public hasAudio = true;
  public readonly logged: string[] = [];
  public readonly notes = new Map([[NOTE, SECTION]]);
  public now = 0;
  public saved: readonly PendingVoice[] = [];

  public constructor() {
    this.context = {
      fileExists: (): boolean => this.hasAudio,
      log: (line): void => {
        this.logged.push(line);
      },
      now: (): Date => new Date(this.now),
      readNote: (path): null | string => this.notes.get(path) ?? null,
      save: (pending): void => {
        this.saved = pending;
      },
      transcribe: (): Promise<string> => this.transcribe(),
      writeNote: (path, text): void => {
        this.notes.set(path, text);
      }
    };
  }

  public transcribe: () => Promise<string> = () => Promise.resolve(' said\r\n');
}

describe('insertTranscript', () => {
  it('writes the text above the link, leaving one blank line on each side', () => {
    expect(insertTranscript(SECTION, 'abc.ogg', 'said')).toBe('# day\n\n**11:59**\n\nsaid\n\n[voice.ogg](<./files/abc.ogg>)\n');
    expect(insertTranscript('## d\n\n\n\n[v](<abc.ogg>)\n\nnext', 'abc.ogg', 'said')).toBe('## d\n\nsaid\n\n[v](<abc.ogg>)\n\nnext');
    expect(insertTranscript('![[abc.ogg]]', 'abc.ogg', 'said')).toBe('said\n\n![[abc.ogg]]');
  });

  it('writes the text before a link that shares its line', () => {
    expect(insertTranscript('- 11:59: ![v](<abc.ogg>)\n', 'abc.ogg', 'said')).toBe('- 11:59: said ![v](<abc.ogg>)\n');
    expect(insertTranscript('- [a](b) ![[abc.ogg]]', 'abc.ogg', 'said')).toBe('- [a](b) said ![[abc.ogg]]');
  });

  it('leaves a link alone whose folder has a bracket in its name', () => {
    expect(insertTranscript('[v](<./[tg]/abc.ogg>)', 'abc.ogg', 'said')).toBe('said\n\n[v](<./[tg]/abc.ogg>)');
  });

  it('says when the note does not link the audio', () => {
    expect(insertTranscript('gone', 'abc.ogg', 'said')).toBeNull();
  });
});

describe('TranscriptionQueue', () => {
  it('writes the text and empties the queue, logging no text', async () => {
    const fake = new Fake();
    const queue = new TranscriptionQueue([], fake.context);
    queue.add([]);
    queue.add([VOICE]);
    expect(fake.saved).toEqual([{ ...VOICE, attempts: 0, nextAttemptAt: 0 }]);
    await queue.drain();
    expect(fake.notes.get(NOTE)).toContain('\n\nsaid\n\n[voice.ogg]');
    expect(fake.saved).toEqual([]);
    expect(fake.logged).toEqual(['transcription: abc.ogg in day.md: written, 0 s']);
  });

  it('keeps what was written to the note while the command ran, and a voice added meanwhile', async () => {
    const fake = new Fake();
    const queue = new TranscriptionQueue([], fake.context);
    queue.add([VOICE]);
    fake.transcribe = (): Promise<string> => {
      fake.transcribe = (): Promise<string> => Promise.resolve('second');
      fake.notes.set(NOTE, `${SECTION}\ntyped\n\n[voice.ogg](<./files/def.ogg>)\n`);
      queue.add([{ ...VOICE, audioPath: '/vault/files/def.ogg' }]);
      return Promise.resolve('first');
    };
    await Promise.all([queue.drain(), queue.drain()]);
    expect(fake.notes.get(NOTE)).toBe('# day\n\n**11:59**\n\nfirst\n\n[voice.ogg](<./files/abc.ogg>)\n\ntyped\n\nsecond\n\n[voice.ogg](<./files/def.ogg>)\n');
  });

  it('tries a failed voice again later, and gives up after five attempts', async () => {
    const fake = new Fake();
    fake.transcribe = (): Promise<string> => Promise.reject(new Error('no model'));
    const queue = new TranscriptionQueue([{ ...VOICE, attempts: 0, nextAttemptAt: 0 }], fake.context);
    await queue.drain();
    expect(fake.saved).toEqual([{ ...VOICE, attempts: 1, nextAttemptAt: MINUTE }]);
    await queue.drain();
    expect(fake.logged).toEqual(['transcription: abc.ogg in day.md: failed, next try in 1 min - no model']);
    for (let attempt = 0; attempt < 4; attempt++) {
      fake.now += 360 * MINUTE;
      await queue.drain();
    }
    expect(fake.saved).toEqual([]);
    expect(fake.logged.at(-1)).toBe('transcription: abc.ogg in day.md: failed, given up after 5 attempts - no model');
    expect(fake.notes.get(NOTE)).toBe(SECTION);
  });

  it('drops a voice with no speech, no audio or no link', async () => {
    const fake = new Fake();
    const queue = new TranscriptionQueue([], fake.context);
    fake.transcribe = (): Promise<string> => Promise.resolve('\n');
    queue.add([VOICE]);
    await queue.drain();
    fake.hasAudio = false;
    queue.add([VOICE]);
    await queue.drain();
    fake.hasAudio = true;
    fake.transcribe = (): Promise<string> => Promise.resolve('said');
    fake.notes.delete(NOTE);
    queue.add([VOICE]);
    await queue.drain();
    expect(fake.logged.map((line) => line.replace('transcription: abc.ogg in day.md: ', ''))).toEqual([
      'no speech found, 0 s',
      'the audio is gone, dropped',
      'the note no longer links the audio, so the text was not written'
    ]);
    expect(fake.saved).toEqual([]);
  });
});

describe('parsePendingVoices', () => {
  it('reads the saved queue and drops what is malformed', () => {
    const voice = { ...VOICE, attempts: 1, nextAttemptAt: 5 };
    expect(parsePendingVoices([voice, null, { ...voice, attempts: 'x' }])).toEqual([voice]);
    expect(parsePendingVoices({})).toEqual([]);
  });
});
