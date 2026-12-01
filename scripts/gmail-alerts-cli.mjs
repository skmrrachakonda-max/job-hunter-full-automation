#!/usr/bin/env node
// @ts-check
import { runGmailAlertsScout } from '../lib/uk/gmail-alerts.mjs';
import { getCareerOpsRoot } from '../path-resolver.mjs';
import { flagValue, hasFlag } from '../lib/cli-flags.mjs';

const args = process.argv.slice(2);
const isDryRun = hasFlag(args, '--dry-run') || process.env.CAREER_OPS_DRY_RUN === '1';
const dataRoot = process.env.CAREER_OPS_ROOT || getCareerOpsRoot();
const maxMessages = Number(flagValue(args, '--max-messages')) || 25;

async function run() {
  if (isDryRun) {
    const mockResult = {
      status: 'SUCCESS',
      alertsScanned: 5,
      urlsExtracted: 8,
      ukPassed: 3,
      queued: 3,
      dryRun: true,
    };
    console.log(JSON.stringify(mockResult));
    return;
  }

  try {
    const res = await runGmailAlertsScout({ dataRoot, maxMessages });
    console.log(JSON.stringify(res));
  } catch (err) {
    console.log(JSON.stringify({
      status: 'FAILED',
      error: err.message,
      alertsScanned: 0,
      urlsExtracted: 0,
      ukPassed: 0,
      queued: 0,
    }));
  }
}

run();
