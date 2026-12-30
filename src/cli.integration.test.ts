/**
 * @file
 *
 * Integration test: runs the real service with `--once` through a real `node` process against a fake Bot API on
 * 127.0.0.1, with a temporary configuration, inbox, token and state folder. Nothing reaches Telegram.
 */

import type {
  IncomingMessage,
  Server,
  ServerResponse
} from 'node:http';
import type { AddressInfo } from 'node:net';

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import {
  dirname,
  join
} from 'node:path';
import {
  env,
  platform
} from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it
} from 'vitest';

import { hasTakenLock } from './lock.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.ts');
const TOKEN = '123456:FAKE-bot-token';
const OWNER = 4242;
const SECONDS = 1000;
const DAY = 86_400_000;

interface Received {
  readonly body: Record<string, unknown>;
  readonly url: string;
}

interface Run {
  readonly status: null | number;
  readonly stderr: string;
  readonly stdout: string;
}

interface RunOptions {
  /**
   * More command-line arguments.
   */
  readonly arguments?: readonly string[];
  /**
   * The node executable to start.
   */
  readonly node?: string;
  /**
   * More settings for the configuration file.
   */
  readonly settings?: Readonly<Record<string, unknown>>;
}

interface SavedState {
  readonly offset: number;
}

let directory = '';
let server: Server;
let received: Received[] = [];
let updates: unknown[] = [];
let updatesStatus = 200;

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'telegram-inbox-capture-'));
  writeFileSync(join(directory, 'bot-token'), `${TOKEN}\n`);
  received = [];
  updates = [];
  updatesStatus = 200;
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const url = request.url ?? '';
      if (url.startsWith('/file/')) {
        received.push({ body: {}, url });
        response.writeHead(200, { 'content-type': 'application/octet-stream' });
        response.end(Buffer.from('PDFBYTES'));
        return;
      }
      const body = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
      received.push({ body, url });
      const method = url.slice(url.lastIndexOf('/') + 1);
      let reply: unknown = { ok: true, result: true };
      let status = 200;
      if (method === 'getUpdates') {
        status = updatesStatus;
        reply = status === 200 ? { ok: true, result: updates } : { description: `Unauthorized ${TOKEN}`, ok: false };
      } else if (method === 'getFile') {
        reply = { ok: true, result: { file_id: body['file_id'], file_path: 'documents/file_7.pdf', file_size: 8 } };
      }
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  rmSync(directory, { force: true, recursive: true });
});

