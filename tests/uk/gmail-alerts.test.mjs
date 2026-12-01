// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalizeJobUrl,
  extractJobAlertUrls,
  getGmailAccessToken,
  extractAndFilterAlertJobs,
  queueRolesToPipeline,
  runGmailAlertsScout,
} from '../../lib/uk/gmail-alerts.mjs';
import {
  classifyReplyEmail,
  REPLY_CLASSIFICATIONS,
} from '../../lib/uk/gmail-reply-tracker.mjs';
import { validateUrl, fetchBounded, SecurityError } from '../../lib/uk/egress-guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('Gmail Alerts & Read-Only Reply Tracker (tests/uk/gmail-alerts.test.mjs)', () => {
  // ── 1. Canonicalization & Deduplication ─────────────────────────────────────
  it('canonicalizes LinkedIn, Reed, Indeed, and Otta URLs and strips tracking parameters', () => {
    // LinkedIn
    const liRaw1 = 'https://www.linkedin.com/comm/jobs/view/4123456789/?trackingId=abc123xyz&refId=def456';
    assert.strictEqual(canonicalizeJobUrl(liRaw1), 'https://www.linkedin.com/jobs/view/4123456789');

    const liRaw2 = 'https://www.linkedin.com/jobs/view/9988776655?currentJobId=9988776655&alertAction=viewjobs';
    assert.strictEqual(canonicalizeJobUrl(liRaw2), 'https://www.linkedin.com/jobs/view/9988776655');

    // Reed UK
    const reedRaw = 'https://www.reed.co.uk/jobs/financial-analyst-london/52345678?utm_source=alert&utm_medium=email';
    assert.strictEqual(canonicalizeJobUrl(reedRaw), 'https://www.reed.co.uk/jobs/52345678');

    // Indeed
    const indeedRaw = 'https://uk.indeed.com/viewjob?jk=1234567890abcdef&from=ja&tk=1234';
    assert.strictEqual(canonicalizeJobUrl(indeedRaw), 'https://uk.indeed.com/viewjob?jk=1234567890abcdef');

    // Otta
    const ottaRaw = 'https://app.otta.com/jobs/fin-analyst-monzo?source=job_alert';
    assert.strictEqual(canonicalizeJobUrl(ottaRaw), 'https://app.otta.com/jobs/fin-analyst-monzo');

    // eFinancialCareers
    const efcRaw = 'https://www.efinancialcareers.co.uk/jobs/london/financial-analyst/role-445566?utm=email';
    assert.strictEqual(canonicalizeJobUrl(efcRaw), 'https://www.efinancialcareers.co.uk/jobs/role-445566');
  });

  it('extracts unique canonical URLs from email text and deduplicates', () => {
    const emailBody = `
      <h1>Your Daily LinkedIn Job Alert</h1>
      <p>Here are new roles in London:</p>
      <a href="https://www.linkedin.com/comm/jobs/view/11223344/?trackingId=first_link">Financial Analyst at Monzo</a>
      <a href="https://www.linkedin.com/jobs/view/11223344?refId=duplicate_link">Same Role viewed again</a>
      <a href="https://www.reed.co.uk/jobs/insolvency/55667788?utm_campaign=daily">Junior Insolvency Administrator</a>
      <p>Unrelated link: https://www.google.com</p>
    `;

    const extracted = extractJobAlertUrls(emailBody);
    assert.strictEqual(extracted.length, 2, 'Must deduplicate LinkedIn duplicate and ignore non-job links');
    assert.ok(extracted.includes('https://www.linkedin.com/jobs/view/11223344'));
    assert.ok(extracted.includes('https://www.reed.co.uk/jobs/55667788'));
  });

  // ── 2. Egress Guard: Gmail Read-Only vs Hard-Block ──────────────────────────
  it('egress guard allows gmail.googleapis.com GET but hard-blocks write, send, and drafts endpoints', () => {
    // 1. Read-only messages list and metadata are allowed
    const validListUrl = 'https://gmail.googleapis.com/gmail/v1/users/me/messages?q=newer_than:2d';
    const parsed = validateUrl(validListUrl);
    assert.strictEqual(parsed.hostname, 'gmail.googleapis.com');

    // 2. /messages/send is strictly blocked
    assert.throws(
      () => validateUrl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send'),
      (err) => err instanceof SecurityError && err.message.includes('strictly forbidden')
    );

    // 3. /drafts is strictly blocked
    assert.throws(
      () => validateUrl('https://gmail.googleapis.com/gmail/v1/users/me/drafts'),
      (err) => err instanceof SecurityError && err.message.includes('strictly forbidden')
    );

    // 4. /modify is strictly blocked
    assert.throws(
      () => validateUrl('https://gmail.googleapis.com/gmail/v1/users/me/messages/123/modify'),
      (err) => err instanceof SecurityError && err.message.includes('strictly forbidden')
    );

    // 5. /trash is strictly blocked
    assert.throws(
      () => validateUrl('https://gmail.googleapis.com/gmail/v1/users/me/messages/123/trash'),
      (err) => err instanceof SecurityError && err.message.includes('strictly forbidden')
    );
  });

  // ── 3. Missing DPAPI Secrets Fail-Closed ────────────────────────────────────
  it('fails closed with zero network calls when DPAPI secrets are absent', async () => {
    let networkCallMade = false;
    const mockFetch = async () => {
      networkCallMade = true;
      throw new Error('Network should never be contacted when secrets are missing!');
    };

    const res = await runGmailAlertsScout({
      dataRoot: os.tmpdir(),
      fetchFn: mockFetch,
      loadSecretFn: (name) => { throw new Error(`SECRET_NOT_FOUND:${name}`); },
    });

    assert.strictEqual(networkCallMade, false, 'Zero network calls must be made without secrets');
    assert.strictEqual(res.status, 'GMAIL_AUTH_ABSENT');
    assert.strictEqual(res.alertsScanned, 0);
  });

  // ── 4. Mocked Alert Ingestion -> Sanitize -> UK Gates -> Pipeline ───────────
  it('ingests mocked alert message, sanitizes JD, applies UK gates, and queues into pipeline', () => {
    const candidateProfile = {
      market_defaults: { currency: 'GBP', country: 'GB' },
      uk_compliance: {
        visa_route_category: 'GRADUATE_ROUTE',
        sponsorship_need_future: false,
        target_soc_going_rate_gbp: 41700,
        route_thresholds_gbp: { STANDARD_SKILLED_WORKER: 41700, NEW_ENTRANT: 33400, HOURLY_FLOOR_GBP: 17.13 },
        commutable_locations: ['london', 'reading'],
        accepts_remote_uk: true,
      },
    };

    const mockMessages = [
      {
        id: 'msg-alert-001',
        payload: {
          headers: [
            { name: 'Subject', value: '1 new job for Financial Analyst in London, UK' },
            { name: 'From', value: 'jobalerts-noreply@linkedin.com' },
          ],
          body: {
            data: Buffer.from(
              'View job: https://www.linkedin.com/comm/jobs/view/88112233/?trackingId=test Salary: £45,000 / yr London, UK',
              'utf8'
            ).toString('base64url'),
          },
        },
      },
    ];

    const result = extractAndFilterAlertJobs(mockMessages, candidateProfile);
    assert.strictEqual(result.totalUrls, 1);
    assert.strictEqual(result.passedCount, 1);
    assert.strictEqual(result.roles[0].gateStatus, 'PASS');
    assert.strictEqual(result.roles[0].url, 'https://www.linkedin.com/jobs/view/88112233');

    // Test pipeline.md queueing
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'career-ops-pipeline-'));
    try {
      const queuedCount = queueRolesToPipeline(result.roles, tmpDataDir);
      assert.strictEqual(queuedCount, 1);

      const pipelineContent = fs.readFileSync(path.join(tmpDataDir, 'data', 'pipeline.md'), 'utf8');
      assert.ok(pipelineContent.includes('## Pending'));
      assert.ok(pipelineContent.includes('https://www.linkedin.com/jobs/view/88112233'));
      assert.ok(pipelineContent.includes('<!-- gate:PASS -->'));
    } finally {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });

  // ── 5. Read-Only Reply Classification ──────────────────────────────────────
  it('accurately classifies employer reply messages across all 5 categories', () => {
    // 1. Interview Invitation
    assert.strictEqual(
      classifyReplyEmail('Invitation to interview: Financial Analyst', 'We would like to schedule a video call with you.', 'talent@monzo.com'),
      'INTERVIEW_INVITATION'
    );

    // 2. Offer
    assert.strictEqual(
      classifyReplyEmail('Offer of Employment — Sai Kumar Rachakonda', 'We are delighted to offer you the position of Financial Analyst.', 'hr@begbies.com'),
      'OFFER'
    );

    // 3. Action Required
    assert.strictEqual(
      classifyReplyEmail('Action required: Right to work check', 'Please complete your document verification task before next week.', 'onboarding@monzo.com'),
      'ACTION_REQUIRED'
    );

    // 4. Rejection
    assert.strictEqual(
      classifyReplyEmail('Update on your application', 'Unfortunately we will not be moving forward with your candidacy at this time.', 'noreply@greenhouse.io'),
      'REJECTION'
    );

    // 5. Acknowledgement
    assert.strictEqual(
      classifyReplyEmail('Application received: Financial Analyst', 'Thank you for your application to Monzo Bank.', 'jobs@monzo.com'),
      'ACKNOWLEDGEMENT'
    );

    // 6. Unknown / Non-application email
    assert.strictEqual(
      classifyReplyEmail('Weekly Newsletter — FinTech Weekly', 'Top stories from the London fintech ecosystem.', 'news@fintechweekly.com'),
      'UNKNOWN'
    );
  });
});
