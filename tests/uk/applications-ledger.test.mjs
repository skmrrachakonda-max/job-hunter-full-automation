// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { evaluatePipelinePending } from '../../lib/uk/stage2-evaluator.mjs';
import {
  loadApplicationsLedger,
  upsertApplicationRecord,
  transitionApplicationStatus,
} from '../../lib/uk/applications-ledger.mjs';
import { syncRepliesToLedger } from '../../scripts/gmail-reply-cli.mjs';

describe('Applications Ledger & Dynamic Stage 2 Filtering (tests/uk/applications-ledger.test.mjs)', () => {
  it('filters CAD, solicitor/PQE, foreign-language, and non-UK roles while shortlisting valid UK roles', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-ledger-eval-'));
    const pipelinePath = path.join(dir, 'pipeline.md');
    const ledgerPath = path.join(dir, 'applications.json');
    const profilePath = path.join(dir, 'profile.yml');

    try {
      fs.writeFileSync(profilePath, `
uk_compliance:
  visa_route_category: "GRADUATE_ROUTE"
  sponsorship_need_future: false
  commutable_locations: ["london"]
  accepts_remote_uk: true
`, 'utf8');

      fs.writeFileSync(pipelinePath, `# Pipeline
## Pending

- [ ] https://www.reed.co.uk/jobs/financial-analyst-capital/57618504 | The Hyde Group | Financial Analyst (Capital) | London | 51700-57000 GBP | posted: 2026-11-27
- [ ] https://www.reed.co.uk/jobs/financial-analyst/57558031 | Morgan McKinley | Financial Analyst | London | 50000-500000 CAD | posted: 2026-11-11
- [ ] https://www.reed.co.uk/jobs/insolvency-restructuring-solicitor/57589163 | eNL Legal | Insolvency & Restructuring Solicitor (3+PQE) | London | 95000-120000 GBP
- [ ] https://www.reed.co.uk/jobs/mandarin-credit/57611586 | People First | Mandarin speaking Credit Analyst (Banking) | London | 50000-70000 GBP
- [ ] https://boards.greenhouse.io/acme/jobs/777 | Acme US | Financial Analyst | New York, USA | 90000 USD

## Processed
`, 'utf8');

      const res = evaluatePipelinePending({
        pipelinePath,
        ledgerPath,
        profilePath,
        useLock: false,
      });

      assert.strictEqual(res.totalPending, 5);
      assert.strictEqual(res.evaluated, 5);
      assert.strictEqual(res.shortlisted, 1);
      assert.strictEqual(res.rejectedFilter, 4);

      const ledger = loadApplicationsLedger(ledgerPath);
      const hyde = ledger.applications.find((a) => a.roleId === '57618504');
      assert.strictEqual(hyde.status, 'SHORTLISTED');
      assert.ok(hyde.matchScore >= 4.0);

      const cadRole = ledger.applications.find((a) => a.roleId === '57558031');
      assert.strictEqual(cadRole.status, 'REJECTED_FILTER');
      assert.match(cadRole.filterReason, /NON_GBP_CURRENCY/);

      const pqeRole = ledger.applications.find((a) => a.roleId === '57589163');
      assert.strictEqual(pqeRole.status, 'REJECTED_FILTER');
      assert.strictEqual(pqeRole.filterReason, 'SOLICITOR_PQE_ONLY');

      const langRole = ledger.applications.find((a) => a.roleId === '57611586');
      assert.strictEqual(langRole.status, 'REJECTED_FILTER');
      assert.strictEqual(langRole.filterReason, 'UNREQUESTED_FOREIGN_LANGUAGE');

      const updatedPipeline = fs.readFileSync(pipelinePath, 'utf8');
      assert.match(updatedPipeline, /- \[x\] https:\/\/www\.reed\.co\.uk\/jobs\/financial-analyst\/57558031.*\[REJECTED_FILTER/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('performs atomic state transitions (PENDING -> SHORTLISTED -> SUBMITTED / NEEDS_MANUAL_ACTION -> INTERVIEW_REPLY)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-ledger-state-'));
    const ledgerPath = path.join(dir, 'applications.json');
    const pipelinePath = path.join(dir, 'pipeline.md');

    try {
      fs.writeFileSync(pipelinePath, `## Pending\n- [ ] https://boards.greenhouse.io/monzo/jobs/101 | Monzo Bank | Financial Analyst | London | 48000 GBP\n`, 'utf8');

      upsertApplicationRecord(ledgerPath, {
        roleId: '101',
        title: 'Financial Analyst',
        company: 'Monzo Bank',
        location: 'London',
        salary: '£48,000',
        sourceUrl: 'https://boards.greenhouse.io/monzo/jobs/101',
        matchScore: 4.6,
        status: 'SHORTLISTED',
      }, { useLock: false });

      const sub = transitionApplicationStatus(ledgerPath, '101', 'SUBMITTED', {
        submittedAt: '2026-11-27T18:00:00.000Z',
        submissionMethod: 'PLAYWRIGHT_BOARDS.GREENHOUSE.IO',
      }, { pipelinePath, useLock: false });
      assert.strictEqual(sub.status, 'SUBMITTED');
      assert.strictEqual(sub.submittedAt, '2026-11-27T18:00:00.000Z');

      const synced = syncRepliesToLedger([
        {
          status: 'INTERVIEW_INVITATION',
          subject: 'Interview Invitation — Monzo Bank Financial Analyst',
          from: 'talent@monzo.com',
          date: '2026-11-27',
        },
      ], ledgerPath);
      assert.strictEqual(synced, 1);

      const finalLedger = loadApplicationsLedger(ledgerPath);
      const monzo = finalLedger.applications.find((a) => a.roleId === '101');
      assert.strictEqual(monzo.status, 'INTERVIEW_REPLY');
      assert.strictEqual(monzo.replyMetadata.classification, 'INTERVIEW_INVITATION');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
