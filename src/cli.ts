/**
 * @file
 *
 * The service. It long-polls the Bot API and writes each message an allowed user sends the bot into the inbox note,
 * its files into the files folder, then deletes the message from the chat, so an empty chat means everything landed.
 *
 * Usage: `node src/cli.ts [--config <path>] [--once]`. `--once` runs one `getUpdates` round with no wait and exits, for
 * tests and a manual check; without it the service polls until it is stopped.
 *
 * 1. The settings come from the configuration file (`src/config.ts`). The bot token is read from its own file, and the
 *    service refuses to start without it. The token is never printed: every log line goes through `redact`.
 * 2. Only the user ids on the allow-list may write, in a private chat with the bot. Everything else is skipped, left in
 *    the chat, and logged.
 * 3. One instance at a time: a lock file in the state folder, taken over only from a dead pid. The offset lives in
 *    `state.json` there, beside `capture.log`.
 * 4. Per update: files first, then the section in one append, then the saved offset, then the delete. A crash between
 *    the append and the saved offset writes the section twice on the next start; nothing is ever lost that way.
 * 5. With a `transcription` command configured, each saved voice message then waits in `transcriptions.json`, and its
 *    text is written above its link while the polling goes on. `--once` waits for it before it exits.
 *
 * Exit 0 after `--once`, or when another instance holds the lock; 1 on a failure `--once` could not get past; 2 on a
 * configuration error (no configuration, no token, a token Telegram refuses).
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { homedir } from 'node:os';
import {
  dirname,
  join,
  resolve
} from 'node:path';
import {
  env,
  exit,
  kill,
  pid,
  platform
} from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import type {
  CaptureApi,
  CaptureFileSystem,
  CaptureRouting,
  DeleteTarget,
  RemoteFile,
  TelegramUpdate
} from './capture.ts';
import type {
  CaptureConfig,
  TranscriptionConfig
} from './config.ts';
import type { PendingVoice } from './transcription.ts';

import {
  describeGap,
  makeRandomId,
  parseUpdates,
  processUpdate
} from './capture.ts';
import {
  APP_NAME,
  ConfigError,
  defaultConfigPath,
  parseConfig
} from './config.ts';
import { redact } from './redact.ts';
import {
  parsePendingVoices,
  TranscriptionQueue
} from './transcription.ts';

const FAILURE_EXIT_CODE = 1;
const CONFIG_EXIT_CODE = 2;
const POLL_TIMEOUT_SECONDS = 50;
const REQUEST_SLACK_MILLISECONDS = 15_000;
const DOWNLOAD_TIMEOUT_MILLISECONDS = 120_000;
const CONFLICT_WAIT_MILLISECONDS = 30_000;
const MAX_BACKOFF_MILLISECONDS = 60_000;
const FIRST_BACKOFF_MILLISECONDS = 2000;
const REPEAT_LOG_MILLISECONDS = 1_800_000;
const LOG_ROTATE_BYTES = 1_048_576;
const MILLISECONDS_PER_SECOND = 1000;
const MILLISECONDS_PER_MINUTE = 60_000;
const MAX_TRANSCRIPT_BYTES = 10_485_760;
const JSON_INDENT = 2;
const LOCK_ATTEMPTS = 2;
const BACKOFF_GROWTH = 2;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY_REQUESTS = 429;

const USAGE = `Usage: node src/cli.ts [--config <path>] [--once]

  --config <path>  The configuration file. Default: $TELEGRAM_INBOX_CAPTURE_CONFIG, else
                   ~/.config/${APP_NAME}/config.json (under $XDG_CONFIG_HOME when it is set).
  --once           Poll once without waiting, capture what is there, and exit.
  --help           Show this text.`;

interface SavedState {
  readonly offset: null | number;
}

class ApiError extends Error {
  public readonly retryAfterSeconds: null | number;
  public readonly status: number;

  public constructor(message: string, status: number, retryAfterSeconds: null | number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * What the poll loop carries from one round to the next: the next offset to ask for, how long to back off, and the
 * last error logged, so a repeated one is logged again only every half hour.
 */
class LoopState {
  public backoff = FIRST_BACKOFF_MILLISECONDS;
  public lastError = '';
  public lastErrorAt = 0;
  public offset: null | number = null;
}

const { values } = parseArgs({
  options: {
    config: { type: 'string' },
    help: { default: false, type: 'boolean' },
    once: { default: false, type: 'boolean' }
  }
});
if (values.help) {
  console.log(USAGE);
  exit(0);
}
const isOnce = values.once;
let token = '';

const config = loadConfig(values.config);
const statePath = join(config.stateDirectory, 'state.json');
const transcriptionsPath = join(config.stateDirectory, 'transcriptions.json');
const logPath = join(config.stateDirectory, 'capture.log');
const lockPath = join(config.stateDirectory, 'capture.lock');

