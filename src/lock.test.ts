import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  basename,
  join
} from 'node:path';
import {
  execPath,
  pid,
  platform,
  ppid
} from 'node:process';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';

import type { ProcessIdentity } from './lock.ts';

import {
  hasTakenLock,
  readProcessIdentity,
  releaseLock
} from './lock.ts';

const OWN_NAME = basename(execPath, '.exe');
const WRITTEN_AT = Date.parse('2026-01-02T03:04:05Z');
const HOUR = 3_600_000;

let directory = '';
let lockPath = '';

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'telegram-inbox-capture-lock-'));
  lockPath = join(directory, 'capture.lock');
});

afterEach(() => {
  rmSync(directory, { force: true, recursive: true });
});

describe('hasTakenLock', () => {
  it('writes its own pid into a free lock without looking anything up', () => {
    const readIdentity = vi.fn(() => null);
    expect(hasTakenLock(lockPath, readIdentity)).toBe(true);
    expect(readFileSync(lockPath, 'utf-8')).toBe(String(pid));
    expect(readIdentity).not.toHaveBeenCalled();
  });

  it.each<[string, null | ProcessIdentity]>([
    ['started before the lock was written', { name: OWN_NAME, startedAt: WRITTEN_AT - HOUR }],
    ['started a moment after it, by a corrected clock', { name: OWN_NAME, startedAt: WRITTEN_AT + 1000 }],
    ['has a name in another case', { name: OWN_NAME.toUpperCase(), startedAt: WRITTEN_AT }],
    ['does not tell its start time', { name: OWN_NAME, startedAt: null }],
    ['cannot be looked up', null]
  ])('leaves the lock to an owner that %s', (_case, identity) => {
    writeLock(ppid);
    expect(hasTakenLock(lockPath, () => identity)).toBe(false);
    expect(readFileSync(lockPath, 'utf-8')).toBe(String(ppid));
  });

  it.each<[string, ProcessIdentity]>([
    ['started after the lock was written', { name: OWN_NAME, startedAt: WRITTEN_AT + HOUR }],
    ['is another program', { name: 'notepad', startedAt: null }]
  ])('takes the lock over when the process with its pid %s', (_case, identity) => {
    writeLock(ppid);
    expect(hasTakenLock(lockPath, () => identity)).toBe(true);
    expect(readFileSync(lockPath, 'utf-8')).toBe(String(pid));
  });

  it('takes over a lock left by an earlier process with its own pid', () => {
    writeLock(pid);
    expect(hasTakenLock(lockPath, () => null)).toBe(true);
  });

  it('takes over a lock without a usable pid', () => {
    writeFileSync(lockPath, 'torn');
    expect(hasTakenLock(lockPath, () => null)).toBe(true);
  });

  it('leaves a stale lock that another instance took over during the lookup', () => {
    writeLock(ppid);
    const isTaken = hasTakenLock(lockPath, () => {
      writeFileSync(lockPath, '12345');
      return { name: 'notepad', startedAt: null };
    });
    expect(isTaken).toBe(false);
    expect(readFileSync(lockPath, 'utf-8')).toBe('12345');
  });
});

describe('releaseLock', () => {
  it('removes its own lock and no other', () => {
    writeLock(ppid);
    releaseLock(lockPath);
    expect(existsSync(lockPath)).toBe(true);
    writeLock(pid);
    releaseLock(lockPath);
    expect(existsSync(lockPath)).toBe(false);
  });
});

// It starts PowerShell, which takes seconds on a busy machine.
describe('readProcessIdentity', { timeout: 60_000 }, () => {
  it.runIf(platform === 'win32')('reads the name and the start time of a running process', () => {
    const identity = readProcessIdentity(pid);
    expect(identity?.name?.toLowerCase()).toBe(OWN_NAME.toLowerCase());
    expect(Math.abs((identity?.startedAt ?? 0) - performance.timeOrigin)).toBeLessThan(HOUR);
  });

  it.skipIf(platform === 'win32')('tells nothing on another system', () => {
    expect(readProcessIdentity(pid)).toBeNull();
  });
});

function writeLock(owner: number): void {
  const writtenAt = new Date(WRITTEN_AT);
  writeFileSync(lockPath, String(owner));
  utimesSync(lockPath, writtenAt, writtenAt);
}
