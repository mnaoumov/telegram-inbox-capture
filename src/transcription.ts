/**
 * @file
 *
 * Voice transcription: runs the configured command on each saved voice message and writes its text above the audio
 * link, some time after the message itself was captured. A slow or failed command therefore never holds up a capture,
 * and the audio is in the note whatever happens to the text.
 *
 * The command, the file system and the clock are parameters, so the unit tests touch nothing real.
 */

import { basename } from 'node:path';

const MILLISECONDS_PER_SECOND = 1000;
const MILLISECONDS_PER_MINUTE = 60_000;
// eslint-disable-next-line no-magic-numbers -- A list of waits, named as a whole.
const RETRY_MINUTES = [1, 10, 60, 360] as const;
const EXTRA_BLANK_LINES = /\n{3,}$/u;

/**
 * A saved voice message still waiting for its text.
 */
export interface PendingVoice extends SavedVoice {
  /**
   * How many times the command has failed on it.
   */
  readonly attempts: number;
  /**
   * When to try next, in milliseconds since the epoch.
   */
  readonly nextAttemptAt: number;
}

/**
 * A voice message saved beside its note.
 */
export interface SavedVoice {
  /**
   * The audio file's absolute path.
   */
  readonly audioPath: string;
  /**
   * The absolute path of the note that links it.
   */
  readonly notePath: string;
}

/**
 * What {@link TranscriptionQueue} needs.
 */
export interface TranscriptionContext {
  readonly fileExists: (path: string) => boolean;
  /**
   * Writes a log line. No line ever holds the text of a message.
   */
  readonly log: (line: string) => void;
  readonly now: () => Date;
  readonly readNote: (path: string) => null | string;
  /**
   * Keeps the waiting voices over a restart.
   */
  readonly save: (pending: readonly PendingVoice[]) => void;
  /**
   * Gives the text of an audio file, or throws. The error message must not hold any of the text.
   */
  readonly transcribe: (audioPath: string) => Promise<string>;
  readonly writeNote: (path: string, text: string) => void;
}

/**
 * The voices waiting for their text. They are transcribed one at a time, and a failed one is tried again later.
 */
export class TranscriptionQueue {
  private readonly context: TranscriptionContext;
  private pending: readonly PendingVoice[];
  private running: null | Promise<void> = null;

  /**
   * Makes the queue.
   *
   * @param pending - The voices left waiting by the last run.
   * @param context - The command, the file system and the clock.
   */
  public constructor(pending: readonly PendingVoice[], context: TranscriptionContext) {
    this.pending = pending;
    this.context = context;
  }

  /**
   * Adds voices and saves the queue.
   *
   * @param voices - The voices.
   */
  public add(voices: readonly SavedVoice[]): void {
    if (voices.length === 0) {
      return;
    }
    const nextAttemptAt = this.context.now().getTime();
    this.update([...this.pending, ...voices.map((voice) => ({ ...voice, attempts: 0, nextAttemptAt }))]);
  }

  /**
   * Transcribes every voice that is due. A call made while an earlier one is still at work joins that one.
   *
   * @returns A promise that resolves when no voice is due.
   */
  public async drain(): Promise<void> {
    this.running ??= this.drainDue().finally(() => {
      this.running = null;
    });
    await this.running;
  }

  private async drainDue(): Promise<void> {
    for (;;) {
      const now = this.context.now().getTime();
      const voice = this.pending.find((entry) => entry.nextAttemptAt <= now);
      if (voice === undefined) {
        return;
      }
      const next = await this.process(voice);
      const rest = this.pending.filter((entry) => entry !== voice);
      this.update(next === null ? rest : [...rest, next]);
    }
  }

  /**
   * Transcribes one voice.
   *
   * @param voice - The voice.
   * @returns The voice with its next attempt, or `null` when nothing is left to do for it.
   */
  private async process(voice: PendingVoice): Promise<null | PendingVoice> {
    const name = basename(voice.audioPath);
    const log = (line: string): void => {
      this.context.log(`transcription: ${name} in ${basename(voice.notePath)}: ${line}`);
    };
    if (!this.context.fileExists(voice.audioPath)) {
      log('the audio is gone, dropped');
      return null;
    }
    const startedAt = this.context.now().getTime();
    try {
      const output = await this.context.transcribe(voice.audioPath);
      const text = output.replaceAll('\r\n', '\n').trim();
      const seconds = String(Math.round((this.context.now().getTime() - startedAt) / MILLISECONDS_PER_SECOND));
      if (text === '') {
        log(`no speech found, ${seconds} s`);
        return null;
      }
      // Read only now and written at once, because the note may have changed while the command ran.
      const note = insertTranscript(this.context.readNote(voice.notePath) ?? '', name, text);
      if (note === null) {
        log('the note no longer links the audio, so the text was not written');
        return null;
      }
      this.context.writeNote(voice.notePath, note);
      log(`written, ${seconds} s`);
      return null;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const attempts = voice.attempts + 1;
      const minutes = RETRY_MINUTES[voice.attempts];
      if (minutes === undefined) {
        log(`failed, given up after ${String(attempts)} attempts - ${reason}`);
        return null;
      }
      log(`failed, next try in ${String(minutes)} min - ${reason}`);
      return { ...voice, attempts, nextAttemptAt: this.context.now().getTime() + minutes * MILLISECONDS_PER_MINUTE };
    }
  }

  private update(pending: readonly PendingVoice[]): void {
    this.pending = pending;
    this.context.save(pending);
  }
}

/**
 * Puts a transcript above the link to its audio, or right before the link when the link shares its line with other
 * text.
 *
 * @param note - The note.
 * @param savedName - The audio's name on disk, which is random and so names one link.
 * @param text - The transcript.
 * @returns The new note, or `null` when it does not link the audio.
 */
export function insertTranscript(note: string, savedName: string, text: string): null | string {
  const nameAt = note.indexOf(savedName);
  if (nameAt === -1) {
    return null;
  }
  const lineAt = note.lastIndexOf('\n', nameAt) + 1;
  // In `[label](<target>)` the target may hold a `[` of its own, so the search starts from the label's end.
  const labelEndAt = note.lastIndexOf('](', nameAt);
  const searchAt = labelEndAt > lineAt && !note.slice(labelEndAt, nameAt).includes(')') ? labelEndAt : nameAt;
  let linkAt = Math.max(lineAt, note.lastIndexOf('[', searchAt));
  while (linkAt > lineAt && ['!', '['].includes(note.charAt(linkAt - 1))) {
    linkAt--;
  }
  return note.slice(lineAt, linkAt).trim() === ''
    ? `${note.slice(0, lineAt).replace(EXTRA_BLANK_LINES, '\n\n')}${text}\n\n${note.slice(lineAt)}`
    : `${note.slice(0, linkAt)}${text} ${note.slice(linkAt)}`;
}

/**
 * Reads the saved queue.
 *
 * @param value - The parsed JSON.
 * @returns The voices, without any entry that is malformed.
 */
export function parsePendingVoices(value: unknown): PendingVoice[] {
  return Array.isArray(value) ? value.filter((entry) => isPendingVoice(entry)) : [];
}

function isPendingVoice(value: unknown): value is PendingVoice {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Readonly<Record<string, unknown>>;
  return typeof record['audioPath'] === 'string' && typeof record['notePath'] === 'string'
    && typeof record['attempts'] === 'number' && typeof record['nextAttemptAt'] === 'number';
}
