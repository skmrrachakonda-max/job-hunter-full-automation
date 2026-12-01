// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { acquireRunLock } from './lock.mjs';

export const DEFAULT_APPLICATIONS_PATH = 'C:\\CareerOpsData\\data\\applications.json';
export const DEFAULT_LEDGER_LOCK_PATH = 'C:\\CareerOpsData\\data\\applications.lock';
export const DEFAULT_PIPELINE_PATH = 'C:\\CareerOpsData\\data\\pipeline.md';

export const VALID_STATUSES = new Set([
  'PENDING',
  'SHORTLISTED',
  'SUBMITTED',
  'NEEDS_MANUAL_ACTION',
  'REJECTED_FILTER',
  'INTERVIEW_REPLY',
]);

/**
 * Loads the applications ledger from disk. Returns empty structure if missing.
 * @param {string} [ledgerPath]
 * @returns {{ schemaVersion: number, updatedAt: string, applications: Array<object> }}
 */
export function loadApplicationsLedger(ledgerPath = DEFAULT_APPLICATIONS_PATH) {
  if (!fs.existsSync(ledgerPath)) {
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      applications: [],
    };
  }
  const raw = fs.readFileSync(ledgerPath, 'utf8').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(raw);
  return {
    schemaVersion: parsed.schemaVersion || 1,
    updatedAt: parsed.updatedAt || new Date().toISOString(),
    applications: Array.isArray(parsed.applications) ? parsed.applications : [],
  };
}

/**
 * Atomically saves the applications ledger using temp-file write + rename under lock.
 * @param {string} ledgerPath
 * @param {{ schemaVersion?: number, updatedAt?: string, applications: Array<object> }} data
 * @param {object} [options]
 */
