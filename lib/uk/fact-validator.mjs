const METRIC_TOKEN_RX = /(?:£\s*\d+(?:\.\d+)?\s*[kKmMbB]?|\d+(?:\.\d+)?\s*(?:%|percent|days?|weeks?|months?|years?))/gi;

const EQUALITY_ACT_PII_PATTERNS = [
  { id: 'DATE_OF_BIRTH', rx: /\b(?:date\s+of\s+birth|dob|born\s+(?:on|in)|birthdate)\b/i },
  { id: 'PHOTO_REFERENCE', rx: /\b(?:photo(?:graph)?|headshot|picture\s+attached)\b/i },
  { id: 'MARITAL_STATUS', rx: /\b(?:marital\s+status|married|single|divorced|widowed|civil\s+partner(?:ship)?)\b/i },
  { id: 'GENDER_PRONOUN_DISCLOSURE', rx: /\b(?:gender|sex\s*:\s*(?:male|female|non-binary))\b/i },
  { id: 'RELIGIOUS_AFFILIATION', rx: /\b(?:religion\s*:\s*\w+|religious\s+beliefs?)\b/i },
  { id: 'NATIONALITY_DISCLOSURE', rx: /\b(?:nationality\s*:\s*\w+|citizenship\s*:\s*\w+)\b/i },
];

export const US_ENGLISH_PATTERNS = [
  { id: 'US_SPELLING_ANALYZE', rx: /\b(analyz[a-z]*)\b/i, ukSuggestion: 'analyse / analysing' },
  { id: 'US_SPELLING_OPTIMIZE', rx: /\b(optimiz[a-z]*)\b/i, ukSuggestion: 'optimise / optimisation' },
  { id: 'US_SPELLING_ORGANIZE', rx: /\b(organiz[a-z]*)\b/i, ukSuggestion: 'organise / organisation' },
  { id: 'US_SPELLING_PRIORITIZE', rx: /\b(prioritiz[a-z]*)\b/i, ukSuggestion: 'prioritise / prioritisation' },
  { id: 'US_SPELLING_CUSTOMIZE', rx: /\b(customiz[a-z]*)\b/i, ukSuggestion: 'customise / customisation' },
  { id: 'US_SPELLING_UTILIZE', rx: /\b(utiliz[a-z]*)\b/i, ukSuggestion: 'utilise / utilisation' },
  { id: 'US_SPELLING_STANDARDIZE', rx: /\b(standardiz[a-z]*)\b/i, ukSuggestion: 'standardise / standardisation' },
  { id: 'US_SPELLING_RECOGNIZE', rx: /\b(recogniz[a-z]*)\b/i, ukSuggestion: 'recognise' },
  { id: 'US_SPELLING_MODELING', rx: /\b(modeling)\b/i, ukSuggestion: 'modelling' },
  { id: 'US_SPELLING_TRAVELING', rx: /\b(traveling)\b/i, ukSuggestion: 'travelling' },
  { id: 'US_SPELLING_BEHAVIOR', rx: /\b(behavior[a-z]*)\b/i, ukSuggestion: 'behaviour' },
  { id: 'US_SPELLING_CENTER', rx: /\b(center(?:s|ed|ing)?)\b/i, ukSuggestion: 'centre' },
  { id: 'US_SPELLING_COLOR', rx: /\b(color[a-z]*)\b/i, ukSuggestion: 'colour' },
  { id: 'US_TERMS_RESUME', rx: /\b(resum[eé]s?)\b/i, ukSuggestion: 'CV' },
  { id: 'US_SPELLING_PROGRAMME', rx: /(?<!(?:computer|software|coding|programming|c\+\+|python)\s+)\b(programs?)\b/i, ukSuggestion: 'programme / programmes' },
];

/**
 * Audits text against US English spellings and terms, enforcing UK British English (en-GB).
 * @param {string} text
 * @returns {{ passed: boolean, violations: Array<{ id: string, found: string, suggestion: string }> }}
 */
