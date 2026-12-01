const NO_SPONSORSHIP_RX = /\b(unable\s+to\s+(offer|provide)\s+(visa\s+)?sponsorship|cannot\s+sponsor|no\s+(visa\s+)?sponsorship(\s+available)?|not\s+eligible\s+for\s+sponsorship|without\s+(requiring\s+)?sponsorship|unrestricted\s+right\s+to\s+work|must\s+have\s+(?:the\s+)?right\s+to\s+work\s+in\s+the\s+uk\s+without\s+sponsorship)\b/i;
const RTW_MENTION_RX = /\b(right\s+to\s+work|visa|sponsorship|skilled\s+worker|settled\s+status|indefinite\s+leave)\b/i;
const SECURITY_CLEARANCE_RX = /\b(security\s+clearance|sc\s+clearance|dv\s+clearance|british\s+citizens\s+only|uk\s+nationals?\s+only)\b/i;

const EXECUTIVE_TITLE_RX = /\b(chief\s+financial\s+officer|\bcfo\b|managing\s+director|equity\s+partner|head\s+of\s+finance|group\s+finance\s+director|vp\s+of\s+finance|\bpartner\b|\bvice\s+president\b)\b/i;

const MANDATORY_CREDENTIAL_RX = /\b(must\s+be\s+(?:a\s+)?(?:fully\s+)?qualified\s+(?:chartered\s+accountant|aca|acca|cima|cfa|jieb)|(?:aca|acca|cima|cfa|jieb)\s+(?:qualification\s+)?(?:is\s+)?(?:essential|mandatory|required)|fully\s+qualified\s+(?:aca|acca|cima|cfa|jieb)(?:\s*\/\s*(?:aca|acca|cima|cfa|jieb))*\s+(?:essential|mandatory|required))\b/i;
const PART_QUAL_OK_RX = /\b(part[- ]?qualified|studying\s+towards|finalist|pq\s+(?:aca|acca|cima))\b/i;
const NAMED_CREDS = ['ACA', 'ACCA', 'CIMA', 'CFA', 'JIEB'];

const YEARS_REQ_RX = /(?:at\s+least|minimum\s+of|min(?:imum)?|\+)\s*(\d+(?:\.\d+)?)\s*(?:\+)?\s*(?:years?|yrs?)(?:\s+of)?\s+(?:experience|exp\b)/i;
const YEARS_NUM_FIRST_RX = /(\d+(?:\.\d+)?)\s*(?:\+)?\s*(?:years?|yrs?)(?:\s+of)?\s+(?:relevant|professional|commercial)?\s*(?:experience|exp\b)/i;

/**
 * Checks candidate Right-to-Work expiry window.
 * @param {object} ukConfig
 * @param {string} [nowIso]
 * @returns {{ status: 'OK'|'WARNING'|'EXPIRED'|'UNKNOWN', daysRemaining: number|null }}
 */
export function checkRtwExpiryPreflight(ukConfig, nowIso = new Date().toISOString()) {
  if (!ukConfig.rtw_expiry_date) {
    return {
      status: ukConfig.visa_route_category === 'NO_SPONSORSHIP_NEEDED' || ukConfig.sponsorship_need_future === false ? 'OK' : 'UNKNOWN',
      daysRemaining: null,
    };
  }
  const nowMs = Date.parse(nowIso);
  const expMs = Date.parse(ukConfig.rtw_expiry_date);
  if (!Number.isFinite(expMs)) return { status: 'UNKNOWN', daysRemaining: null };

  const daysRemaining = Math.floor((expMs - nowMs) / 86_400_000);
  if (daysRemaining < 0) return { status: 'EXPIRED', daysRemaining };
  if (daysRemaining <= (ukConfig.rtw_warning_days ?? 180)) {
    return { status: 'WARNING', daysRemaining };
  }
  return { status: 'OK', daysRemaining };
}

