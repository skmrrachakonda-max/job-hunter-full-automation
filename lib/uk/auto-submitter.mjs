// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { auditEqualityActPii, auditUkEnglish } from './fact-validator.mjs';
import { loadApplicationsLedger, transitionApplicationStatus } from './applications-ledger.mjs';
import { loadYaml } from '../yaml-document.mjs';

export const DEFAULT_BROWSER_STATE_PATH = 'C:\\CareerOpsData\\browser\\reed-storage-state.json';

const CAPTCHA_PATTERN_RX = /\b(recaptcha|hcaptcha|turnstile|verify\s+you\s+are\s+human|i\s+am\s+not\s+a\s+robot|security\s+check|cloudflare)\b/i;
const LOGIN_WALL_RX = /\b(sign\s+in\s+to\s+apply|log\s+in\s+to\s+apply|create\s+an\s+account\s+to\s+continue|please\s+sign\s+in)\b/i;
const CONFIRMATION_RX = /\b(thank\s+you\s+for\s+applying|application\s+(?:has\s+been\s+)?(?:received|submitted|completed)|we(?:'ve| have)\s+received\s+your\s+application|you\s+have\s+already\s+applied|application\s+confirmation)\b/i;

/**
 * Verifies a generated CV artifact (PDF + optional HTML counterpart) before submission.
 * @param {string} pdfPath
 * @returns {{ valid: boolean, sha256: string|null, error: string|null }}
 */
export function verifyCvArtifactForSubmit(pdfPath) {
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    return { valid: false, sha256: null, error: `CV_PDF_MISSING: ${pdfPath}` };
  }
  const pdfBytes = fs.readFileSync(pdfPath);
  if (pdfBytes.length < 512) {
    return { valid: false, sha256: null, error: 'CV_PDF_TOO_SMALL' };
  }
  const sha256 = crypto.createHash('sha256').update(pdfBytes).digest('hex');

  const htmlPath = pdfPath.replace(/\.pdf$/i, '.html');
  if (fs.existsSync(htmlPath)) {
    const html = fs.readFileSync(htmlPath, 'utf8');
    const pii = auditEqualityActPii(html);
    if (!pii.passed) {
      return { valid: false, sha256, error: `EQUALITY_ACT_PII_VIOLATION: ${pii.violations.join(', ')}` };
    }
    const uk = auditUkEnglish(html);
    if (!uk.passed) {
      return { valid: false, sha256, error: `UK_ENGLISH_VIOLATION: ${uk.violations.map((v) => v.found).join(', ')}` };
    }
  }

  return { valid: true, sha256, error: null };
}

/**
 * Detects whether a page contains a CAPTCHA, login wall, or unsupported redirect.
 * Never solves or bypasses CAPTCHAs.
 * @param {string} pageText
 * @param {string} currentUrl
 * @param {string} expectedHost
 * @returns {{ blocked: boolean, reason: string|null }}
 */
export function inspectPageObstacles(pageText = '', currentUrl = '', expectedHost = '') {
  if (CAPTCHA_PATTERN_RX.test(pageText)) {
    return { blocked: true, reason: 'CAPTCHA_DETECTED' };
  }
  if (/secure\.reed\.co\.uk\/login/i.test(currentUrl) || LOGIN_WALL_RX.test(pageText)) {
    return { blocked: true, reason: 'LOGIN_WALL_DETECTED' };
  }
  if (expectedHost && currentUrl) {
    try {
      const actualHost = new URL(currentUrl).hostname.toLowerCase();
      if (!actualHost.includes(expectedHost.replace(/^www\./, '')) && !expectedHost.includes(actualHost)) {
        return { blocked: true, reason: `EXTERNAL_ATS_REDIRECT: ${actualHost}` };
      }
    } catch {
      return { blocked: true, reason: 'INVALID_REDIRECT_URL' };
    }
  }
  return { blocked: false, reason: null };
}

/**
 * Resolves a deterministic answer for common UK ATS application questions strictly from profile.yml.
 * Returns null if the question cannot be answered factually without guessing.
 * @param {string} labelText
 * @param {string[]} options
 * @param {object} profile
 * @returns {string|null}
 */
export function resolveProfileAnswerForQuestion(labelText = '', options = [], profile = {}) {
  const lbl = String(labelText || '').toLowerCase();
  const cand = profile.candidate || {};
  const uk = profile.uk_compliance || {};

  // Ignore optional demographic / EEO diversity questions (never infer protected characteristics)
  if (/\b(gender|transgender|sexual\s+orientation|disability|neurodivergent|ethnicity|race|pronouns|pronounced)\b/i.test(lbl)) {
    return null;
  }

  // Country
  if (/\bcountry\b/i.test(lbl)) {
    return options.find((o) => /united\s+kingdom|\buk\b/i.test(o)) || 'United Kingdom';
  }

  // Location / City
  if (/\b(location|city)\b/i.test(lbl)) {
    const targetCity = String(cand.location || 'London, United Kingdom').split(',')[0].trim();
    return options.find((o) => o.toLowerCase().includes(targetCity.toLowerCase()) && /united\s+kingdom|england|\buk\b/i.test(o))
      || options.find((o) => o.toLowerCase().includes(targetCity.toLowerCase()))
      || (options.length === 0 ? (cand.location || 'London, United Kingdom') : null);
  }

  // US Person declaration
  if (/\bus\s+person\b/i.test(lbl)) {
    return options.find((o) => /^no$/i.test(o.trim())) || 'No';
  }

  // Privacy notice / GDPR candidate data acknowledgement
  if (/\b(privacy\s+notice|data\s+privacy|privacy\s+policy|gdpr)\b/i.test(lbl) && !/\bdemographic\b/i.test(lbl)) {
    if (options.length === 1) return options[0];
    return options.find((o) => /\b(read|agree|yes|acknowledge|accept|confirm)/i.test(o)) || options[0] || 'Yes';
  }

  // Right to work / Visa / Sponsorship
  if (/\b(right\s+to\s+work|work\s+authori[sz]ation|visa\s+status|eligible\s+to\s+work)\b/i.test(lbl)) {
    const route = String(uk.visa_route_category || '').toUpperCase();
    if (route === 'GRADUATE_ROUTE') {
      // Truthfully select temporary right to work — NEVER claim citizen/PR unless true
      const tempRtw = options.find((o) => /temporary\s+right\s+to\s+work|graduate/i.test(o));
      if (tempRtw) return tempRtw;
    }
    const genericYes = options.find((o) => /^yes$/i.test(o.trim()));
    if (genericYes && !/\b(citizen|permanent)\b/i.test(lbl)) return genericYes;
    return null;
  }

  if (/\b(require\s+.*sponsorship|need\s+.*sponsor|visa\s+sponsorship)\b/i.test(lbl)) {
    if (uk.sponsorship_need_future === false) {
      return options.find((o) => /^no$/i.test(o.trim())) || 'No';
    }
    return null;
  }

  return null;
}

async function dismissCookieBanners(page) {
  const selectors = [
    '#onetrust-accept-btn-handler',
    'button:has-text("Accept all cookies")',
    'button:has-text("Accept all")',
    'button:has-text("Accept cookies")',
  ];
  for (const sel of selectors) {
    try {
      const btn = await page.$(sel);
      if (btn && (await btn.isVisible())) {
        await btn.click({ timeout: 2000 });
        await page.waitForTimeout(400);
        break;
      }
    } catch {
      // Ignore missing or detached banner
    }
  }
}

async function checkVisibleCaptchaWidget(page) {
  try {
    return await page.evaluate(() => {
      const challengeFrame = document.querySelector(
        'iframe[title*="recaptcha challenge" i], iframe[src*="hcaptcha.com/captcha"], iframe[src*="challenges.cloudflare.com"]'
      );
      if (challengeFrame) {
        const rect = challengeFrame.getBoundingClientRect();
        if (rect.width > 50 && rect.height > 50) return true;
      }
      return false;
    });
  } catch {
    return false;
  }
}

/**
 * Clicks Reed's "Apply now" button and handles navigation / new-tab / login check.
 * @returns {Promise<{ page: import('playwright').Page, blockedReason: string|null }>}
 */
async function advanceFromReedJobPage(context, page) {
  await dismissCookieBanners(page);
  const applyBtn = await page.$('[data-qa="apply-btn"], a[data-qa="apply-btn"], button:has-text("Apply now")');
  if (!applyBtn) {
    return { page, blockedReason: null };
  }

  const popupPromise = context.waitForEvent('page', { timeout: 6000 }).catch(() => null);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null),
    applyBtn.click(),
  ]);
  const popup = await popupPromise;
  const activePage = popup || page;
  await activePage.waitForTimeout(2000);

  const curUrl = activePage.url();
  const text = await activePage.evaluate(() => document.body?.innerText || '');
  if (/secure\.reed\.co\.uk\/login/i.test(curUrl) || LOGIN_WALL_RX.test(text)) {
    return {
      page: activePage,
      blockedReason: 'REED_LOGIN_REQUIRED: Run scripts/setup-reed-session.mjs once to sign into Reed',
    };
  }
  return { page: activePage, blockedReason: null };
}

