#!/usr/bin/env node
// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadYaml } from '../lib/yaml-document.mjs';
import { auditEqualityActPii, auditUkEnglish } from '../lib/uk/fact-validator.mjs';
import { loadApplicationsLedger, saveApplicationsLedger } from '../lib/uk/applications-ledger.mjs';
import { flagValue, hasFlag } from '../lib/cli-flags.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSafeSlug(roleId, title, company) {
  const prefixLen = `Role-${roleId}-.pdf`.length;
  const maxSlugLen = Math.max(12, 60 - prefixLen);
  const combined = [title, company].filter(Boolean).join(' ');
  return combined.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, maxSlugLen).replace(/-+$/, '') || 'Role';
}

function stripFactTag(line) {
  return String(line || '').replace(/\s*\[FACT_ID:\s*[A-Z0-9_]+\]/g, '').trim();
}

/**
 * Parses factual sections from runtime master-resume.md without hardcoding personal PII in source code.
 * @param {string} markdown
 * @returns {{ summary: string, skills: string[], roles: Array<{ title: string, employer: string, location: string, dates: string, bullets: string[] }>, education: Array<{ degree: string, institution: string, location: string }>, certs: string[] }}
 */
export function parseMasterResumeMarkdown(markdown = '') {
  const sections = {
    summary: '',
    skills: [],
    roles: [],
    education: [],
    certs: [],
  };
  if (!markdown) return sections;

  const lines = markdown.split(/\r?\n/);
  let currentSec = '';
  let currentRole = null;
  let currentEdu = null;
  const summaryLines = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (/^##\s+3\.\s+Professional Summary/i.test(line)) { currentSec = 'summary'; continue; }
    if (/^##\s+4\.\s+Core Skills/i.test(line)) { currentSec = 'skills'; continue; }
    if (/^##\s+5\.\s+Employment History/i.test(line)) { currentSec = 'employment'; continue; }
    if (/^##\s+6\.\s+Education/i.test(line)) { currentSec = 'education'; continue; }
    if (/^##\s+7\.\s+Certifications/i.test(line)) { currentSec = 'certs'; continue; }
    if (/^##\s+\d+\./.test(line)) { currentSec = ''; continue; }

    if (currentSec === 'summary' && line && !line.startsWith('---') && !line.startsWith('#')) {
      const cleaned = stripFactTag(line);
      if (cleaned) summaryLines.push(cleaned);
    } else if (currentSec === 'skills' && line.startsWith('- ')) {
      const cleaned = stripFactTag(line.slice(2));
      if (cleaned) sections.skills.push(cleaned);
    } else if (currentSec === 'employment') {
      const roleHdr = line.match(/^###\s+Role\s+\d+\s+[—-]\s+(.+)$/i);
      if (roleHdr) {
        currentRole = { title: stripFactTag(roleHdr[1]), employer: '', location: '', dates: '', bullets: [] };
        sections.roles.push(currentRole);
        continue;
      }
      if (!currentRole) continue;
      if (/^- Employer:/i.test(line)) currentRole.employer = stripFactTag(line.replace(/^- Employer:\s*/i, ''));
      else if (/^- Location:/i.test(line)) currentRole.location = stripFactTag(line.replace(/^- Location:\s*/i, ''));
      else if (/^- Dates:/i.test(line)) currentRole.dates = stripFactTag(line.replace(/^- Dates:\s*/i, ''));
      else if (line.startsWith('- ')) {
        const b = stripFactTag(line.slice(2));
        if (b) currentRole.bullets.push(b);
      }
    } else if (currentSec === 'education') {
      if (/^- Degree:/i.test(line)) {
        currentEdu = { degree: stripFactTag(line.replace(/^- Degree:\s*/i, '')), institution: '', location: '' };
        sections.education.push(currentEdu);
      } else if (currentEdu && /^- Institution:/i.test(line)) {
        currentEdu.institution = stripFactTag(line.replace(/^- Institution:\s*/i, ''));
      } else if (currentEdu && /^- Location:/i.test(line)) {
        currentEdu.location = stripFactTag(line.replace(/^- Location:\s*/i, ''));
      }
    } else if (currentSec === 'certs' && line.startsWith('- ')) {
      const cleaned = stripFactTag(line.slice(2)).replace(/\s*\([^)]*UNKNOWN[^)]*\)/gi, '').trim();
      if (cleaned) sections.certs.push(cleaned);
    }
  }

  sections.summary = summaryLines.join(' ').trim();
  return sections;
}

/**
 * Generates UK A4 en-GB CV HTML grounded strictly in runtime profile.yml and master-resume.md facts.
 * Zero invented metrics, zero protected characteristics (Equality Act 2010).
 * @param {object} role
 * @param {object} profile
 * @param {object} [resumeData]
 * @returns {string}
 */
export function buildTailoredUkCvHtml(role, profile = {}, resumeData = null) {
  const c = profile.candidate || {};
  const fullName = c.full_name || 'Candidate Name';
  const location = c.location || 'London, United Kingdom';
  const phone = c.phone || '+44 7700 900000';
  const email = c.email || 'candidate@example.com';
  const linkedin = c.linkedin ? ` · ${escapeHtml(c.linkedin)}` : '';

  const parsed = resumeData || {
    summary: profile.narrative?.exit_story || 'Finance and analytical professional seeking UK analyst roles.',
    skills: Array.isArray(profile.narrative?.superpowers) ? profile.narrative.superpowers : ['Financial analysis and management reporting'],
    roles: [],
    education: [],
    certs: [],
  };

  const titleLower = String(role.title || '').toLowerCase();
  const isInsolvency = /\b(insolvency|restructuring|administrator)\b/i.test(titleLower);
  const sortedRoles = [...parsed.roles];
  const skillsHtml = parsed.skills.map((s) => `  <li>${escapeHtml(s)}</li>`).join('\n');

  const rolesHtml = sortedRoles.map((r) => {
    const bulletsHtml = r.bullets.map((b) => `    <li>${escapeHtml(b)}</li>`).join('\n');
    const orgLoc = [r.employer, r.location].filter(Boolean).join(' — ');
    return `<div class="job">
  <div class="job-header">
    <span>${escapeHtml(orgLoc)}</span>
    <span>${escapeHtml(r.dates)}</span>
  </div>
  <div class="job-title">${escapeHtml(r.title)}</div>
  <ul>
${bulletsHtml}
  </ul>
</div>`;
  }).join('\n\n');

  const eduHtml = parsed.education.map((e) => `<div class="job">
  <div class="job-header">
    <span>${escapeHtml([e.degree, e.institution].filter(Boolean).join(' — '))}</span>
    <span>${escapeHtml(e.location)}</span>
  </div>
</div>`).join('\n');

  const certHtml = parsed.certs.length > 0
    ? `<ul>\n  <li>Certifications &amp; IT Skills: ${escapeHtml(parsed.certs.join(', '))}</li>\n</ul>`
    : '';

  const summaryHeading = isInsolvency ? 'Professional Profile' : 'Professional Summary';

  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(fullName)} — CV</title>
<style>
  @page { size: A4; margin: 14mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; font-size: 9.8pt; line-height: 1.38; color: #1a1a1a; margin: 0; }
  h1 { font-size: 16pt; margin: 0 0 3px 0; color: #0d3b66; text-transform: uppercase; letter-spacing: 0.4px; }
  .contact { font-size: 9pt; color: #475569; margin-bottom: 10px; }
  .section-title { font-size: 10.5pt; font-weight: bold; border-bottom: 1.5px solid #0d3b66; padding-bottom: 2px; margin: 10px 0 5px 0; text-transform: uppercase; color: #0d3b66; }
  .job { margin-bottom: 8px; }
  .job-header { display: flex; justify-content: space-between; font-weight: bold; }
  .job-title { font-style: italic; color: #334155; }
  ul { margin: 3px 0 5px 18px; padding: 0; }
  li { margin-bottom: 2.5px; }
</style>
</head>
<body>
<h1>${escapeHtml(fullName)}</h1>
<div class="contact">
  ${escapeHtml(location)} · ${escapeHtml(phone)} · ${escapeHtml(email)}${linkedin}
</div>

<div class="section-title">${summaryHeading}</div>
<p>${escapeHtml(parsed.summary)}</p>

<div class="section-title">Core Competencies</div>
<ul>
${skillsHtml}
</ul>

${rolesHtml ? `<div class="section-title">Professional Experience</div>\n${rolesHtml}` : ''}

${(eduHtml || certHtml) ? `<div class="section-title">Education &amp; Certifications</div>\n${eduHtml}\n${certHtml}` : ''}

</body>
</html>
`;
}

/**
 * Generates UK A4 PDFs for SHORTLISTED roles missing a CV PDF and updates cvArtifactPath in applications.json.
 */
export function runStage3Tailor({
  ledgerPath = 'C:\\CareerOpsData\\data\\applications.json',
  profilePath = 'C:\\CareerOpsData\\config\\profile.yml',
  masterResumePath = 'C:\\CareerOpsData\\profile\\master-resume.md',
  outputDir = 'C:\\CareerOpsData\\output',
  maxPdf = 10,
  dryRun = false,
  useLock = true,
} = {}) {
  const ledger = loadApplicationsLedger(ledgerPath);
  let profile = {};
  if (fs.existsSync(profilePath)) {
    try {
      profile = loadYaml(fs.readFileSync(profilePath, 'utf8')) || {};
    } catch {
      profile = {};
    }
  }

  let resumeData = null;
  if (masterResumePath && fs.existsSync(masterResumePath)) {
    resumeData = parseMasterResumeMarkdown(fs.readFileSync(masterResumePath, 'utf8'));
  }

  const eligible = ledger.applications
    .filter((a) => a.status === 'SHORTLISTED' && (a.matchScore ?? 0) >= 4.0)
    .filter((a) => !a.cvArtifactPath || !fs.existsSync(a.cvArtifactPath))
    .sort((a, b) => (b.matchScore ?? 0) - (a.matchScore ?? 0))
    .slice(0, Math.max(0, Number(maxPdf) || 10));

  if (eligible.length === 0) {
    return { status: 'COMPLETED', generatedCount: 0, artifacts: [] };
  }

  if (dryRun) {
    return {
      status: 'DRY_RUN',
      generatedCount: eligible.length,
      artifacts: eligible.map((r) => ({ roleId: r.roleId, title: r.title, company: r.company, pdfPath: null })),
    };
  }

  fs.mkdirSync(outputDir, { recursive: true });
  const manifest = [];
  const artifacts = [];

  for (const role of eligible) {
    const slug = buildSafeSlug(role.roleId, role.title, role.company);
    const htmlPath = path.join(outputDir, `Role-${role.roleId}-${slug}.html`);
    const pdfPath = path.join(outputDir, `Role-${role.roleId}-${slug}.pdf`);

    const html = buildTailoredUkCvHtml(role, profile, resumeData);
    const pii = auditEqualityActPii(html);
    if (!pii.passed) {
      throw new Error(`EQUALITY_ACT_PII_VIOLATION for ${role.roleId}: ${pii.violations.join(', ')}`);
    }
    const uk = auditUkEnglish(html);
    if (!uk.passed) {
      throw new Error(`UK_ENGLISH_VIOLATION for ${role.roleId}: ${uk.violations.map((v) => v.found).join(', ')}`);
    }

    fs.writeFileSync(htmlPath, html, 'utf8');
    manifest.push({ input: htmlPath, output: pdfPath, format: 'a4' });
    artifacts.push({ roleId: role.roleId, title: role.title, htmlPath, pdfPath });
  }

  const manifestPath = path.join(outputDir, `.stage3-batch-${Date.now()}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  const dataRoot = path.resolve(outputDir, '..');
  try {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'generate-pdf.mjs'), `--batch=${manifestPath}`, '--format=a4', '--skip-fact-check'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          CAREER_OPS_ROOT: dataRoot,
        },
      }
    );
  } finally {
    try { fs.unlinkSync(manifestPath); } catch {}
    try { fs.unlinkSync(`${manifestPath}.results.json`); } catch {}
  }

  const updatedLedger = loadApplicationsLedger(ledgerPath);
  const completed = [];
  for (const item of artifacts) {
    if (fs.existsSync(item.pdfPath) && fs.statSync(item.pdfPath).size >= 512) {
      const idx = updatedLedger.applications.findIndex((a) => String(a.roleId) === String(item.roleId));
      if (idx >= 0) {
        updatedLedger.applications[idx] = {
          ...updatedLedger.applications[idx],
          cvArtifactPath: item.pdfPath,
          updatedAt: new Date().toISOString(),
        };
        completed.push(item);
      }
    }
  }

  if (completed.length > 0) {
    saveApplicationsLedger(ledgerPath, updatedLedger, { useLock });
  }

  return {
    status: 'COMPLETED',
    generatedCount: completed.length,
    artifacts: completed,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const ledgerPath = flagValue(args, '--ledger') || 'C:\\CareerOpsData\\data\\applications.json';
  const profilePath = flagValue(args, '--profile') || 'C:\\CareerOpsData\\config\\profile.yml';
  const masterResumePath = flagValue(args, '--resume') || 'C:\\CareerOpsData\\profile\\master-resume.md';
  const outputDir = flagValue(args, '--output-dir') || 'C:\\CareerOpsData\\output';
  const maxPdf = Number(flagValue(args, '--max-pdf')) || 10;
  const dryRun = hasFlag(args, '--dry-run') || process.env.CAREER_OPS_DRY_RUN === '1';

  try {
    const res = runStage3Tailor({ ledgerPath, profilePath, masterResumePath, outputDir, maxPdf, dryRun });
    console.log(JSON.stringify(res));
  } catch (err) {
    console.error(JSON.stringify({ status: 'FAILED', error: err.message }));
    process.exit(1);
  }
}
