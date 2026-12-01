// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { loadYaml } from '../yaml-document.mjs';
import { sanitizeUntrustedText } from './sanitize-jd.mjs';
import { evaluateUkGates } from './uk-gates.mjs';
import { upsertApplicationRecord, syncStatusToPipelineMd } from './applications-ledger.mjs';

const NON_GBP_CURRENCY_RX = /\b(CAD|USD|EUR|AUD|SGD|CHF|INR|JPY|NZD)\b|[€$₹]/i;
const SOLICITOR_PQE_RX = /\b(solicitor|barrister|pqe|\d+\s*\+?\s*pqe|qualified\s+lawyer|legal\s+counsel|associate\s+solicitor)\b/i;
const FOREIGN_LANG_RX = /\b(mandarin|cantonese|french|german|spanish|italian|japanese|korean|arabic|russian|portuguese|dutch)\s+speaking\b|\bfluent\s+(?:in\s+)?(mandarin|cantonese|french|german|spanish|italian|japanese|korean|arabic|russian|portuguese|dutch)\b/i;

/**
 * Parses `## Pending` entries from pipeline.md.
 * @param {string} pipelinePath
 * @returns {Array<object>}
 */
export function parsePendingPipelineRoles(pipelinePath) {
  if (!fs.existsSync(pipelinePath)) return [];
  const raw = fs.readFileSync(pipelinePath, 'utf8');
  const lines = raw.split(/\r?\n/);

  let inPending = false;
  const roles = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+Pending\b/i.test(trimmed)) {
      inPending = true;
      continue;
    }
    if (/^##\s+/.test(trimmed) && !/^##\s+Pending\b/i.test(trimmed)) {
      inPending = false;
      continue;
    }
    if (!inPending) continue;

    // Format A: `- [ ] https://... | Company | Title | Location | Salary`
    const mPlain = trimmed.match(/^- \[ \]\s+(https?:\/\/\S+)(.*)$/);
    // Format B: `- [ ] **Title at Company** — Source ([Listing](https://...))` (from Gmail Alerts)
    const mMarkdown = !mPlain
      ? trimmed.match(/^- \[ \]\s+\*\*(.+?)\*\*(?:\s+—\s+([^\(]+))?.*\(\[[^\]]*\]\((https?:\/\/[^\s)]+)\)\)/)
      : null;

    if (!mPlain && !mMarkdown) continue;

    let sourceUrl, company, title, location, salary;
    if (mPlain) {
      sourceUrl = mPlain[1].trim();
      const rest = mPlain[2] || '';
      const parts = rest.split('|').map((s) => s.trim()).filter(Boolean);

      company = parts[0] || 'Unknown Company';
      title = parts[1] || 'Unknown Role';
      location = parts[2] || 'London';
      salary = '';
      for (const p of parts.slice(3)) {
        if (!/^posted:/i.test(p) && !/^\[/.test(p)) {
          salary = p;
          break;
        }
      }
    } else {
      const headline = mMarkdown[1].trim();
      sourceUrl = mMarkdown[3].trim();
      const atIdx = headline.lastIndexOf(' at ');
      title = atIdx > 0 ? headline.slice(0, atIdx).trim() : headline;
      company = atIdx > 0 ? headline.slice(atIdx + 4).trim() : (mMarkdown[2] || 'Unknown Company').trim();
      location = 'London';
      salary = '';
    }

    const idMatch = sourceUrl.match(/\/(\d+)(?:[/?#]|$)/) || sourceUrl.match(/jk=([a-f0-9]+)/i);
    const roleId = idMatch ? idMatch[1] : `role-${Buffer.from(sourceUrl).toString('base64url').slice(0, 12)}`;

    roles.push({
      roleId,
      title,
      company,
      location,
      salary,
      sourceUrl,
      rawLine: trimmed,
    });
  }

  return roles;
}

/**
 * Evaluates a single pending role against currency, language, solicitor/PQE, and UK compliance gates.
 * @param {object} role
 * @param {object} profile
 * @returns {{ status: 'SHORTLISTED'|'PENDING'|'REJECTED_FILTER', matchScore: number, filterReason: string|null }}
 */
export function evaluatePendingRole(role, profile = {}) {
  const combinedText = `${role.title} ${role.company} ${role.location} ${role.salary}`;
  const sanitized = sanitizeUntrustedText(combinedText);

  if (sanitized.canaryFlagged) {
    return {
      status: 'REJECTED_FILTER',
      matchScore: 0,
      filterReason: 'AI_CANARY_FLAGGED',
    };
  }

  // 1. Non-GBP currency check (e.g. CAD, USD)
  if (role.salary && NON_GBP_CURRENCY_RX.test(role.salary)) {
    return {
      status: 'REJECTED_FILTER',
      matchScore: 1.0,
      filterReason: `NON_GBP_CURRENCY (${role.salary})`,
    };
  }

  // 2. Solicitor / PQE-only roles
  if (SOLICITOR_PQE_RX.test(role.title)) {
    return {
      status: 'REJECTED_FILTER',
      matchScore: 1.0,
      filterReason: 'SOLICITOR_PQE_ONLY',
    };
  }

  // 3. Unrequested foreign language requirements
  if (FOREIGN_LANG_RX.test(role.title)) {
    return {
      status: 'REJECTED_FILTER',
      matchScore: 1.0,
      filterReason: 'UNREQUESTED_FOREIGN_LANGUAGE',
    };
  }

  // 4. UK Compliance Gates
  const salaryNums = (role.salary || '').match(/\d[\d,]*/g)?.map((n) => Number(n.replace(/,/g, ''))) || [];
  const salaryObj = salaryNums.length > 0 && !NON_GBP_CURRENCY_RX.test(role.salary || '')
    ? { currency: 'GBP', min: salaryNums[0], max: salaryNums[salaryNums.length - 1], period: salaryNums[0] < 1000 ? 'DAILY' : 'ANNUAL' }
    : null;

  const ukEval = evaluateUkGates(
    {
      title: role.title,
      location: role.location,
      salary: salaryObj,
      description: sanitized.sanitizedText,
    },
    profile,
    { canaryFlagged: sanitized.canaryFlagged }
  );

  if (ukEval.status === 'FAIL') {
    return {
      status: 'REJECTED_FILTER',
      matchScore: 1.5,
      filterReason: `UK_GATE_FAIL: ${ukEval.flags.join(', ')}`,
    };
  }

  // 5. Score archetype fit (0.0 - 5.0)
  let score = 3.2;
  const titleLower = role.title.toLowerCase();
  const locLower = role.location.toLowerCase();

  if (/\b(financial\s+analyst|fp&a|systems\s+analyst|data\s+reporting)\b/.test(titleLower)) score += 1.0;
  else if (/\b(credit\s+analyst)\b/.test(titleLower)) score += 0.8;
  else if (/\b(insolvency\s+administrator|restructuring\s+administrator|insolvency\s+investigator)\b/.test(titleLower)) score += 0.9;
  else if (/\b(assistant\s+manager)\b/.test(titleLower)) score += 0.3;

  if (/\b(graduate|junior)\b/.test(titleLower)) score += 0.4;
  if (/\b(senior)\b/.test(titleLower)) score -= 0.4;

  if (/london|ec\d|wc\d|canary\s+wharf|city\s+of\s+london/.test(locLower)) score += 0.3;
  if (salaryObj && salaryObj.max >= 35000) score += 0.2;

  const roundedScore = Math.min(5.0, Math.max(0.0, Math.round(score * 10) / 10));

  return {
    status: roundedScore >= 4.0 ? 'SHORTLISTED' : 'PENDING',
    matchScore: roundedScore,
    filterReason: null,
  };
}

/**
 * Evaluates all ## Pending roles from pipeline.md and updates applications.json (+ syncs pipeline.md).
 * @param {object} [options]
 * @returns {{ totalPending: number, evaluated: number, shortlisted: number, rejectedFilter: number, roles: Array<object> }}
 */
export function evaluatePipelinePending({
  pipelinePath = 'C:\\CareerOpsData\\data\\pipeline.md',
  ledgerPath = 'C:\\CareerOpsData\\data\\applications.json',
  profilePath = 'C:\\CareerOpsData\\config\\profile.yml',
  maxEval = Infinity,
  dryRun = false,
  syncPipeline = !dryRun,
  useLock = true,
} = {}) {
  let profile = {};
  if (fs.existsSync(profilePath)) {
    try {
      profile = loadYaml(fs.readFileSync(profilePath, 'utf8')) || {};
    } catch {
      profile = {};
    }
  }

  const pending = parsePendingPipelineRoles(pipelinePath);
  const slice = Number.isFinite(maxEval) ? pending.slice(0, maxEval) : pending;

  let shortlisted = 0;
  let rejectedFilter = 0;
  const evaluatedRoles = [];

  for (const role of slice) {
    const evalRes = evaluatePendingRole(role, profile);
    if (evalRes.status === 'SHORTLISTED') shortlisted++;
    if (evalRes.status === 'REJECTED_FILTER') rejectedFilter++;

    const stored = upsertApplicationRecord(
      ledgerPath,
      {
        roleId: role.roleId,
        title: role.title,
        company: role.company,
        location: role.location,
        salary: role.salary,
        sourceUrl: role.sourceUrl,
        matchScore: evalRes.matchScore,
        filterReason: evalRes.filterReason,
        status: evalRes.status,
      },
      { useLock }
    );

    if (syncPipeline && evalRes.status === 'REJECTED_FILTER') {
      syncStatusToPipelineMd(pipelinePath, role.sourceUrl, 'REJECTED_FILTER', evalRes.filterReason || '');
    }

    evaluatedRoles.push(stored);
  }

  return {
    totalPending: pending.length,
    evaluated: evaluatedRoles.length,
    shortlisted,
    rejectedFilter,
    roles: evaluatedRoles,
  };
}