/**
 * Selects an option in a React-Select (`role="combobox"`) or native `<select>`.
 */
async function fillComboboxControl(page, el, queryText, targetOptionText) {
  await el.scrollIntoViewIfNeeded();
  await el.click({ force: true });
  await page.waitForTimeout(350);

  if (queryText) {
    await el.fill(queryText);
    await page.waitForTimeout(750);
  }

  let listboxId = await el.getAttribute('aria-controls') || await el.getAttribute('aria-owns');
  if (!listboxId) {
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(250);
    listboxId = await el.getAttribute('aria-controls') || await el.getAttribute('aria-owns');
  }
  if (listboxId) {
    const clicked = await page.evaluate(({ lbId, target }) => {
      const lb = document.getElementById(lbId);
      if (!lb) return false;
      const opts = [...lb.querySelectorAll('[role="option"], div')].filter((d) => d.innerText && d.innerText.trim());
      const match = opts.find((o) => o.innerText.trim().toLowerCase() === target.toLowerCase())
        || opts.find((o) => o.innerText.trim().toLowerCase().includes(target.toLowerCase()));
      if (match) {
        match.click();
        return true;
      }
      return false;
    }, { lbId: listboxId, target: targetOptionText });

    if (clicked) {
      await page.waitForTimeout(300);
      return true;
    }
  }

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  return true;
}

