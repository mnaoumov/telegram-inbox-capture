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
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import {
  dirname,
  join
} from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it
} from 'vitest';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.ts');
const TOKEN = '123456:FAKE-bot-token';
const OWNER = 4242;
const SECONDS = 1000;

interface Received {
  readonly body: Record<string, unknown>;
  readonly url: string;
}

interface Run {
  readonly status: null | number;
  readonly stderr: string;
  readonly stdout: string;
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
  it('refuses a missing or invalid configuration', async () => {
    const missing = await runCli(['--config', join(directory, 'nope.json')]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('cannot read the configuration');
    writeFileSync(join(directory, 'bad.json'), '{"inboxDirectory": "x"}');
    const invalid = await runCli(['--config', join(directory, 'bad.json')]);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain('allowedUserIds is required');
  });

  it('prints its usage', async () => {
    const run = await runCli(['--help']);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('--config <path>');
  });
});

function message(id: number, date: number, fields: Record<string, unknown>): Record<string, unknown> {
  return { chat: { id: OWNER, type: 'private' }, date, from: { id: OWNER, is_bot: false }, message_id: id, ...fields };
}

async function runCli(extraArguments: readonly string[] = []): Promise<Run> {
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
        stateDirectory: 'state'
      })
    );
  }
  const child = spawn(process.execPath, [CLI, '--once', ...extraArguments], {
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
