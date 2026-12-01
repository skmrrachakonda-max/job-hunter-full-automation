import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { queryWindowsProcessStartIso } from '../../lib/uk/lock.mjs';
import { runBoundedAutoSubmit } from '../../lib/uk/auto-submitter.mjs';
import { upsertApplicationRecord } from '../../lib/uk/applications-ledger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

describe('Daily Orchestrator Verification (tests/uk/daily-orchestrator.test.mjs)', () => {
  const orchestratorScript = path.join(REPO_ROOT, 'scripts/run-daily-agents.ps1');
  const taskXmlPath = path.join(REPO_ROOT, 'scripts/CareerOpsDailyTask.xml');
  const lockCli = path.join(REPO_ROOT, 'scripts/lock-cli.mjs');

  it('orchestrator PowerShell script exists and has strict security guardrails', () => {
    assert.strictEqual(fs.existsSync(orchestratorScript), true, 'run-daily-agents.ps1 must exist');
    const content = fs.readFileSync(orchestratorScript, 'utf8');

    // Environment enforcement
    assert.ok(content.includes('CAREER_OPS_ROOT'), 'Must configure CAREER_OPS_ROOT');
    assert.ok(content.includes('CAREER_OPS_AUTOMATED'), 'Must configure CAREER_OPS_AUTOMATED=1');
    assert.ok(content.includes('CAREER_OPS_UK_ONLY'), 'Must configure CAREER_OPS_UK_ONLY=1');

    // Bounded auto-submit & kill-switch audit
    assert.ok(content.includes('$SUBMISSION_DISABLED = $false'), 'Must enable bounded SUBMISSION_DISABLED = $false');
    assert.ok(content.includes('[switch]$DisableSubmit'), 'Must expose -DisableSubmit kill-switch');
    assert.ok(content.includes('[int]$MaxApply = 5'), 'Must enforce -MaxApply cap defaulting to 5');
    assert.ok(content.includes('$EffectiveSubmitDisabled = [bool]($DryRun -or $DisableSubmit -or $SUBMISSION_DISABLED)'), 'Must force zero submissions on -DryRun or -DisableSubmit');
  });

  it('-DryRun and -DisableSubmit strictly block live submissions even when SUBMISSION_DISABLED = false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-auto-submit-guard-'));
    const ledgerPath = path.join(tmpDir, 'applications.json');
    try {
      upsertApplicationRecord(ledgerPath, {
        roleId: '999',
        title: 'Financial Analyst',
        company: 'Monzo Bank',
        location: 'London',
        salary: '£50,000',
        sourceUrl: 'https://boards.greenhouse.io/monzo/jobs/999',
        matchScore: 4.5,
        status: 'SHORTLISTED',
      }, { useLock: false });

      let browserCalled = false;
      const mockBrowser = async () => {
        browserCalled = true;
        return { status: 'SUBMITTED', submissionMethod: 'MOCK', errorDetail: null };
      };

      const dryRes = await runBoundedAutoSubmit({
        ledgerPath,
        maxApply: 5,
        dryRun: true,
        disableSubmit: false,
        submissionDisabledFlag: false,
        browserRunner: mockBrowser,
        useLock: false,
      });
      assert.strictEqual(dryRes.status, 'SUBMIT_BLOCKED');
      assert.strictEqual(dryRes.attemptedCount, 0);
      assert.strictEqual(browserCalled, false, '-DryRun must NEVER invoke browser submission');

      const killRes = await runBoundedAutoSubmit({
        ledgerPath,
        maxApply: 5,
        dryRun: false,
        disableSubmit: true,
        submissionDisabledFlag: false,
        browserRunner: mockBrowser,
        useLock: false,
      });
      assert.strictEqual(killRes.status, 'SUBMIT_BLOCKED');
      assert.strictEqual(killRes.attemptedCount, 0);
      assert.strictEqual(browserCalled, false, '-DisableSubmit must NEVER invoke browser submission');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('lock-cli.mjs acquires, detects contention on active PID, and releases cleanly', () => {
    const tmpLock = path.join(os.tmpdir(), `test-orchestrator-${Date.now()}.lock`);
    try {
      // 1. Acquire via lock-cli
      const acqOut = execFileSync(
        process.execPath,
        [lockCli, 'acquire', tmpLock, 'test-fingerprint'],
        { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
      );
      const acqJson = JSON.parse(acqOut.trim());
      assert.strictEqual(acqJson.status, 'ACQUIRED');
      assert.ok(acqJson.runKey);
      assert.strictEqual(fs.existsSync(tmpLock), true);

      // 2. Simulate active lock owned by currently running test process
      const startIso = process.platform === 'win32' ? (queryWindowsProcessStartIso(process.pid) || new Date().toISOString()) : new Date().toISOString();
      const activePayload = JSON.stringify({
        pid: process.pid,
        startTimeIso: startIso,
        cmdFingerprint: 'active-test-runner',
        runKey: 'active-run-key',
        acquiredAt: new Date().toISOString(),
      }, null, 2);
      fs.writeFileSync(tmpLock, activePayload, 'utf8');

      // 3. Second acquire MUST fail with LOCK_HELD
      assert.throws(
        () => execFileSync(
          process.execPath,
          [lockCli, 'acquire', tmpLock, 'contending-runner'],
          { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
        ),
        (err) => err.status === 2 || (err.stderr && err.stderr.includes('LOCK_HELD')) || (err.message && err.message.includes('LOCK_HELD'))
      );

      // 4. Release via lock-cli
      const relOut = execFileSync(
        process.execPath,
        [lockCli, 'release', tmpLock, 'active-run-key'],
        { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
      );
      const relJson = JSON.parse(relOut.trim());
      assert.strictEqual(relJson.status, 'RELEASED');
      assert.strictEqual(fs.existsSync(tmpLock), false);
    } finally {
      if (fs.existsSync(tmpLock)) fs.unlinkSync(tmpLock);
    }
  });

  it('validates Windows Task Scheduler XML specification schema and directives', () => {
    assert.strictEqual(fs.existsSync(taskXmlPath), true, 'CareerOpsDailyTask.xml must exist');
    const xml = fs.readFileSync(taskXmlPath, 'utf16le');

    // Trigger check
    assert.ok(xml.includes('07:30:00'), 'Must schedule at 07:30 daily');
    assert.ok(xml.includes('<ScheduleByDay>'), 'Must trigger daily');

    // Least privilege check
    assert.ok(xml.includes('<RunLevel>LeastPrivilege</RunLevel>'), 'Must execute with LeastPrivilege');
    assert.ok(xml.includes('<LogonType>InteractiveToken</LogonType>'), 'Must execute under InteractiveToken');

    // Hardened settings checks
    assert.ok(xml.includes('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>'), 'Must run on battery');
    assert.ok(xml.includes('<ExecutionTimeLimit>PT45M</ExecutionTimeLimit>'), 'Execution time limit must be 45 min');
    assert.ok(xml.includes('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>'), 'Multiple instances must ignore new');
  });
});