mkdirSync(config.stateDirectory, { recursive: true });
token = readSetting(config.botTokenFile, 'bot token');

if (!hasTakenLock()) {
  console.log(`${APP_NAME}: another instance holds the lock; nothing to do.`);
  exit(0);
}
process.on('exit', releaseLock);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
  process.on(signal, () => {
    exit(0);
  });
}

const api: CaptureApi = {
  deleteMessage: async (chatId, messageId) => {
    await callApi('deleteMessage', { chat_id: chatId, message_id: messageId }, REQUEST_SLACK_MILLISECONDS);
  },
  downloadFile: async (filePath) => {
    const response = await fetch(`${config.apiBase}/file/bot${token}/${filePath}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MILLISECONDS) });
    if (!response.ok) {
      throw new ApiError(`download failed: HTTP ${String(response.status)}`, response.status, null);
    }
    return new Uint8Array(await response.arrayBuffer());
  },
  getFile: async (fileId): Promise<RemoteFile> => {
    try {
      const result = await callApi('getFile', { file_id: fileId }, REQUEST_SLACK_MILLISECONDS);
      const record = isRecord(result) ? result : {};
      return {
        filePath: typeof record['file_path'] === 'string' ? record['file_path'] : null,
        fileSize: typeof record['file_size'] === 'number' ? record['file_size'] : null
      };
    } catch (error) {
      // "file is too big" is the 20 MB limit for a file whose size the message did not carry.
      if (error instanceof ApiError && /too big/iu.test(error.message)) {
        return { filePath: null, fileSize: null };
      }
      throw error;
    }
  }
};

const fileSystem = openFileSystem(config.notePath, config.filesDirectory);
const routing: CaptureRouting = {
  albums: new Map(),
  openFileSystem,
  readTemplate: (path) => {
    try {
      return readFileSync(path, 'utf-8');
    } catch (error) {
      // The message matters more than the template: the note is made with a plain title instead.
      log(`cannot read the note template ${path}: ${describe(error)}`);
      return null;
    }
  },
  routes: config.routes,
  voiceWindows: new Map()
};
const transcriptions = config.transcription === null ? null : openTranscriptions(config.transcription);

const loop = new LoopState();
loop.offset = readState().offset;
log(`start${isOnce ? ' (--once)' : ''}, pid ${String(pid)}, offset ${loop.offset === null ? 'none' : String(loop.offset)}`);

for (;;) {
  if (!isOnce) {
    startTranscriptions();
  }
  let updates: TelegramUpdate[];
  try {
    const timeout = isOnce ? 0 : POLL_TIMEOUT_SECONDS;
    const parameters: Record<string, unknown> = { allowed_updates: ['message'], timeout };
    if (loop.offset !== null) {
      parameters['offset'] = loop.offset;
    }
    updates = parseUpdates(await callApi('getUpdates', parameters, timeout * MILLISECONDS_PER_SECOND + REQUEST_SLACK_MILLISECONDS));
  } catch (error) {
    await handleFailure('getUpdates', error);
    continue;
  }
  const first = updates[0];
  if (first !== undefined) {
    const gap = describeGap(loop.offset, first.updateId);
    if (gap !== null) {
      log(gap);
    }
  }
  const isFailed = !await hasCapturedAll(updates);
  if (!isFailed && loop.lastError !== '') {
    log('recovered');
    loop.lastError = '';
    loop.backoff = FIRST_BACKOFF_MILLISECONDS;
  }
  if (!isOnce) {
    continue;
  }

  await transcriptions?.drain();
  exit(isFailed ? FAILURE_EXIT_CODE : 0);
}

async function callApi(method: string, parameters: Record<string, unknown>, timeoutMilliseconds: number): Promise<unknown> {
  const response = await fetch(`${config.apiBase}/bot${token}/${method}`, {
    body: JSON.stringify(parameters),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMilliseconds)
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // A proxy's HTML error page is not JSON; the status still says what happened.
  }
  if (isRecord(payload) && payload['ok'] === true) {
    return payload['result'];
  }
  const description = isRecord(payload) && typeof payload['description'] === 'string' ? payload['description'] : 'no description';
  const extra = isRecord(payload) && isRecord(payload['parameters']) ? payload['parameters'] : {};
  const retryAfter = typeof extra['retry_after'] === 'number' ? extra['retry_after'] : null;
  throw new ApiError(`${method}: HTTP ${String(response.status)}: ${description}`, response.status, retryAfter);
}

async function deleteCaptured(updateId: number, target: DeleteTarget): Promise<void> {
  try {
    await api.deleteMessage(target.chatId, target.messageId);
  } catch (error) {
    log(`update ${String(updateId)}: delete failed, the message stays in the chat - ${describe(error)}`);
  }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) {
    return redact(String(error), token);
  }
  if (error.name === 'TimeoutError') {
    return 'timed out';
  }
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return redact(`${error.message}${cause}`, token);
}

function fail(code: number, text: string): never {
  console.error(text);
  exit(code);
}

async function handleFailure(where: string, error: unknown): Promise<void> {
  const text = `${where}: ${describe(error)}`;
  const status = error instanceof ApiError ? error.status : 0;
  if (status === HTTP_UNAUTHORIZED || status === HTTP_NOT_FOUND) {
    log(`${text} - Telegram refuses the bot token; fix ${config.botTokenFile}`);
    fail(CONFIG_EXIT_CODE, `${APP_NAME}: ${text}`);
  }
  const now = Date.now();
  if (text !== loop.lastError || now - loop.lastErrorAt >= REPEAT_LOG_MILLISECONDS) {
    const hint = status === HTTP_CONFLICT ? ' (another client polls this bot: a second instance, or another tool using the same token)' : '';
    log(`${text}${hint}`);
    loop.lastError = text;
    loop.lastErrorAt = now;
  }
  if (isOnce) {
    fail(FAILURE_EXIT_CODE, `${APP_NAME}: ${text}`);
  }
  let wait = loop.backoff;
  if (status === HTTP_CONFLICT) {
    wait = CONFLICT_WAIT_MILLISECONDS;
  } else if (status === HTTP_TOO_MANY_REQUESTS && error instanceof ApiError && error.retryAfterSeconds !== null) {
    wait = error.retryAfterSeconds * MILLISECONDS_PER_SECOND;
  } else {
    loop.backoff = Math.min(loop.backoff * BACKOFF_GROWTH, MAX_BACKOFF_MILLISECONDS);
  }
  await sleep(wait);
}

/**
 * Captures the updates in order, stopping at the first that fails so the offset never moves past it.
 *
 * @param updates - The updates.
 * @returns Whether every update was captured.
 */
async function hasCapturedAll(updates: readonly TelegramUpdate[]): Promise<boolean> {
  for (const update of updates) {
    try {
      const outcome = await processUpdate(update, {
        allowedUserIds: config.allowedUserIds,
        api,
        fileSystem,
        format: config.format,
        now: () => new Date(),
        randomId: () => makeRandomId(randomBytes),
        routing
      });
      transcriptions?.add(outcome.voices);
      loop.offset = update.updateId + 1;
      saveState({ offset: loop.offset });
      log(outcome.summary);
      if (outcome.deleteTarget !== null) {
        await deleteCaptured(update.updateId, outcome.deleteTarget);
      }
    } catch (error) {
      await handleFailure(`update ${String(update.updateId)}`, error);
      return false;
    }
  }
  return true;
}

function hasTakenLock(): boolean {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      const descriptor = openSync(lockPath, 'wx');
      writeSync(descriptor, String(pid));
      closeSync(descriptor);
      return true;
    } catch {
      const holder = Number(readFileSafely(lockPath).trim());
      if (Number.isSafeInteger(holder) && holder > 0 && isAlive(holder)) {
        return false;
      }
      rmSync(lockPath, { force: true });
    }
  }
  return false;
}

function isAlive(processId: number): boolean {
  try {
    kill(processId, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function loadConfig(explicitPath: string | undefined): CaptureConfig {
  const environment = { env, homeDirectory: homedir(), platform };
  const configPath = explicitPath === undefined ? defaultConfigPath(environment) : resolve(explicitPath);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    fail(CONFIG_EXIT_CODE, `${APP_NAME}: cannot read the configuration ${configPath}: ${reason}\n\n${USAGE}`);
  }
  try {
    return parseConfig(raw, configPath, environment);
  } catch (error) {
    if (error instanceof ConfigError) {
      fail(CONFIG_EXIT_CODE, `${APP_NAME}: ${configPath}: ${error.message}`);
    }
    throw error;
  }
}

function log(line: string): void {
  const text = `${new Date().toISOString()} ${redact(line, token)}`;
  console.log(text);
  try {
    if (existsSync(logPath) && statSync(logPath).size > LOG_ROTATE_BYTES) {
      renameSync(logPath, `${logPath}.1`);
    }
    appendFileSync(logPath, `${text}\n`, 'utf-8');
  } catch {
    // The log is a convenience; capture never stops over it.
  }
}

function openFileSystem(notePath: string, filesDirectory: string): CaptureFileSystem {
  return {
    appendNote: (text): void => {
      // One write of the whole section, flushed, so an editor or a sync tool never sees half of it.
      mkdirSync(dirname(notePath), { recursive: true });
      const descriptor = openSync(notePath, 'a');
      try {
        writeSync(descriptor, Buffer.from(text, 'utf-8'));
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
    },
    fileExists: (name) => existsSync(join(filesDirectory, name)),
    filesDirectory,
    notePath,
    readNote: () => (existsSync(notePath) ? readFileSync(notePath, 'utf-8') : null),
    removeFile: (name): void => {
      rmSync(join(filesDirectory, name), { force: true });
    },
    writeFile: (name, bytes): void => {
      mkdirSync(filesDirectory, { recursive: true });
      // A dot name is hidden from most note apps until the rename, so they never index a half-written file.
      const partial = join(filesDirectory, `.${name}.part`);
      writeFileSync(partial, bytes);
      renameSync(partial, join(filesDirectory, name));
    }
  };
}

function openTranscriptions(settings: TranscriptionConfig): TranscriptionQueue {
  return new TranscriptionQueue(readPendingVoices(), {
    fileExists: existsSync,
    log,
    now: () => new Date(),
    readNote: (path) => (existsSync(path) ? readFileSync(path, 'utf-8') : null),
    save: (pending): void => {
      writeJson(transcriptionsPath, pending);
    },
    transcribe: (audioPath) => transcribe(settings, audioPath),
    writeNote: (path, text): void => {
      // In place, never a rename over the note, so a hard link or an editor holding it keeps the same file.
      const bytes = Buffer.from(text, 'utf-8');
      const descriptor = openSync(path, 'r+');
      const { size } = fstatSync(descriptor);
      try {
        try {
          // What makes the note longer goes first, so a full disk is met while the old text is still whole.
          writeAt(descriptor, bytes, size, bytes.length);
        } catch (error) {
          ftruncateSync(descriptor, size);
          throw error;
        }
        writeAt(descriptor, bytes, 0, Math.min(size, bytes.length));
        ftruncateSync(descriptor, bytes.length);
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
    }
  });
}

function readFileSafely(path: string): string {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return '';
  }
}

function readPendingVoices(): PendingVoice[] {
  try {
    return parsePendingVoices(JSON.parse(readFileSync(transcriptionsPath, 'utf-8')));
  } catch {
    // Nothing is waiting, or a torn file: the audio is in the notes either way.
    return [];
  }
}

function readSetting(path: string, what: string): string {
  const value = readFileSafely(path).trim();
  if (value === '') {
    fail(CONFIG_EXIT_CODE, `${APP_NAME}: cannot read the ${what} from ${path}; the service does not start without it.`);
  }
  return value;
}

function readState(): SavedState {
  try {
    const value: unknown = JSON.parse(readFileSync(statePath, 'utf-8'));
    if (isRecord(value) && typeof value['offset'] === 'number') {
      return { offset: value['offset'] };
    }
  } catch {
    // No state yet, or a torn file: start from what Telegram still holds.
  }
  return { offset: null };
}

function releaseLock(): void {
  if (readFileSafely(lockPath).trim() === String(pid)) {
    rmSync(lockPath, { force: true });
  }
}

function saveState(next: SavedState): void {
  writeJson(statePath, next);
}

function startTranscriptions(): void {
  transcriptions?.drain().catch((error) => {
    log(`transcription: ${describe(error)}`);
  });
}

async function transcribe(settings: TranscriptionConfig, audioPath: string): Promise<string> {
  const [program, ...rest] = settings.command;
  const options = {
    encoding: 'utf-8',
    maxBuffer: MAX_TRANSCRIPT_BYTES,
    // A whole number, or `execFile` refuses to start: 8.2 minutes is 491999.99999999994.
    timeout: Math.ceil(settings.timeoutMinutes * MILLISECONDS_PER_MINUTE),
    windowsHide: true
  } as const;
  return new Promise((resolvePromise, reject) => {
    execFile(program, [...rest, audioPath], options, (error, stdout) => {
      if (error === null) {
        resolvePromise(stdout);
        return;
      }
      // Never the error itself: its message quotes the command's output, which may hold what was said.
      reject(new Error(error.killed === true ? 'the command ran out of time' : `the command failed (${String(error.code ?? 'unknown')})`));
    });
  });
}

/**
 * Writes a part of the bytes at the same place in the file, all of it: one `writeSync` may write less than it is given.
 *
 * @param descriptor - The open file.
 * @param bytes - The whole file's bytes.
 * @param start - Where the part starts.
 * @param end - Where it ends.
 */
function writeAt(descriptor: number, bytes: Uint8Array, start: number, end: number): void {
  let position = start;
  while (position < end) {
    position += writeSync(descriptor, bytes, position, end - position, position);
  }
}

function writeJson(path: string, value: readonly PendingVoice[] | SavedState): void {
  const temporary = `${path}.${String(pid)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, JSON_INDENT)}\n`, 'utf-8');
  renameSync(temporary, path);
}