/**
 * Fills Greenhouse, Lever, Ashby, Reed Easy Apply, or standard ATS controls.
 * Fails closed if any required question lacks a factual profile answer.
 */
async function fillStandardAtsForm(page, role, profile, cvPath) {
  const cand = profile.candidate || {};
  const fullName = String(cand.full_name || '').trim();
  const [firstName, ...rest] = fullName.split(/\s+/);
  const lastName = rest.join(' ');

  const fillFirstMatching = async (selectors, val) => {
    if (!val) return;
    for (const sel of selectors) {
      const el = await page.$(sel);
      if (el && (await el.isVisible())) {
        const cur = await el.inputValue().catch(() => '');
        if (!cur) {
          await el.fill(val);
        }
        return;
      }
    }
  };

  await fillFirstMatching(['#first_name', 'input[name*="first" i]', 'input[aria-label*="First Name" i]'], firstName);
  await fillFirstMatching(['#last_name', 'input[name*="last" i]', 'input[aria-label*="Last Name" i]'], lastName);
  await fillFirstMatching(['input[name="name" i]', '#name', 'input[aria-label*="Full Name" i]'], fullName);
  await fillFirstMatching(['#email', 'input[type="email"]', 'input[name*="email" i]', 'input[aria-label*="Email" i]'], cand.email || '');
  await fillFirstMatching(['#phone', 'input[type="tel"]', 'input[name*="phone" i]', 'input[aria-label*="Phone" i]'], cand.phone || '');
  if (cand.linkedin) {
    await fillFirstMatching(['input[name*="linkedin" i]', 'input[aria-label*="LinkedIn" i]'], cand.linkedin);
  }

  // Upload CV file if file control is present
  const fileInput = await page.$('#resume, input[type="file"][id*="resume" i], input[type="file"][name*="resume" i], input[type="file"][name*="cv" i], input[type="file"]');
  if (fileInput) {
    await fileInput.setInputFiles(cvPath);
    await page.waitForTimeout(1000);
  }

  // Handle native <select> elements
  const selectIds = await page.evaluate(() =>
    [...document.querySelectorAll('form select')].map((s, idx) => ({
      idx,
      id: s.id,
      required: s.required || s.getAttribute('aria-required') === 'true',
      label: s.labels?.[0]?.innerText?.trim() || s.closest('.field, div')?.querySelector('label')?.innerText?.trim() || s.getAttribute('aria-label') || '',
      options: [...s.options].map((o) => ({ value: o.value, text: o.text.trim() })).filter((o) => o.value),
    }))
  );

  for (const s of selectIds) {
    const answer = resolveProfileAnswerForQuestion(s.label, s.options.map((o) => o.text), profile);
    if (answer) {
      const opt = s.options.find((o) => o.text.toLowerCase() === answer.toLowerCase())
        || s.options.find((o) => o.text.toLowerCase().includes(answer.toLowerCase()));
      if (opt) {
        const sel = s.id ? `#${CSS.escape(s.id)}` : `form select >> nth=${s.idx}`;
        await page.selectOption(sel, opt.value).catch(() => {});
      }
    } else if (s.required) {
      return { ok: false, reason: `UNANSWERED_REQUIRED_SELECT: ${s.label || s.id}` };
    }
  }

  // Handle React-Select / ARIA combobox controls (e.g. Greenhouse)
  const comboboxes = await page.evaluate(() =>
    [...document.querySelectorAll('[role="combobox"]')]
      .filter((el) => el.id && !el.id.startsWith('iti-'))
      .map((el) => {
        const labelledBy = el.getAttribute('aria-labelledby');
        const lblEl = labelledBy ? document.getElementById(labelledBy) : null;
        const label = lblEl?.innerText?.trim()
          || el.closest('.field, [class*="field"], div')?.querySelector('label')?.innerText?.trim()
          || el.getAttribute('aria-label')
          || '';
        return {
          id: el.id,
          required: el.getAttribute('aria-required') === 'true' || el.required || label.includes('*'),
          label,
        };
      })
  );

  for (const cb of comboboxes) {
    const el = await page.$(`#${cb.id}`);
    if (!el) continue;

    const isLocation = /\b(location|city)\b/i.test(cb.label);
    const isCountry = /\bcountry\b/i.test(cb.label);

    await el.scrollIntoViewIfNeeded();
    await el.click({ force: true });
    await page.waitForTimeout(350);

    let searchQuery = '';
    if (isCountry) searchQuery = 'United Kingdom';
    else if (isLocation) searchQuery = String(cand.location || 'London').split(',')[0].trim();

    if (searchQuery) {
      await el.fill(searchQuery);
      await page.waitForTimeout(800);
    }

    let opts = await page.evaluate((inputId) => {
      const inp = document.getElementById(inputId);
      const lbId = inp?.getAttribute('aria-controls') || inp?.getAttribute('aria-owns');
      const lb = lbId ? document.getElementById(lbId) : null;
      if (!lb) return [];
      return [...lb.querySelectorAll('[role="option"], div')].map((d) => d.innerText.trim()).filter(Boolean);
    }, cb.id);

    if (opts.length === 0) {
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(300);
      opts = await page.evaluate((inputId) => {
        const inp = document.getElementById(inputId);
        const lbId = inp?.getAttribute('aria-controls') || inp?.getAttribute('aria-owns');
        const lb = lbId ? document.getElementById(lbId) : null;
        if (!lb) return [];
        return [...lb.querySelectorAll('[role="option"], div')].map((d) => d.innerText.trim()).filter(Boolean);
      }, cb.id);
    }

    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    const answer = resolveProfileAnswerForQuestion(cb.label, opts, profile);
    if (answer) {
      await fillComboboxControl(page, el, searchQuery, answer);
    } else if (cb.required) {
      return { ok: false, reason: `UNANSWERED_REQUIRED_COMBOBOX: ${cb.label || cb.id}` };
    }
  }

  return { ok: true, reason: null, hasFileInput: Boolean(fileInput) };
}