function evaluateGate1UkRtw(job, text, ukConfig, nowIso) {
  const geo = (job.geographyState || (job.location && /london|uk|united kingdom|england|britain/i.test(job.location) ? 'UK' : 'UNKNOWN'));

  if (geo === 'NON_UK') {
    return { state: 'FAIL', code: 'NON_UK_ROLE', reason: `Role location classified as NON_UK (${job.location})` };
  }

  const expiry = checkRtwExpiryPreflight(ukConfig, nowIso);
  if (expiry.status === 'EXPIRED') {
    return { state: 'FAIL', code: 'RTW_EXPIRED', reason: `Candidate RTW expired ${Math.abs(expiry.daysRemaining)} days ago` };
  }

  if (SECURITY_CLEARANCE_RX.test(text)) {
    return { state: 'FAIL', code: 'SECURITY_CLEARANCE_REQUIRED', reason: 'Role requires UK security clearance or sole UK nationality' };
  }

  const refusesSponsorship = NO_SPONSORSHIP_RX.test(text);

  // If candidate requires future sponsorship
  if (ukConfig.sponsorship_need_future === true) {
    if (refusesSponsorship) {
      return { state: 'FAIL', code: 'NO_SPONSORSHIP_OFFERED', reason: 'JD explicitly states sponsorship is not available' };
    }

    const routeFloor =
      ukConfig.route_thresholds_gbp?.[ukConfig.visa_route_category] ??
      ukConfig.route_thresholds_gbp?.STANDARD_SKILLED_WORKER ??
      41700;
    const socFloor = ukConfig.target_soc_going_rate_gbp ?? 0;
    const requiredAnnualFloor = Math.max(routeFloor, socFloor);

    const sal = job.salary;
    if (!sal || sal.currency !== 'GBP') {
      return {
        state: 'UNKNOWN',
        code: 'SALARY_UNVERIFIED',
        reason: `Sponsorship requires >= £${requiredAnnualFloor}/yr (SW 14.3B per-pay-period), but GBP salary is not stated`,
      };
    }

    if (sal.period === 'ANNUAL' || (!sal.period && sal.max > 10000)) {
      const upper = sal.max ?? sal.min;
      if (upper != null && upper < requiredAnnualFloor) {
        return {
          state: 'FAIL',
          code: 'FAIL_SPONSORSHIP_SALARY',
          reason: `Advertised max £${upper}/yr is below required floor £${requiredAnnualFloor}/yr (2026 Skilled Worker standard/SOC 2020)`,
        };
      }
      return { state: 'PASS', code: 'UK_SPONSORSHIP_SALARY_OK', reason: `GBP annual salary meets >= £${requiredAnnualFloor} floor` };
    }

    if (sal.period === 'HOURLY') {
      const hourlyFloor = ukConfig.route_thresholds_gbp?.HOURLY_FLOOR_GBP ?? 17.13;
      const upperHr = sal.max ?? sal.min;
      if (upperHr != null && upperHr < hourlyFloor) {
        return {
          state: 'FAIL',
          code: 'FAIL_SPONSORSHIP_HOURLY_FLOOR',
          reason: `Advertised max £${upperHr}/hr is below required floor £${hourlyFloor}/hr`,
        };
      }
      return { state: 'PASS', code: 'UK_SPONSORSHIP_HOURLY_OK', reason: `GBP hourly rate meets >= £${hourlyFloor} floor` };
    }

    return { state: 'UNKNOWN', code: 'SALARY_PERIOD_UNVERIFIED', reason: 'Salary stated without verified period' };
  }

  // Candidate has work authorisation (e.g. Graduate Route, no sponsorship required)
  if (geo === 'UNKNOWN') {
    return { state: 'UNKNOWN', code: 'GEOGRAPHY_UNKNOWN', reason: `Location could not be verified as UK (${job.location})` };
  }

  return { state: 'PASS', code: 'RTW_VALID', reason: 'Candidate holds valid UK work authorization (no sponsorship required)' };
}

function evaluateGate2Experience(job, text, ukConfig) {
  const roleTitle = (job.role || job.title || '').toLowerCase();
  if (EXECUTIVE_TITLE_RX.test(roleTitle)) {
    return { state: 'FAIL', code: 'EXECUTIVE_TITLE_EXCLUDED', reason: `Executive title excluded by policy: ${job.role || job.title}` };
  }

  const hardCeilingYears = ukConfig.seniority_filter?.hard_reject_above_years ?? 5.0;

  const yMatch = text.match(YEARS_REQ_RX) || text.match(YEARS_NUM_FIRST_RX);
  if (yMatch) {
    const reqYears = Number.parseFloat(yMatch[1]);
    if (Number.isFinite(reqYears) && reqYears > hardCeilingYears) {
      return {
        state: 'FAIL',
        code: 'EXPERIENCE_CEILING_EXCEEDED',
        reason: `Role requires ${reqYears} years experience; hard ceiling is ${hardCeilingYears} years`,
      };
    }
  }

  return { state: 'PASS', code: 'EXPERIENCE_OK', reason: 'Seniority and experience requirements within acceptable bounds' };
}

