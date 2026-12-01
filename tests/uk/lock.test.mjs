import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { acquireRunLock, LockManager, queryWindowsProcessStartIso, isPidAliveWithStartTime } from '../../lib/uk/lock.mjs';

describe('Lock Module (lib/uk/lock.mjs)', () => {
  it('acquires and releases exclusive lock file', () => {
    const tmpLock = path.join(os.tmpdir(), `test-lock-${Date.now()}-${Math.random()}.lock`);
    try {
      const lock = acquireRunLock(tmpLock, { cmdFingerprint: 'test-fingerprint' });
      assert.ok(lock.runKey);
      assert.strictEqual(fs.existsSync(tmpLock), true);

      const data = JSON.parse(fs.readFileSync(tmpLock, 'utf8'));
      assert.strictEqual(data.pid, process.pid);
      assert.strictEqual(data.runKey, lock.runKey);

      lock.release();
      assert.strictEqual(fs.existsSync(tmpLock), false);
    } finally {
      if (fs.existsSync(tmpLock)) fs.unlinkSync(tmpLock);
    }
  });

  it('detects lock contention and throws LOCK_HELD', () => {
    const tmpLock = path.join(os.tmpdir(), `test-lock-contention-${Date.now()}.lock`);
    try {
      const lock1 = acquireRunLock(tmpLock);
      assert.throws(
        () => acquireRunLock(tmpLock),
        /LOCK_HELD/
      );
      lock1.release();
    } finally {
      if (fs.existsSync(tmpLock)) fs.unlinkSync(tmpLock);
    }
  });

  it('LockManager acquires and releases cleanly', () => {
    const tmpLock = path.join(os.tmpdir(), `test-lock-mgr-${Date.now()}.lock`);
    try {
      const mgr = new LockManager(tmpLock);
      const res1 = mgr.acquire('run-1');
      assert.strictEqual(res1.acquired, true);

      const mgr2 = new LockManager(tmpLock);
      const res2 = mgr2.acquire('run-2');
      assert.strictEqual(res2.acquired, false);
      assert.strictEqual(res2.reason, 'LOCK_HELD');

      mgr.release();
      assert.strictEqual(fs.existsSync(tmpLock), false);
    } finally {
      if (fs.existsSync(tmpLock)) fs.unlinkSync(tmpLock);
    }
  });

  it('checks process start time verification', () => {
    const alive = isPidAliveWithStartTime(process.pid);
    assert.strictEqual(alive, true);

    const dead = isPidAliveWithStartTime(99999999);
    assert.strictEqual(dead, false);
  });
});