// Each case starts node one to three times, which takes seconds on a machine busy with bulk work.
describe('cli.ts', { timeout: 60_000 }, () => {
  it('writes a text and a document into the inbox, saves the offset, and deletes both messages', async () => {
    const now = Math.floor(Date.now() / SECONDS);
    updates = [
      { message: message(1, now, { entities: [{ length: 5, offset: 0, type: 'bold' }], text: 'hello world' }), update_id: 10 },
      { message: message(2, now, { caption: 'scan', document: { file_id: 'doc', file_name: 'Scan.pdf', file_size: 8 } }), update_id: 11 },
      { message: { ...message(3, now, { text: 'spam' }), from: { id: 999, is_bot: false } }, update_id: 12 }
    ];
    const run = await runCli();
    expect(run.status).toBe(0);
    const note = readFileSync(join(directory, 'inbox', 'Telegram.md'), 'utf-8');
    expect(note).toMatch(/^# Telegram\n\n\n## \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\n\n\*\*hello\*\* world\n\n\n\n\n\*\*\*\n\n## /u);
    const saved = readdirSync(join(directory, 'inbox', 'files'));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^[a-z0-9]{12}\.pdf$/u);
    expect(note).toContain(`scan\n\n[Scan.pdf](<./files/${saved[0] ?? ''}>)\n`);
    expect(note).not.toContain('spam');
    expect(readFileSync(join(directory, 'inbox', 'files', saved[0] ?? ''), 'utf-8')).toBe('PDFBYTES');
    const deletes = received.filter((entry) => entry.url.endsWith('/deleteMessage')).map((entry) => entry.body['message_id']);
    expect(deletes).toEqual([1, 2]);
    const state = JSON.parse(readFileSync(join(directory, 'state', 'state.json'), 'utf-8')) as SavedState;
    expect(state.offset).toBe(13);
    expect(existsSync(join(directory, 'state', 'capture.lock'))).toBe(false);
  });

  it('writes a message with a route prefix into the day note, and still captures when the template is missing', async () => {
    const now = Math.floor(Date.now() / SECONDS);
    updates = [
      { message: message(1, now, { text: 'Дн первая мысль' }), update_id: 10 },
      { message: message(2, now, { caption: 'd вид', photo: [{ file_id: 'p', file_size: 8 }] }), update_id: 11 },
      { message: message(3, now, { text: 'plain' }), update_id: 12 }
    ];
    const run = await runCli({
      settings: {
        routes: [{
          filesDirectory: 'files/{{date:YYYY}}',
          heading: '## Raw',
          note: 'diary/{{date:YYYY}}/day.md',
          noteTemplateFile: 'missing.md',
          prefixes: ['дн', 'd']
        }]
      }
    });
    expect(run.status).toBe(0);
    const year = String(new Date(now * SECONDS).getFullYear());
    const note = readFileSync(join(directory, 'diary', year, 'day.md'), 'utf-8');
    expect(note).toMatch(/^# day\n\n## Raw\n\n\*\*\d\d:\d\d\*\*\n\nпервая мысль\n\n\*\*\d\d:\d\d\*\*\n\nвид\n\n\[photo\.jpg\]/u);
    expect(readdirSync(join(directory, 'diary', year, 'files', year))).toHaveLength(1);
    const inbox = readFileSync(join(directory, 'inbox', 'Telegram.md'), 'utf-8');
    expect(inbox).toContain('plain');
    expect(inbox).not.toContain('мысль');
    const log = readFileSync(join(directory, 'state', 'capture.log'), 'utf-8');
    expect(log).toContain('cannot read the note template');
    expect(log).not.toContain('мысль');
  });

  it('writes the text of a voice message above its audio, and keeps a failed one for later', async () => {
    const now = Math.floor(Date.now() / SECONDS);
    writeFileSync(join(directory, 'good.mjs'), 'import { readFileSync } from "node:fs"; process.stdout.write("сказано " + readFileSync(process.argv[2], "utf-8"));');
    writeFileSync(join(directory, 'bad.mjs'), 'console.log("тайна"); console.error("тайна"); process.exitCode = 3;');
    updates = [
      { message: message(1, now, { text: 'дн' }), update_id: 10 },
      { message: message(2, now, { voice: { file_id: 'v', file_size: 8 } }), update_id: 11 }
    ];
    const routes = [{ heading: '## Raw', note: 'day.md', prefixes: ['дн'], voiceWindowMinutes: 10 }];
    const good = await runCli({ settings: { routes, transcription: { command: [process.execPath, join(directory, 'good.mjs')] } } });
    expect(good.status).toBe(0);
    const note = readFileSync(join(directory, 'day.md'), 'utf-8');
    expect(note).toMatch(/^# day\n\n## Raw\n\n\*\*\d\d:\d\d\*\*\n\nсказано PDFBYTES\n\n\[voice\.ogg\]\(<\.\/telegram-files\/[a-z0-9]{12}\.ogg>\)\n$/u);
    const queuePath = join(directory, 'state', 'transcriptions.json');
    expect(readFileSync(queuePath, 'utf-8')).toBe('[]\n');
    expect(existsSync(join(directory, 'inbox', 'Telegram.md'))).toBe(false);

    rmSync(join(directory, 'config.json'));
    updates = [{ message: message(3, now, { voice: { file_id: 'v', file_size: 8 } }), update_id: 12 }];
    const bad = await runCli({ settings: { routes, transcription: { command: [process.execPath, join(directory, 'bad.mjs')] } } });
    expect(bad.status).toBe(0);
    expect(readFileSync(join(directory, 'inbox', 'Telegram.md'), 'utf-8')).toContain('[voice.ogg]');
    expect(JSON.parse(readFileSync(queuePath, 'utf-8'))).toMatchObject([{ attempts: 1 }]);
    const log = readFileSync(join(directory, 'state', 'capture.log'), 'utf-8');
    expect(log).toContain('failed, next try in 1 min - the command failed (3)');
    expect(log).not.toMatch(/тайна|сказано/u);
  });

  it('asks from the saved offset next time and logs a gap', async () => {
    await runCli();
    updates = [{ message: message(4, Math.floor(Date.now() / SECONDS), { text: 'late' }), update_id: 20 }];
    writeFileSync(join(directory, 'state', 'state.json'), '{"offset": 15}\n');
    await runCli();
    const lastPoll = received.findLast((entry) => entry.url.endsWith('/getUpdates'));
    expect(lastPoll?.body).toMatchObject({ allowed_updates: ['message'], offset: 15, timeout: 0 });
    expect(readFileSync(join(directory, 'state', 'capture.log'), 'utf-8')).toContain('gap: updates 15 to 19 were never delivered');
  });

  it('refuses to start without the token, and never prints a token Telegram refuses', async () => {
    rmSync(join(directory, 'bot-token'));
    const missing = await runCli();
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('does not start without it');
    writeFileSync(join(directory, 'bot-token'), `${TOKEN}\n`);
    updatesStatus = 401;
    const refused = await runCli();
    expect(refused.status).toBe(2);
    const everything = `${refused.stdout}${refused.stderr}${readFileSync(join(directory, 'state', 'capture.log'), 'utf-8')}`;
    expect(everything).toContain('Unauthorized <token>');
    expect(everything).not.toContain(TOKEN);
  });

  it('leaves the work to a live instance holding the lock', async () => {
    mkdirSync(join(directory, 'state'));
    writeFileSync(join(directory, 'state', 'capture.lock'), String(process.pid));
    const run = await runCli();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('another instance holds the lock');
    expect(received).toHaveLength(0);
  });

  it('leaves the work to a live instance that took the lock itself', async () => {
    const lockPath = join(directory, 'state', 'capture.lock');
    mkdirSync(join(directory, 'state'));
    expect(hasTakenLock(lockPath)).toBe(true);
    const run = await runCli();
    expect(run.stdout).toContain('another instance holds the lock');
    expect(received).toHaveLength(0);
  });

  it.runIf(platform === 'win32')('knows a live instance however its own executable is spelled', async () => {
    mkdirSync(join(directory, 'state'));
    writeFileSync(join(directory, 'state', 'capture.lock'), String(process.pid));
    const run = await runCli({ node: process.execPath.replace(/\.exe$/iu, '.EXE') });
    expect(run.stdout).toContain('another instance holds the lock');
    expect(received).toHaveLength(0);
  });

  it.runIf(platform === 'win32')('takes over a lock whose pid went to a process that started later', async () => {
    const lockPath = join(directory, 'state', 'capture.lock');
    const yesterday = new Date(Date.now() - DAY);
    mkdirSync(join(directory, 'state'));
    writeFileSync(lockPath, String(process.pid));
    utimesSync(lockPath, yesterday, yesterday);
    const run = await runCli();
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('another instance holds the lock');
    expect(received).toHaveLength(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it.runIf(platform === 'linux' || platform === 'darwin')('takes over a lock whose pid went to another process after a reboot', async () => {
    const lockPath = join(directory, 'state', 'capture.lock');
    mkdirSync(join(directory, 'state'));
    writeFileSync(lockPath, `${String(process.pid)}\nthe stamp of an earlier boot`);
    const run = await runCli();
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('another instance holds the lock');
    expect(received).toHaveLength(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('refuses a missing or invalid configuration', async () => {
    const missing = await runCli({ arguments: ['--config', join(directory, 'nope.json')] });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('cannot read the configuration');
    writeFileSync(join(directory, 'bad.json'), '{"inboxDirectory": "x"}');
    const invalid = await runCli({ arguments: ['--config', join(directory, 'bad.json')] });
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('allowedUserIds is required');
  });

  it('prints its usage', async () => {
    const run = await runCli({ arguments: ['--help'] });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('--config <path>');
  });
});

function message(id: number, date: number, fields: Record<string, unknown>): Record<string, unknown> {
  return { chat: { id: OWNER, type: 'private' }, date, from: { id: OWNER, is_bot: false }, message_id: id, ...fields };
}

async function runCli(options: RunOptions = {}): Promise<Run> {
  const { port } = server.address() as AddressInfo;
  const configPath = join(directory, 'config.json');
  if (!existsSync(configPath)) {
    writeFileSync(
      configPath,
      JSON.stringify({
        allowedUserIds: [OWNER],
        apiBase: `http://127.0.0.1:${String(port)}`,
        filesDirectory: 'files',
        inboxDirectory: 'inbox',
        stateDirectory: 'state',
        ...options.settings
      })
    );
  }
  const child = spawn(options.node ?? process.execPath, [CLI, '--once', ...(options.arguments ?? [])], {
    env: { ...env, TELEGRAM_INBOX_CAPTURE_CONFIG: configPath },
    windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf-8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf-8');
  });
  const status = await new Promise<null | number>((resolve) => {
    child.on('close', resolve);
  });
  return { status, stderr, stdout };
}
