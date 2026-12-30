/**
 * @file
 *
 * One instance at a time: a lock file that holds its owner's pid. A live pid alone does not prove that the owner still
 * runs: Windows soon gives the pid of a process that ended to another program, and any system does so after a reboot.
 *
 * - On Linux and macOS the lock also holds the owner's start stamp, and the process that has the pid now must have the
 *   same one.
 * - On Windows that process must have started before the lock was written, and must run the same executable. Reading a
 *   stamp there would start PowerShell each time the lock is taken.
 */

import { spawnSync } from 'node:child_process';
import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync
} from 'node:fs';
import { basename } from 'node:path';
import {
  env,
  execPath,
  kill,
  pid,
  platform
} from 'node:process';

const LOCK_ATTEMPTS = 2;

/**
 * The pid and the start stamp.
 */
const LOCK_LINES = 2;
const PROBE_TIMEOUT_MILLISECONDS = 30_000;

/**
 * Where `/proc/<pid>/stat` has the start tick, counted from the field after the process name.
 */
const START_TICK_INDEX = 19;

/**
 * How much later than its own lock an owner may seem to have started: the clock can be corrected between the two.
 */
const START_SKEW_MILLISECONDS = 5000;

/**
 * The process that has a pid now. A field is `null` when the system does not tell.
 */
export interface ProcessIdentity {
  /**
   * The name of its executable, without `.exe`.
   */
  readonly name: null | string;

  /**
   * When it started, as epoch milliseconds.
   */
  readonly startedAt: null | number;
}

/**
 * What the system tells about a process that runs.
 */
export interface ProcessLookup {
  /**
   * Finds out which process has a pid now; `null` when that cannot be told.
   */
  readonly readIdentity: (processId: number) => null | ProcessIdentity;

  /**
   * Reads the start stamp of a process; `null` when the system does not tell.
   */
  readonly readStartStamp: (processId: number) => null | string;
}

interface Lock {
  /**
   * The owner's pid as the file has it; a torn file may hold anything.
   */
  readonly owner: string;

  /**
   * The owner's start stamp; `null` when the lock has none.
   */
  readonly startStamp: null | string;
  readonly writtenAt: number;
}

const SYSTEM_LOOKUP: ProcessLookup = { readIdentity: readProcessIdentity, readStartStamp };

/**
 * Takes the lock, removing one whose owner is gone.
 *
 * @param lockPath - The lock file.
 * @param lookup - Tells about the processes that run.
 * @returns Whether this process holds the lock now.
 */
export function hasTakenLock(lockPath: string, lookup: ProcessLookup = SYSTEM_LOOKUP): boolean {
  const startStamp = lookup.readStartStamp(pid);
  const content = startStamp === null ? String(pid) : `${String(pid)}\n${startStamp}`;
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      const descriptor = openSync(lockPath, 'wx');
      writeSync(descriptor, content);
      closeSync(descriptor);
      return true;
    } catch {
      const lock = readLock(lockPath);
      if (lock === null) {
        // Its owner released it just now.
        continue;
      }
      if (isOwnerAlive(lock, lookup)) {
        return false;
      }
      // Looking the owner up takes a while, and another instance may have taken the stale lock over meanwhile.
      const current = readLock(lockPath);
      if (current !== null && (current.owner !== lock.owner || current.writtenAt !== lock.writtenAt)) {
        return false;
      }
      rmSync(lockPath, { force: true });
    }
  }
  return false;
}

/**
 * Reads the name and the start time of the process that has a pid now. It starts PowerShell, so ask only about a pid
 * that runs.
 *
 * @param processId - The pid.
 * @returns `null` when it could not be read, or on another system than Windows.
 */
