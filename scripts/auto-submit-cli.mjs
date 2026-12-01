#!/usr/bin/env node
// @ts-check
import { runBoundedAutoSubmit } from '../lib/uk/auto-submitter.mjs';
import { flagValue, hasFlag } from '../lib/cli-flags.mjs';

const args = process.argv.slice(2);
const ledgerPath = flagValue(args, '--ledger') || 'C:\\CareerOpsData\\data\\applications.json';
const pipelinePath = flagValue(args, '--pipeline') || 'C:\\CareerOpsData\\data\\pipeline.md';
const profilePath = flagValue(args, '--profile') || 'C:\\CareerOpsData\\config\\profile.yml';
const maxApply = Number(flagValue(args, '--max-apply')) || 5;
const roleIdsRaw = flagValue(args, '--role-ids');
const targetRoleIds = roleIdsRaw ? roleIdsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;
const dryRun = hasFlag(args, '--dry-run') || process.env.CAREER_OPS_DRY_RUN === '1';
const disableSubmit = hasFlag(args, '--disable-submit');

runBoundedAutoSubmit({
  ledgerPath,
  pipelinePath,
  profilePath,
  maxApply,
  dryRun,
  disableSubmit,
  targetRoleIds,
})
  .then((res) => {
    console.log(JSON.stringify(res));
  })
  .catch((err) => {
    console.error(JSON.stringify({ status: 'FAILED', error: err.message }));
    process.exit(1);
  });
