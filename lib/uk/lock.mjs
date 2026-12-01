import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

/**
 * Queries the creation date of a Windows process to prevent PID reuse race conditions.
 * @param {number} pid
 * @returns {string|null} ISO 8601 start time or null
 */
export function queryWindowsProcessStartIso(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform !== 'win32') {
    return new Date().toISOString();
  }
  try {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p -and $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }`;
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Checks if a process is alive and matches the expected start time.
 * @param {number} pid
 * @param {string} [expectedStartIso]
 * @returns {boolean}
 */
export function isPidAliveWithStartTime(pid, expectedStartIso) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    const actualStart = queryWindowsProcessStartIso(pid);
    if (!actualStart) return false;
    return expectedStartIso ? actualStart === expectedStartIso : true;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquires an exclusive, atomic PID lockfile with start time check.
 * @param {string} lockPath
 * @param {object} [options]
 * @returns {{ runKey: string, lockPath: string, release: () => void }}
 */
export function acquireRunLock(lockPath, { cmdFingerprint = process.argv.slice(1).join(' ') } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const runKey = crypto.randomUUID();
  const startTimeIso = process.platform === 'win32'
    ? (queryWindowsProcessStartIso(process.pid) || new Date().toISOString())
    : new Date().toISOString();

  const payload = JSON.stringify(
    {
      pid: process.pid,
      startTimeIso,
      cmdFingerprint,
      runKey,
      acquiredAt: new Date().toISOString()
    },
    null,
    2
  );

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        runKey,
        lockPath,
        release() {
          try {
            const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (current.runKey === runKey) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // Already released or missing
          }
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        // Corrupt / empty lockfile -> treat as stale
      }

      if (existing && isPidAliveWithStartTime(existing.pid, existing.startTimeIso)) {
        throw new Error(
          `LOCK_HELD: another run is active (pid=${existing.pid}, runKey=${existing.runKey})`
        );
      }

      // Stale lock: dead PID or PID reused with mismatched CreationDate
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr.code !== 'ENOENT') throw unlinkErr;
      }
    }
  }
  throw new Error('LOCK_FAILED: unable to acquire run lock after stale cleanup');
}

/**
 * LockManager helper class
 */
export class LockManager {
  constructor(lockPath) {
    this.lockPath = lockPath;
    this.activeLock = null;
  }
  acquire(runId) {
    try {
      this.activeLock = acquireRunLock(this.lockPath, { cmdFingerprint: runId });
      return { acquired: true, lockData: { runKey: this.activeLock.runKey, pid: process.pid } };
    } catch (err) {
      if (err.message && err.message.startsWith('LOCK_HELD:')) {
        return { acquired: false, reason: 'LOCK_HELD' };
      }
      throw err;
    }
  }
  release() {
    if (this.activeLock) {
      this.activeLock.release();
      this.activeLock = null;
    }
  }
}
