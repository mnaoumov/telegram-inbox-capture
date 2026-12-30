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

import type {
  ProcessIdentity,
  ProcessLookup
} from './lock.ts';

import {
  hasTakenLock,
  readProcessIdentity,
  readStartStamp,
  releaseLock
} from './lock.ts';

const HAS_START_STAMP = platform === 'linux' || platform === 'darwin';
const OWN_NAME = basename(execPath, '.exe');
/**
 * Above the highest pid that Linux and macOS give.
 */
const UNUSED_PID = 99_999_999;
const WRITTEN_AT = Date.parse('2026-01-02T03:04:05Z');
const HOUR = 3_600_000;
const STAMP = 'boot-1 1502';

let directory = '';
let lockPath = '';

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'telegram-inbox-capture-lock-'));
  lockPath = join(directory, 'capture.lock');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { force: true, recursive: true });
});

describe('hasTakenLock', () => {
  it('writes its own pid into a free lock without looking up who has it', () => {
    const readIdentity = vi.fn(() => null);
    expect(hasTakenLock(lockPath, { readIdentity, readStartStamp: () => null })).toBe(true);
    expect(readFileSync(lockPath, 'utf-8')).toBe(String(pid));
    expect(readIdentity).not.toHaveBeenCalled();
  });

  it('writes its own start stamp under its pid where the system tells one', () => {
    const stamps = new Map([[pid, STAMP]]);
    expect(hasTakenLock(lockPath, stampLookup((processId) => stamps.get(processId) ?? null))).toBe(true);
    expect(readFileSync(lockPath, 'utf-8')).toBe(`${String(pid)}\n${STAMP}`);
  });

  it.each<[string, string, null | string]>([
    ['has the start stamp of the lock', STAMP, STAMP],
    ['does not tell its start stamp', STAMP, null],
    ['took the lock without a start stamp', '', STAMP]
  ])('leaves the lock to an owner that %s', (_case, written, current) => {
    writeLock(ppid, written);
    expect(hasTakenLock(lockPath, stampLookup(() => current))).toBe(false);
  });

  it.each<[string, string]>([
    ['after a reboot', 'boot-2 1502'],
    ['during the same boot', 'boot-1 9000']
  ])('takes the lock over when its pid went to another process %s', (_case, current) => {
    writeLock(ppid, STAMP);
    expect(hasTakenLock(lockPath, stampLookup(() => current))).toBe(true);
    expect(readFileSync(lockPath, 'utf-8')).toBe(`${String(pid)}\n${current}`);
  });

  it.each<[string, null | ProcessIdentity]>([
    ['started before the lock was written', { name: OWN_NAME, startedAt: WRITTEN_AT - HOUR }],
    ['started a moment after it, by a corrected clock', { name: OWN_NAME, startedAt: WRITTEN_AT + 1000 }],
    ['has a name in another case', { name: OWN_NAME.toUpperCase(), startedAt: WRITTEN_AT }],
    ['does not tell its start time', { name: OWN_NAME, startedAt: null }],
    ['cannot be looked up', null]
  ])('leaves the lock to an owner that %s', (_case, identity) => {
    writeLock(ppid);
    expect(hasTakenLock(lockPath, identityLookup(() => identity))).toBe(false);
    expect(readFileSync(lockPath, 'utf-8')).toBe(String(ppid));
  });

  it.each<[string, ProcessIdentity]>([
    ['started after the lock was written', { name: OWN_NAME, startedAt: WRITTEN_AT + HOUR }],
    ['is another program', { name: 'notepad', startedAt: null }]
  ])('takes the lock over when the process with its pid %s', (_case, identity) => {
    writeLock(ppid);
    expect(hasTakenLock(lockPath, identityLookup(() => identity))).toBe(true);
    expect(readFileSync(lockPath, 'utf-8')).toBe(String(pid));
  });

  it('takes over a lock left by an earlier process with its own pid', () => {
    writeLock(pid);
    expect(hasTakenLock(lockPath, identityLookup(() => null))).toBe(true);
  });

  it('takes over a lock without a usable pid', () => {
    writeFileSync(lockPath, 'torn');
    expect(hasTakenLock(lockPath, identityLookup(() => null))).toBe(true);
  });

  it('leaves a stale lock that another instance took over during the lookup', () => {
    writeLock(ppid);
    const lookup = identityLookup(() => {
      writeFileSync(lockPath, '12345');
      return { name: 'notepad', startedAt: null };
    });
    const isTaken = hasTakenLock(lockPath, lookup);
    expect(isTaken).toBe(false);
    expect(readFileSync(lockPath, 'utf-8')).toBe('12345');
  });
});

describe('releaseLock', () => {
  it('removes its own lock and no other', () => {
    writeLock(ppid);
    releaseLock(lockPath);
    expect(existsSync(lockPath)).toBe(true);
    writeLock(pid, STAMP);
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

describe('readStartStamp', () => {
  it.runIf(HAS_START_STAMP)('tells the same of a process each time, and something else of another one', () => {
    const stamp = readStartStamp(pid);
    expect(stamp).toMatch(/\d/u);
    expect(readStartStamp(pid)).toBe(stamp);
    expect(readStartStamp(1)).not.toBe(stamp);
  });

  it.runIf(platform === 'linux')('tells the boots apart, because a start tick is counted anew from each', () => {
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    expect(readStartStamp(pid)).toContain(bootId);
  });

  it.runIf(HAS_START_STAMP)('does not depend on the time zone or the language', () => {
    const stamp = readStartStamp(pid);
    vi.stubEnv('TZ', 'Asia/Tokyo');
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
    expect(readStartStamp(pid)).toBe(stamp);
  });

  it.runIf(HAS_START_STAMP)('reads a process whose name holds spaces and parentheses', () => {
    const stamp = readStartStamp(pid);
    const { title } = process;
    process.title = 'a) b (c';
    try {
      expect(readStartStamp(pid)).toBe(stamp);
    } finally {
      process.title = title;
    }
  });

  it.runIf(HAS_START_STAMP)('tells nothing of a pid that no process has', () => {
    expect(readStartStamp(UNUSED_PID)).toBeNull();
  });

  it.skipIf(HAS_START_STAMP)('tells nothing on another system', () => {
    expect(readStartStamp(pid)).toBeNull();
  });
});

function identityLookup(readIdentity: ProcessLookup['readIdentity']): ProcessLookup {
  return { readIdentity, readStartStamp: () => null };
}

function stampLookup(read: ProcessLookup['readStartStamp']): ProcessLookup {
  return { readIdentity: () => null, readStartStamp: read };
}

function writeLock(owner: number, startStamp = ''): void {
  const writtenAt = new Date(WRITTEN_AT);
  writeFileSync(lockPath, startStamp === '' ? String(owner) : `${String(owner)}\n${startStamp}`);
  utimesSync(lockPath, writtenAt, writtenAt);
}
