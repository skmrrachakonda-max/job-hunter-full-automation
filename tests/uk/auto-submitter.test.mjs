// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  resolveProfileAnswerForQuestion,
  runBoundedAutoSubmit,
} from '../../lib/uk/auto-submitter.mjs';
import { parsePendingPipelineRoles } from '../../lib/uk/stage2-evaluator.mjs';
import { upsertApplicationRecord } from '../../lib/uk/applications-ledger.mjs';
import { buildTailoredUkCvHtml } from '../../scripts/stage3-tailor-cli.mjs';
import { auditEqualityActPii, auditUkEnglish } from '../../lib/uk/fact-validator.mjs';

describe('Auto-Submitter, Stage 2 Markdown & Stage 3 CV Grounding (tests/uk/auto-submitter.test.mjs)', () => {
  it('parses both plain and markdown [Listing] pending rows in pipeline.md', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-md-parse-'));
    const p = path.join(dir, 'pipeline.md');
    try {
      fs.writeFileSync(p, `
## Pending
- [ ] https://job-boards.greenhouse.io/monzo/jobs/8098919 | Monzo Bank | Credit Analyst | London
- [ ] **Results Analyst at Capital Group** — LinkedIn Job Alerts ([Listing](https://www.linkedin.com/jobs/view/4487301603)) <!-- gate:PASS -->
## Processed
`, 'utf8');
      const roles = parsePendingPipelineRoles(p);
      assert.strictEqual(roles.length, 2);
      assert.strictEqual(roles[0].roleId, '8098919');
      assert.strictEqual(roles[1].roleId, '4487301603');
      assert.strictEqual(roles[1].title, 'Results Analyst');
      assert.strictEqual(roles[1].company, 'Capital Group');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves Greenhouse/ATS questions deterministically from profile.yml without guessing demographics', () => {
    const profile = {
      candidate: { location: 'London, United Kingdom' },
      uk_compliance: {
        visa_route_category: 'GRADUATE_ROUTE',
        sponsorship_need_future: false,
      },
    };

    assert.strictEqual(
      resolveProfileAnswerForQuestion('Country*', ['United States +1', 'United Kingdom +44'], profile),
      'United Kingdom +44'
    );
    assert.strictEqual(
      resolveProfileAnswerForQuestion('Location (City)*', ['London, England, United Kingdom', 'London, Ontario, Canada'], profile),
      'London, England, United Kingdom'
    );
    assert.strictEqual(
      resolveProfileAnswerForQuestion('Are you a US person?*', ['Yes', 'No'], profile),
      'No'
    );
    assert.strictEqual(
      resolveProfileAnswerForQuestion('Candidate Data Privacy Notice*', ["I've read it 👍"], profile),
      "I've read it 👍"
    );
    assert.strictEqual(
      resolveProfileAnswerForQuestion(
        'Please confirm your Right to Work status*',
        [
          "I'm a citizen or have permanent residency",
          'I have a visa which gives me temporary right to work',
          "I'd need Monzo to sponsor my visa",
        ],
        profile
      ),
      'I have a visa which gives me temporary right to work'
    );
    assert.strictEqual(
      resolveProfileAnswerForQuestion('How would you describe your ethnicity?', ['Prefer not to say'], profile),
      null
    );
  });

  it('enforces daily submission cap across multiple runs on the same day', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daily-cap-'));
    const ledgerPath = path.join(dir, 'applications.json');
    const todayIso = new Date().toISOString();
    try {
      for (let i = 1; i <= 4; i++) {
        upsertApplicationRecord(ledgerPath, {
          roleId: `done-${i}`,
          title: 'Financial Analyst',
          company: 'Co',
          sourceUrl: `https://boards.greenhouse.io/co/jobs/${i}`,
          matchScore: 4.5,
          status: 'SUBMITTED',
          submittedAt: todayIso,
        }, { useLock: false });
      }
      for (let i = 1; i <= 3; i++) {
        upsertApplicationRecord(ledgerPath, {
          roleId: `todo-${i}`,
          title: 'Credit Analyst',
          company: 'Monzo',
          sourceUrl: `https://job-boards.greenhouse.io/monzo/jobs/90${i}`,
          matchScore: 4.5,
          cvArtifactPath: __filename_dummy(dir),
          status: 'SHORTLISTED',
        }, { useLock: false });
      }

      const res = await runBoundedAutoSubmit({
        ledgerPath,
        maxApply: 5,
        browserRunner: async () => ({ status: 'SUBMITTED', submissionMethod: 'MOCK', errorDetail: null }),
        delayMsFn: () => 0,
        useLock: false,
      });

      assert.strictEqual(res.alreadySubmittedToday, 4);
      assert.strictEqual(res.remainingDailyCap, 1);
      assert.strictEqual(res.attemptedCount, 1);
      assert.strictEqual(res.submittedCount, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds UK A4 en-GB CV HTML passing Equality Act 2010 and UK English audits', () => {
    const html = buildTailoredUkCvHtml(
      { roleId: '8098919', title: 'Credit Analyst', company: 'Monzo Bank' },
      { candidate: { full_name: 'Alex Taylor', email: 'alex.taylor@example.com', phone: '+44 7700 900000', location: 'London, United Kingdom' } }
    );
    assert.strictEqual(auditEqualityActPii(html).passed, true);
    assert.strictEqual(auditUkEnglish(html).passed, true);
  });
});

function __filename_dummy(dir) {
  const p = path.join(dir, 'dummy.pdf');
  if (!fs.existsSync(p)) {
    fs.writeFileSync(p, '%PDF-1.4\n' + '0'.repeat(600), 'utf8');
  }
  return p;
}