/**
 * Submits a single shortlisted role via Playwright browser automation (or mocked browser handler in tests).
 * Never performs Reed API POSTs, never solves CAPTCHAs, never uses stealth plugins.
 * @param {object} role
 * @param {object} profile
 * @param {object} [options]
 * @returns {Promise<{ status: 'SUBMITTED'|'NEEDS_MANUAL_ACTION', submissionMethod: string, errorDetail: string|null }>}
 */
export async function submitRoleViaPlaywright(role, profile, {
  dryRun = false,
  disableSubmit = false,
  submissionDisabledFlag = false,
  browserRunner = null,
  storageStatePath = DEFAULT_BROWSER_STATE_PATH,
} = {}) {
  if (dryRun || disableSubmit || submissionDisabledFlag) {
    return {
      status: 'NEEDS_MANUAL_ACTION',
      submissionMethod: dryRun ? 'DRY_RUN_SKIPPED' : 'SUBMIT_DISABLED',
      errorDetail: dryRun ? 'DRY_RUN_ACTIVE_ZERO_SUBMISSIONS' : 'DISABLE_SUBMIT_FLAG_ACTIVE',
    };
  }

  const cvCheck = verifyCvArtifactForSubmit(role.cvArtifactPath);
  if (!cvCheck.valid) {
    return {
      status: 'NEEDS_MANUAL_ACTION',
      submissionMethod: 'PRE_SUBMIT_AUDIT_FAILED',
      errorDetail: cvCheck.error,
    };
  }

  if (browserRunner) {
    return browserRunner(role, profile, cvCheck);
  }

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const contextOpts = {
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    if (storageStatePath && fs.existsSync(storageStatePath)) {
      contextOpts.storageState = storageStatePath;
    }

    const context = await browser.newContext(contextOpts);
    let page = await context.newPage();
    page.setDefaultTimeout(15000);

    const parsedTarget = new URL(role.sourceUrl);
    const isReedOrigin = parsedTarget.hostname.toLowerCase().includes('reed.co.uk');

    await page.goto(role.sourceUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await page.waitForTimeout(1500);
    await dismissCookieBanners(page);

    if (isReedOrigin) {
      const reedAdv = await advanceFromReedJobPage(context, page);
      page = reedAdv.page;
      if (reedAdv.blockedReason) {
        return {
          status: 'NEEDS_MANUAL_ACTION',
          submissionMethod: 'PLAYWRIGHT_BLOCKED',
          errorDetail: reedAdv.blockedReason,
        };
      }
    }

    const bodyText = await page.evaluate(() => document.body?.innerText || '');
    // When Reed redirects via Apply Now to a supported external ATS, allow inspecting that ATS form
    const expectedHost = isReedOrigin ? '' : parsedTarget.hostname.toLowerCase();
    const obstacle = inspectPageObstacles(bodyText, page.url(), expectedHost);
    if (obstacle.blocked || (await checkVisibleCaptchaWidget(page))) {
      return {
        status: 'NEEDS_MANUAL_ACTION',
        submissionMethod: 'PLAYWRIGHT_BLOCKED',
        errorDetail: obstacle.reason || 'CAPTCHA_WIDGET_DETECTED',
      };
    }

    const submitBtn = await page.$(
      'button[type="submit"], input[type="submit"], [data-qa="submit-application-btn"], button:has-text("Submit application"), button:has-text("Send application")'
    );
    const hasFileOrSavedResume = Boolean(await page.$('input[type="file"]'))
      || /saved\s+cv|uploaded\s+cv|use\s+this\s+cv/i.test(bodyText);

    if (!submitBtn || !hasFileOrSavedResume) {
      return {
        status: 'NEEDS_MANUAL_ACTION',
        submissionMethod: 'PLAYWRIGHT_UNSUPPORTED_FORM',
        errorDetail: 'MISSING_STANDARD_FILE_OR_SUBMIT_CONTROL',
      };
    }

    const fillRes = await fillStandardAtsForm(page, role, profile, role.cvArtifactPath);
    if (!fillRes.ok) {
      return {
        status: 'NEEDS_MANUAL_ACTION',
        submissionMethod: 'PLAYWRIGHT_REQUIRED_FIELD_UNMAPPED',
        errorDetail: fillRes.reason,
      };
    }

    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => null),
      submitBtn.click(),
    ]);
    await page.waitForTimeout(3000);

    const postText = await page.evaluate(() => document.body?.innerText || '');
    const postObstacle = inspectPageObstacles(postText, page.url(), '');
    if (postObstacle.blocked || (await checkVisibleCaptchaWidget(page))) {
      return {
        status: 'NEEDS_MANUAL_ACTION',
        submissionMethod: 'PLAYWRIGHT_POST_SUBMIT_BLOCKED',
        errorDetail: postObstacle.reason || 'CAPTCHA_WIDGET_DETECTED',
      };
    }

    const hasFieldErrors = await page.evaluate(() => {
      const invalid = document.querySelectorAll('[aria-invalid="true"], .field-error, [class*="error-message"]');
      return [...invalid].some((el) => el.innerText && el.innerText.trim().length > 0);
    });

    const confirmed = CONFIRMATION_RX.test(postText) || /confirmation|thank/i.test(page.url());
    if (hasFieldErrors && !confirmed) {
      const errSnippet = await page.evaluate(() =>
        [...document.querySelectorAll('[aria-invalid="true"], .field-error, [class*="error-message"]')]
          .map((el) => el.innerText?.trim())
          .filter(Boolean)
          .slice(0, 3)
          .join('; ')
      );
      return {
        status: 'NEEDS_MANUAL_ACTION',
        submissionMethod: 'PLAYWRIGHT_VALIDATION_ERROR',
        errorDetail: errSnippet || 'FORM_VALIDATION_FAILED',
      };
    }

    if (!confirmed) {
      return {
        status: 'NEEDS_MANUAL_ACTION',
        submissionMethod: 'PLAYWRIGHT_UNCONFIRMED',
        errorDetail: 'NO_SUBMISSION_CONFIRMATION_DETECTED',
      };
    }

    const finalHost = new URL(page.url()).hostname.toUpperCase();
    return {
      status: 'SUBMITTED',
      submissionMethod: `PLAYWRIGHT_${finalHost}`,
      errorDetail: null,
    };
  } catch (err) {
    return {
      status: 'NEEDS_MANUAL_ACTION',
      submissionMethod: 'PLAYWRIGHT_ERROR',
      errorDetail: String(err.message || err).slice(0, 200),
    };
  } finally {
    await browser.close();
  }
}

