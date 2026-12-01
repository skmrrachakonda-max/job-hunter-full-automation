#!/usr/bin/env node
// @ts-check
import { runGmailReplyTracker, appendRepliesToBrief } from '../lib/uk/gmail-reply-tracker.mjs';
import { loadApplicationsLedger, transitionApplicationStatus } from '../lib/uk/applications-ledger.mjs';
import { flagValue, hasFlag } from '../lib/cli-flags.mjs';
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
const isDryRun = hasFlag(args, '--dry-run') || process.env.CAREER_OPS_DRY_RUN === '1';
const briefPath = flagValue(args, '--brief');
const ledgerPath = flagValue(args, '--ledger') || 'C:\\CareerOpsData\\data\\applications.json';
const maxMessages = Number(flagValue(args, '--max-messages')) || 30;

/**
 * Matches classified employer replies against applications.json and transitions status to INTERVIEW_REPLY.
 * @param {Array<object>} updates
 * @param {string} targetLedgerPath
 * @returns {number} Number of matched applications updated
 */
export function syncRepliesToLedger(updates, targetLedgerPath) {
  if (!updates || updates.length === 0 || !existsSync(targetLedgerPath)) return 0;
  const ledger = loadApplicationsLedger(targetLedgerPath);
  let updatedCount = 0;

  for (const u of updates) {
    if (!['INTERVIEW_INVITATION', 'OFFER', 'ACTION_REQUIRED', 'REJECTION'].includes(u.status)) {
      continue;
    }
    const text = `${u.subject || ''} ${u.from || ''} ${u.snippet || ''}`.toLowerCase();
    const matched = ledger.applications.find((app) => {
      const comp = (app.company || '').toLowerCase().trim();
      const title = (app.title || '').toLowerCase().trim();
      const compMatch = comp.length >= 3 && text.includes(comp.split(' ')[0]);
      const titleMatch = title.length >= 5 && text.includes(title);
      return compMatch || titleMatch;
    });

    if (matched) {
      transitionApplicationStatus(
        targetLedgerPath,
        matched.roleId,
        'INTERVIEW_REPLY',
        {
          replyMetadata: {
            classification: u.status,
            subject: u.subject || '',
            from: u.from || '',
            date: u.date || '',
          },
        }
      );
      updatedCount++;
    }
  }

  return updatedCount;
}

async function run() {
  if (isDryRun) {
    const mockUpdates = [
      {
        id: 'mock-msg-001',
        status: 'INTERVIEW_INVITATION',
        subject: 'Invitation to Video Interview — Financial Analyst',
        from: 'talent@monzo.com',
        date: '2026-11-24',
        snippet: 'We were impressed with your application and would like to invite you to an interview.',
      },
      {
        id: 'mock-msg-002',
        status: 'ACKNOWLEDGEMENT',
        subject: 'Application Received: Junior Insolvency Administrator',
        from: 'recruitment@begbies.com',
        date: '2026-11-24',
        snippet: 'Thank you for your application to Begbies Traynor.',
      },
    ];

    if (briefPath && existsSync(briefPath)) {
      appendRepliesToBrief(mockUpdates, briefPath);
    }

    const ledgerUpdated = hasFlag(args, '--ledger') ? syncRepliesToLedger(mockUpdates, ledgerPath) : 0;

    console.log(JSON.stringify({
      status: 'SUCCESS',
      updatesFound: mockUpdates.length,
      ledgerUpdated,
      classifiedUpdates: mockUpdates,
      dryRun: true,
    }));
    return;
  }

  try {
    const res = await runGmailReplyTracker({ briefPath, maxMessages });
    const ledgerUpdated = syncRepliesToLedger(res.classifiedUpdates || [], ledgerPath);
    console.log(JSON.stringify({
      ...res,
      ledgerUpdated,
    }));
  } catch (err) {
    console.log(JSON.stringify({
      status: 'FAILED',
      error: err.message,
      updatesFound: 0,
      ledgerUpdated: 0,
      classifiedUpdates: [],
    }));
  }
}

if (process.argv[1] && process.argv[1].endsWith('gmail-reply-cli.mjs')) {
  run();
}