function evaluateGate3Credentials(text, ukConfig) {
  if (!MANDATORY_CREDENTIAL_RX.test(text) || PART_QUAL_OK_RX.test(text)) {
    return { state: 'PASS', code: 'CREDENTIALS_OK', reason: 'No unmet mandatory chartered credential requirement' };
  }

  const mentioned = NAMED_CREDS.filter((c) => new RegExp(`\\b${c}\\b`, 'i').test(text));
  if (mentioned.length === 0) {
    return { state: 'UNKNOWN', code: 'CREDENTIAL_AMBIGUOUS', reason: 'Mandatory qualification mentioned without clear named credential' };
  }

  // Strict rule: MBA/MSc/degree NEVER substitutes for a named credential (ACA/ACCA/CIMA/CFA/JIEB)
  const held = new Set((ukConfig.candidate_credentials || []).map((c) => String(c).toUpperCase().trim()));
  const matched = mentioned.find((c) => held.has(c));
  if (matched) {
    return { state: 'PASS', code: 'CREDENTIAL_MATCHED', reason: `Candidate holds required ${matched}` };
  }

  return {
    state: 'FAIL',
    code: 'MISSING_MANDATORY_CREDENTIAL',
    reason: `Mandatory credential required (${mentioned.join('/')}); candidate holds [${[...held].join(', ') || 'none'}]`,
  };
}

/**
 * Evaluates tri-state UK eligibility across RTW, experience, and credentials.
 * @param {object} job
 * @param {string} sanitizedText
 * @param {object} ukConfig
 * @param {object} [options]
 * @returns {{
 *   gate1_uk_rtw: 'PASS'|'FAIL'|'UNKNOWN',
 *   gate2_experience: 'PASS'|'FAIL'|'UNKNOWN',
 *   gate3_credentials: 'PASS'|'FAIL'|'UNKNOWN',
 *   overall_eligibility: 'PASS'|'FAIL'|'UNKNOWN',
 *   reasons: Array<{ state: string, code: string, reason: string }>
 * }}
 */
export function evaluateEligibility(job, sanitizedText, ukConfig, { canaryFlagged = false, nowIso = new Date().toISOString() } = {}) {
  const g1 = evaluateGate1UkRtw(job, sanitizedText, ukConfig, nowIso);
  const g2 = evaluateGate2Experience(job, sanitizedText, ukConfig);
  const g3 = evaluateGate3Credentials(sanitizedText, ukConfig);

  const states = [g1.state, g2.state, g3.state];
  let overall = 'PASS';
  const reasons = [g1, g2, g3];

  if (states.includes('FAIL')) {
    overall = 'FAIL';
  } else if (canaryFlagged) {
    overall = 'UNKNOWN';
    reasons.push({
      state: 'UNKNOWN',
      code: 'AI_CANARY_HUMAN_REVIEW_REQUIRED',
      reason: 'Hidden prompt-injection or AI canary pattern detected; frozen for human inspection',
    });
  } else if (states.includes('UNKNOWN')) {
    overall = 'UNKNOWN';
  }

  return {
    gate1_uk_rtw: g1.state,
    gate2_experience: g2.state,
    gate3_credentials: g3.state,
    overall_eligibility: overall,
    reasons,
  };
}

/**
 * Convenience wrapper evaluating UK gates returning a unified status and flags.
 * @param {object} job
 * @param {object} candidateProfile
 * @param {object} [options]
 * @returns {{ status: 'PASS'|'FAIL'|'UNKNOWN', flags: string[], reasons: Array<object> }}
 */
export function evaluateUkGates(job, candidateProfile = {}, options = {}) {
  const ukConfig = candidateProfile.uk_compliance || candidateProfile;
  const sanitizedText = typeof job.description === 'string' ? job.description : '';
  const evalRes = evaluateEligibility(job, sanitizedText, ukConfig, options);
  return {
    status: evalRes.overall_eligibility,
    flags: evalRes.reasons.map((r) => r.code),
    reasons: evalRes.reasons,
  };
}
