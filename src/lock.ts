/**
 * @file
 *
 * One instance at a time: a lock file that holds its owner's pid. A live pid alone does not prove that the owner still
 * runs, because Windows soon gives the pid of a process that ended to another program. So on Windows the process that
 * has the pid now must also have started before the lock was written, and must run the same executable.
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
  execPath,
  kill,
  pid,
  platform
} from 'node:process';

const LOCK_ATTEMPTS = 2;
const PROBE_TIMEOUT_MILLISECONDS = 30_000;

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
 * Finds out which process has a pid now; `null` when that cannot be told.
 */
export type ReadProcessIdentity = (processId: number) => null | ProcessIdentity;

interface Lock {
  /**
   * The owner's pid as the file has it; a torn file may hold anything.
   */
  readonly owner: string;
  readonly writtenAt: number;
}

/**
 * Takes the lock, removing one whose owner is gone.
 *
 * @param lockPath - The lock file.
 * @param readIdentity - Finds out which process has a pid now.
 * @returns Whether this process holds the lock now.
 */
export function hasTakenLock(lockPath: string, readIdentity: ReadProcessIdentity = readProcessIdentity): boolean {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      const descriptor = openSync(lockPath, 'wx');
      writeSync(descriptor, String(pid));
      closeSync(descriptor);
      return true;
    } catch {
      const lock = readLock(lockPath);
      if (lock === null) {
        // Its owner released it just now.
        continue;
      }
      if (isOwnerAlive(lock, readIdentity)) {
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
 * Removes the lock if this process holds it.
 *
 * @param lockPath - The lock file.
 */
export function releaseLock(lockPath: string): void {
  if (readLock(lockPath)?.owner === String(pid)) {
    rmSync(lockPath, { force: true });
  }
}

function isOwnerAlive(lock: Lock, readIdentity: ReadProcessIdentity): boolean {
  const owner = Number(lock.owner);
  // This process has not taken the lock yet, so its own pid there is left from an earlier one, as in a container.
  if (owner === pid || !isRunning(owner)) {
    return false;
  }
  // What cannot be told counts as the owner: two instances at once do more harm than a wait.
  const { name, startedAt } = readIdentity(owner) ?? { name: null, startedAt: null };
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

function readLock(lockPath: string): Lock | null {
  try {
    return { owner: readFileSync(lockPath, 'utf-8').trim(), writtenAt: statSync(lockPath).mtimeMs };
  } catch {
    return null;
  }
}
