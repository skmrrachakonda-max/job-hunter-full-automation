import { acquireRunLock } from '../lib/uk/lock.mjs';
import fs from 'node:fs';

const args = process.argv.slice(2);
const action = args[0];
const lockPath = args[1];

if (action === 'acquire') {
  try {
    const lock = acquireRunLock(lockPath, { cmdFingerprint: args[2] || 'daily-orchestrator' });
    console.log(JSON.stringify({ status: 'ACQUIRED', runKey: lock.runKey, lockPath }));
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ status: 'FAILED', error: err.message }));
    process.exit(err.message.includes('LOCK_HELD') ? 2 : 1);
  }
} else if (action === 'release') {
  const runKey = args[2];
  try {
    if (fs.existsSync(lockPath)) {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (!runKey || current.runKey === runKey) {
        fs.unlinkSync(lockPath);
      }
    }
    console.log(JSON.stringify({ status: 'RELEASED' }));
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ status: 'RELEASE_FAILED', error: err.message }));
    process.exit(1);
  }
} else {
  console.error('Usage: node lock-cli.mjs acquire <lockPath> [fingerprint] | release <lockPath> [runKey]');
  process.exit(1);
}