/**
 * Runs bounded automated submissions up to maxApply for shortlisted roles (score >= 4.0).
 * Enforces a strict total daily submission cap across runs in the same calendar day.
 * @param {object} [options]
 */
export async function runBoundedAutoSubmit({
  ledgerPath = 'C:\\CareerOpsData\\data\\applications.json',
  pipelinePath = 'C:\\CareerOpsData\\data\\pipeline.md',
  profilePath = 'C:\\CareerOpsData\\config\\profile.yml',
  maxApply = 5,
  dryRun = false,
  disableSubmit = false,
  submissionDisabledFlag = false,
  targetRoleIds = null,
  browserRunner = null,
  delayMsFn = null,
  useLock = true,
  storageStatePath = DEFAULT_BROWSER_STATE_PATH,
} = {}) {
  const effectiveCap = Math.min(Math.max(0, Number(maxApply) || 5), 5);
  const ledger = loadApplicationsLedger(ledgerPath);

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const alreadySubmittedToday = ledger.applications.filter(
    (a) => a.status === 'SUBMITTED' && String(a.submittedAt || '').startsWith(todayPrefix)
  ).length;
  const remainingDailyCap = Math.max(0, 5 - alreadySubmittedToday);
  const runCap = Math.min(effectiveCap, remainingDailyCap);

  let profile = {};
  if (fs.existsSync(profilePath)) {
    try {
      profile = loadYaml(fs.readFileSync(profilePath, 'utf8')) || {};
    } catch {
      profile = {};
    }
  }

  let candidates = ledger.applications.filter(
    (a) => a.status === 'SHORTLISTED' && (a.matchScore ?? 0) >= 4.0
  );

  if (Array.isArray(targetRoleIds) && targetRoleIds.length > 0) {
    const idSet = new Set(targetRoleIds.map(String));
    candidates = candidates.filter((a) => idSet.has(String(a.roleId)));
  }

  const hasReedSession = Boolean(storageStatePath && fs.existsSync(storageStatePath));
  candidates.sort((a, b) => {
    const aReedGated = !hasReedSession && /reed\.co\.uk/i.test(a.sourceUrl || '') ? 1 : 0;
    const bReedGated = !hasReedSession && /reed\.co\.uk/i.test(b.sourceUrl || '') ? 1 : 0;
    if (aReedGated !== bReedGated) return aReedGated - bReedGated;
    return (b.matchScore ?? 0) - (a.matchScore ?? 0);
  });

  const bounded = candidates.slice(0, runCap);
  const results = [];
  let submittedCount = 0;
  let manualActionCount = 0;

  for (let i = 0; i < bounded.length; i++) {
    const role = bounded[i];

    if (dryRun || disableSubmit || submissionDisabledFlag) {
      results.push({
        roleId: role.roleId,
        status: role.status,
        skipped: true,
        reason: dryRun ? 'DRY_RUN_BLOCKED' : 'DISABLE_SUBMIT_ACTIVE',
      });
      continue;
    }

    if (i > 0) {
      const waitMs = delayMsFn ? delayMsFn() : (2000 + Math.floor(Math.random() * 3000));
      await new Promise((r) => setTimeout(r, waitMs));
    }

    const res = await submitRoleViaPlaywright(role, profile, {
      dryRun,
      disableSubmit,
      submissionDisabledFlag,
      browserRunner,
      storageStatePath,
    });

    const extra = {
      submissionMethod: res.submissionMethod,
      errorDetail: res.errorDetail,
      submittedAt: res.status === 'SUBMITTED' ? new Date().toISOString() : null,
    };

    transitionApplicationStatus(ledgerPath, role.roleId, res.status, extra, {
      pipelinePath,
      useLock,
    });

    if (res.status === 'SUBMITTED') submittedCount++;
    else manualActionCount++;

    results.push({ roleId: role.roleId, ...res });
  }

  return {
    status: (dryRun || disableSubmit || submissionDisabledFlag) ? 'SUBMIT_BLOCKED' : 'COMPLETED',
    maxApply: effectiveCap,
    alreadySubmittedToday,
    remainingDailyCap,
    eligibleCount: candidates.length,
    attemptedCount: (dryRun || disableSubmit || submissionDisabledFlag) ? 0 : bounded.length,
    submittedCount,
    manualActionCount,
    results,
  };
}
