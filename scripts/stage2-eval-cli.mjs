#!/usr/bin/env node
// @ts-check
import { evaluatePipelinePending } from '../lib/uk/stage2-evaluator.mjs';
import { flagValue, hasFlag } from '../lib/cli-flags.mjs';

const args = process.argv.slice(2);
const pipelinePath = flagValue(args, '--pipeline') || 'C:\\CareerOpsData\\data\\pipeline.md';
const ledgerPath = flagValue(args, '--ledger') || 'C:\\CareerOpsData\\data\\applications.json';
const profilePath = flagValue(args, '--profile') || 'C:\\CareerOpsData\\config\\profile.yml';
const maxEvalRaw = flagValue(args, '--max-eval');
const maxEval = maxEvalRaw ? Number(maxEvalRaw) : Infinity;
const dryRun = hasFlag(args, '--dry-run') || process.env.CAREER_OPS_DRY_RUN === '1';

try {
  const result = evaluatePipelinePending({
    pipelinePath,
    ledgerPath,
    profilePath,
    maxEval,
    dryRun,
    syncPipeline: !dryRun,
  });

  console.log(JSON.stringify({
    status: 'COMPLETED',
    totalPending: result.totalPending,
    evaluated: result.evaluated,
    shortlisted: result.shortlisted,
    rejectedFilter: result.rejectedFilter,
    roles: result.roles.map((r) => ({
      roleId: r.roleId,
      title: r.title,
      company: r.company,
      location: r.location,
      salary: r.salary,
      matchScore: r.matchScore,
      status: r.status,
      filterReason: r.filterReason,
      sourceUrl: r.sourceUrl,
    })),
  }));
} catch (err) {
  console.error(JSON.stringify({ status: 'FAILED', error: err.message }));
  process.exit(1);
}