export function auditUkEnglish(text) {
  if (!text) return { passed: true, violations: [] };
  const plainText = text
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<code[\s\S]*?<\/code>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');

  const violations = [];
  for (const rule of US_ENGLISH_PATTERNS) {
    const match = plainText.match(rule.rx);
    if (match) {
      violations.push({
        id: rule.id,
        found: match[0],
        suggestion: rule.ukSuggestion,
      });
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

function parseMetricToken(raw) {
  const s = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (s.startsWith('£')) {
    const num = Number.parseFloat(s.slice(1));
    if (s.endsWith('m')) return { value: num, unit: 'GBP_M' };
    if (s.endsWith('k')) return { value: num, unit: 'GBP_K' };
    if (s.endsWith('b')) return { value: num, unit: 'GBP_B' };
    return { value: num, unit: 'GBP' };
  }
  const num = Number.parseFloat(s);
  if (s.endsWith('%') || s.endsWith('percent')) return { value: num, unit: 'PERCENT' };
  if (s.includes('day')) return { value: num, unit: 'DAYS' };
  if (s.includes('week')) return { value: num, unit: 'WEEKS' };
  if (s.includes('month')) return { value: num, unit: 'MONTHS' };
  if (s.includes('year')) return { value: num, unit: 'YEARS' };
  return { value: num, unit: 'UNKNOWN' };
}

/**
 * Audits text against Equality Act 2010 protected characteristics.
 * Returns { passed: boolean, violations: string[] }
 * @param {string} text
 * @returns {{ passed: boolean, violations: string[] }}
 */
export function auditEqualityActPii(text) {
  if (!text) return { passed: true, violations: [] };
  const violations = [];
  for (const { id, rx } of EQUALITY_ACT_PII_PATTERNS) {
    if (rx.test(text)) {
      violations.push(id);
    }
  }
  return {
    passed: violations.length === 0,
    violations,
  };
}

/**
 * Validates tailored CV bullets against the master profile facts.
 * Fails closed on metric inflation, unapproved variants, or unknown fact IDs.
 * @param {Array<{ factId: string, text: string }>} bullets
 * @param {object} masterProfile
 * @param {object} [options]
 * @returns {{ valid: boolean, errors: string[], warnings: string[] }}
 */
export function validateTailoredBullets(bullets, masterProfile, { allowProposedRephrase = false } = {}) {
  const factMap = new Map((masterProfile.facts || []).map((f) => [f.id, f]));
  const errors = [];
  const warnings = [];

  for (const b of bullets) {
    const fact = factMap.get(b.factId);
    if (!fact) {
      errors.push(`UNKNOWN_FACT_ID: ${b.factId}`);
      continue;
    }
    if (!['VERIFIED', 'CANDIDATE_PROVIDED'].includes(fact.status)) {
      errors.push(`UNAPPROVED_FACT_STATUS: ${b.factId} (${fact.status})`);
      continue;
    }

    const allowedTexts = new Set([
      fact.canonicalText,
      ...Object.values(fact.approvedVariants || {}),
    ]);

    if (!allowedTexts.has(b.text)) {
      if (!allowProposedRephrase) {
        errors.push(`UNAPPROVED_TEXT_MUTATION: ${b.factId} text does not match canonicalText or pre-approved variants`);
      } else {
        warnings.push(`REPHRASE_UNVERIFIED:${b.factId}: human diff sign-off required`);
      }
    }

    // Typed per-fact metric validation (prevents cross-fact blending & unit mutation like 20 days -> 20%)
    const foundTokens = b.text.match(METRIC_TOKEN_RX) || [];
    const factMetrics = fact.metrics || [];
    for (const tok of foundTokens) {
      const parsed = parseMetricToken(tok);
      const ok = factMetrics.some((m) => m.value === parsed.value && m.unit === parsed.unit);
      if (!ok) {
        errors.push(`METRIC_GROUNDING_VIOLATION: ${b.factId} rendered "${tok}" (${parsed.value} ${parsed.unit}) not in fact.metrics`);
      }
    }

    // Equality Act 2010 check on each bullet
    const piiCheck = auditEqualityActPii(b.text);
    if (!piiCheck.passed) {
      errors.push(`EQUALITY_ACT_VIOLATION: ${b.factId} contains protected characteristic [${piiCheck.violations.join(', ')}]`);
    }

    // Strict UK English spelling & terminology audit
    const ukCheck = auditUkEnglish(b.text);
    if (!ukCheck.passed) {
      for (const v of ukCheck.violations) {
        errors.push(`UK_ENGLISH_VIOLATION: ${b.factId} contains US English "${v.found}" (use UK "${v.suggestion}")`);
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}