export function readProcessIdentity(processId: number): null | ProcessIdentity {
  if (platform !== 'win32') {
    return null;
  }
  // .NET rather than `Get-Process`: its module may not load under a `PSModulePath` inherited from PowerShell 7.
  // The start time of another user's process is refused, and its name is not.
  const script = '$ErrorActionPreference = \'Stop\'; '
    + `$process = [System.Diagnostics.Process]::GetProcessById(${String(processId)}); $start = ''; `
    + 'try { $start = ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds() } catch { }; '
    + '[Console]::Out.Write([string]$start + \'|\' + $process.ProcessName)';
  const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf-8',
    timeout: PROBE_TIMEOUT_MILLISECONDS,
    windowsHide: true
  });
  const match = probe.status === 0 ? /^(?<startedAt>\d*)\|(?<name>.*)$/u.exec(probe.stdout) : null;
  if (match === null) {
    return null;
  }
  const { name = '', startedAt = '' } = match.groups ?? {};
  return { name: name === '' ? null : name, startedAt: startedAt === '' ? null : Number(startedAt) };
}

/**
 * Reads a text that tells this run of a pid from every other one. It is only ever compared for equality: a start time
 * in it says nothing about the clock now, which may have been corrected since.
 *
 * @param processId - The pid.
 * @returns `null` when it could not be read, or on another system than Linux and macOS.
 */
export function readStartStamp(processId: number): null | string {
  if (platform === 'linux') {
    return readLinuxStartStamp(processId);
  }
  return platform === 'darwin' ? readMacStartStamp(processId) : null;
}

/**
 * Removes the lock if this process holds it.
 *
 * @param lockPath - The lock file.
 */
export function releaseLock(lockPath: string): void {
  if (readLock(lockPath)?.owner === String(pid)) {
    rmSync(lockPath, { force: true });
  }
}

function isOwnerAlive(lock: Lock, lookup: ProcessLookup): boolean {
  const owner = Number(lock.owner);
  // This process has not taken the lock yet, so its own pid there is left from an earlier one, as in a container.
  if (owner === pid || !isRunning(owner)) {
    return false;
  }
  // What cannot be told counts as the owner: two instances at once do more harm than a wait.
  const startStamp = lock.startStamp === null ? null : lookup.readStartStamp(owner);
  if (startStamp !== null) {
    return startStamp === lock.startStamp;
  }
  const { name, startedAt } = lookup.readIdentity(owner) ?? { name: null, startedAt: null };
  // `execPath` is spelled as the process was started, so it can end in `.EXE`.
  const isSameProgram = name === null || name.toLowerCase() === basename(execPath.toLowerCase(), '.exe');
  return isSameProgram && (startedAt === null || startedAt <= lock.writtenAt + START_SKEW_MILLISECONDS);
}

function isRunning(processId: number): boolean {
  // `kill` reads 0 and a negative pid as a process group.
  if (!Number.isSafeInteger(processId) || processId <= 0) {
    return false;
  }
  try {
    kill(processId, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/**
 * The boot, and how many clock ticks after it the process started. Neither moves when the clock is corrected.
 *
 * @param processId - The pid.
 * @returns `null` when it could not be read.
 */
function readLinuxStartStamp(processId: number): null | string {
  try {
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim();
    const stat = readFileSync(`/proc/${String(processId)}/stat`, 'utf-8');
    // The name stands in parentheses and may hold spaces and parentheses itself.
    const startTick = stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ', START_TICK_INDEX + 1)[START_TICK_INDEX];
    return startTick === undefined ? null : `${bootId} ${startTick}`;
  } catch {
    return null;
  }
}

function readLock(lockPath: string): Lock | null {
  try {
    const [owner = '', startStamp = ''] = readFileSync(lockPath, 'utf-8').trim().split('\n', LOCK_LINES);
    return { owner, startStamp: startStamp === '' ? null : startStamp, writtenAt: statSync(lockPath).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * The start time, which macOS keeps as it was when the process started.
 *
 * @param processId - The pid.
 * @returns `null` when it could not be read.
 */
function readMacStartStamp(processId: number): null | string {
  const probe = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(processId)], {
    encoding: 'utf-8',
    // Two instances may run under another language or time zone.
    env: { ...env, LC_ALL: 'C', TZ: 'UTC' },
    timeout: PROBE_TIMEOUT_MILLISECONDS
  });
  const startStamp = probe.status === 0 ? probe.stdout.trim() : '';
  return startStamp === '' ? null : startStamp;
}