export function saveApplicationsLedger(ledgerPath = DEFAULT_APPLICATIONS_PATH, data, { lockPath = null, useLock = true } = {}) {
  const dir = path.dirname(ledgerPath);
  fs.mkdirSync(dir, { recursive: true });

  const resolvedLock = lockPath || path.join(dir, 'applications.lock');
  const lock = useLock ? acquireRunLock(resolvedLock, { cmdFingerprint: 'applications-ledger-write' }) : null;

  try {
    const payload = {
      schemaVersion: data.schemaVersion || 1,
      updatedAt: new Date().toISOString(),
      applications: Array.isArray(data.applications) ? data.applications : [],
    };

    const tmpPath = `${ledgerPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, ledgerPath);
  } finally {
    if (lock) lock.release();
  }
}

/**
 * Upserts a role record into applications.json by roleId or sourceUrl.
 * Preserves existing SUBMITTED / INTERVIEW_REPLY states unless explicitly overridden.
 * @param {string} ledgerPath
 * @param {object} record
 * @param {object} [options]
 * @returns {object} Updated record
 */
export function upsertApplicationRecord(ledgerPath = DEFAULT_APPLICATIONS_PATH, record, options = {}) {
  if (!record || (!record.roleId && !record.sourceUrl)) {
    throw new Error('Application record must include roleId or sourceUrl');
  }
  const status = record.status || 'PENDING';
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`Invalid application status: ${status}`);
  }

  const ledger = loadApplicationsLedger(ledgerPath);
  const idx = ledger.applications.findIndex(
    (a) => (record.roleId && a.roleId === record.roleId) || (record.sourceUrl && a.sourceUrl === record.sourceUrl)
  );

  const now = new Date().toISOString();
  let merged;
  if (idx >= 0) {
    const existing = ledger.applications[idx];
    const preserveTerminal =
      (existing.status === 'SUBMITTED' || existing.status === 'INTERVIEW_REPLY') &&
      (status === 'PENDING' || status === 'SHORTLISTED') &&
      !options.forceStatus;

    merged = {
      ...existing,
      ...record,
      status: preserveTerminal ? existing.status : status,
      submittedAt: record.submittedAt ?? existing.submittedAt ?? null,
      submissionMethod: record.submissionMethod ?? existing.submissionMethod ?? null,
      errorDetail: record.errorDetail !== undefined ? record.errorDetail : (existing.errorDetail ?? null),
      updatedAt: now,
    };
    ledger.applications[idx] = merged;
  } else {
    merged = {
      roleId: String(record.roleId || ''),
      title: record.title || '',
      company: record.company || '',
      location: record.location || '',
      salary: record.salary || '',
      sourceUrl: record.sourceUrl || '',
      matchScore: typeof record.matchScore === 'number' ? record.matchScore : null,
      filterReason: record.filterReason ?? null,
      cvArtifactPath: record.cvArtifactPath ?? null,
      status,
      submittedAt: record.submittedAt ?? null,
      submissionMethod: record.submissionMethod ?? null,
      errorDetail: record.errorDetail ?? null,
      replyMetadata: record.replyMetadata ?? null,
      updatedAt: now,
    };
    ledger.applications.push(merged);
  }

  saveApplicationsLedger(ledgerPath, ledger, options);
  return merged;
}

/**
 * Transitions a role's status atomically in applications.json and optionally syncs to pipeline.md.
 * @param {string} ledgerPath
 * @param {string} roleIdOrUrl
 * @param {string} newStatus
 * @param {object} [extraFields]
 * @param {object} [options]
 * @returns {object|null}
 */
export function transitionApplicationStatus(ledgerPath, roleIdOrUrl, newStatus, extraFields = {}, options = {}) {
  if (!VALID_STATUSES.has(newStatus)) {
    throw new Error(`Invalid application status: ${newStatus}`);
  }
  const ledger = loadApplicationsLedger(ledgerPath);
  const idx = ledger.applications.findIndex(
    (a) => a.roleId === roleIdOrUrl || a.sourceUrl === roleIdOrUrl
  );
  if (idx < 0) return null;

  const updated = {
    ...ledger.applications[idx],
    ...extraFields,
    status: newStatus,
    updatedAt: new Date().toISOString(),
  };
  ledger.applications[idx] = updated;
  saveApplicationsLedger(ledgerPath, ledger, options);

  if (options.pipelinePath && updated.sourceUrl) {
    syncStatusToPipelineMd(options.pipelinePath, updated.sourceUrl, newStatus, extraFields.filterReason || extraFields.errorDetail || '');
  }

  return updated;
}

/**
 * Syncs a role's status back to pipeline.md (marks [x] and appends status tag).
 * @param {string} pipelinePath
 * @param {string} sourceUrl
 * @param {string} newStatus
 * @param {string} [note]
 * @returns {boolean}
 */
export function syncStatusToPipelineMd(pipelinePath = DEFAULT_PIPELINE_PATH, sourceUrl, newStatus, note = '') {
  if (!sourceUrl || !fs.existsSync(pipelinePath)) return false;

  const raw = fs.readFileSync(pipelinePath, 'utf8');
  const lines = raw.split(/\r?\n/);
  let changed = false;

  const isDone = ['SUBMITTED', 'NEEDS_MANUAL_ACTION', 'REJECTED_FILTER', 'INTERVIEW_REPLY'].includes(newStatus);
  const tag = note ? `[${newStatus}: ${note}]` : `[${newStatus}]`;

  const updatedLines = lines.map((line) => {
    if (!line.includes(sourceUrl)) return line;
    changed = true;
    let next = line;
    if (isDone) {
      next = next.replace(/^- \[ \]/, '- [x]');
    }
    // Strip any prior status tag
    next = next.replace(/\s*\[(?:PENDING|SHORTLISTED|SUBMITTED|NEEDS_MANUAL_ACTION|REJECTED_FILTER|INTERVIEW_REPLY)(?::[^\]]*)?\]\s*$/, '');
    return `${next} ${tag}`;
  });

  if (changed) {
    const tmpPath = `${pipelinePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, updatedLines.join('\n'), 'utf8');
    fs.renameSync(tmpPath, pipelinePath);
  }
  return changed;
}
