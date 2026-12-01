import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateTailoredBullets, auditEqualityActPii, auditUkEnglish } from '../../lib/uk/fact-validator.mjs';

describe('Fact Validator & Equality Act Audit (lib/uk/fact-validator.mjs)', () => {
  const masterProfile = {
    facts: [
      {
        id: 'SUMM_01',
        status: 'VERIFIED',
        canonicalText: 'Built Power BI dashboards and automated Excel reporting, reducing manual preparation time by approximately 40%.',
        approvedVariants: {
          short: 'Automated Excel reporting and Power BI dashboards, cutting preparation time by 40%.',
        },
        metrics: [{ value: 40, unit: 'PERCENT' }],
      },
      {
        id: 'SKILL_01',
        status: 'VERIFIED',
        canonicalText: 'Financial analysis and management reporting.',
        metrics: [],
      },
    ],
  };

  it('validates canonical and approved variant facts', () => {
    const bullets = [
      { factId: 'SUMM_01', text: 'Built Power BI dashboards and automated Excel reporting, reducing manual preparation time by approximately 40%.' },
      { factId: 'SKILL_01', text: 'Financial analysis and management reporting.' },
    ];
    const res = validateTailoredBullets(bullets, masterProfile);
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.errors.length, 0);
  });

  it('fails closed on unknown FACT_ID', () => {
    const bullets = [
      { factId: 'UNKNOWN_FACT_99', text: 'Some fabricated claim.' },
    ];
    const res = validateTailoredBullets(bullets, masterProfile);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('UNKNOWN_FACT_ID')));
  });

  it('fails closed on unapproved text mutation / rephrase', () => {
    const bullets = [
      { factId: 'SKILL_01', text: 'Financial engineering and quantitative trading algorithm design.' },
    ];
    const res = validateTailoredBullets(bullets, masterProfile);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('UNAPPROVED_TEXT_MUTATION')));
  });

  it('fails closed on metric inflation or cross-fact tampering', () => {
    // Inflating 40% to 75%
    const bullets = [
      { factId: 'SUMM_01', text: 'Automated Excel reporting and Power BI dashboards, cutting preparation time by 75%.' },
    ];
    const res = validateTailoredBullets(bullets, masterProfile);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('METRIC_GROUNDING_VIOLATION')));
  });

  it('audits and detects Equality Act 2010 protected characteristics', () => {
    assert.strictEqual(auditEqualityActPii('Candidate: Sai Kumar, London, UK.').passed, true);

    // Date of Birth
    const dobCheck = auditEqualityActPii('Date of Birth: 15/04/1996');
    assert.strictEqual(dobCheck.passed, false);
    assert.ok(dobCheck.violations.includes('DATE_OF_BIRTH'));

    // Photo
    const photoCheck = auditEqualityActPii('Professional headshot picture attached.');
    assert.strictEqual(photoCheck.passed, false);
    assert.ok(photoCheck.violations.includes('PHOTO_REFERENCE'));

    // Marital Status
    const maritalCheck = auditEqualityActPii('Marital status: Single');
    assert.strictEqual(maritalCheck.passed, false);
    assert.ok(maritalCheck.violations.includes('MARITAL_STATUS'));

    // Gender
    const genderCheck = auditEqualityActPii('Sex: Male');
    assert.strictEqual(genderCheck.passed, false);
    assert.ok(genderCheck.violations.includes('GENDER_PRONOUN_DISCLOSURE'));
  });

  it('audits and enforces British UK English (en-GB)', () => {
    // 1. Clean UK English text passes
    const ukText = 'Built financial models, analysed ledger variances, and optimised reporting processes for the London graduate programme centre.';
    const cleanCheck = auditUkEnglish(ukText);
    assert.strictEqual(cleanCheck.passed, true);
    assert.strictEqual(cleanCheck.violations.length, 0);

    // 2. Flags US spellings
    const usSamples = [
      { text: 'We analyze the quarterly performance.', rule: 'US_SPELLING_ANALYZE', found: 'analyze' },
      { text: 'Helped optimize client operations.', rule: 'US_SPELLING_OPTIMIZE', found: 'optimize' },
      { text: 'Worked to organize case documents.', rule: 'US_SPELLING_ORGANIZE', found: 'organize' },
      { text: 'Strong financial modeling and Excel skills.', rule: 'US_SPELLING_MODELING', found: 'modeling' },
      { text: 'Observed market behavior and trends.', rule: 'US_SPELLING_BEHAVIOR', found: 'behavior' },
      { text: 'Based in the financial center of London.', rule: 'US_SPELLING_CENTER', found: 'center' },
      { text: 'Enrolled in a prestigious training program.', rule: 'US_SPELLING_PROGRAMME', found: 'program' },
      { text: 'Please review my attached resume.', rule: 'US_TERMS_RESUME', found: 'resume' },
    ];

    for (const sample of usSamples) {
      const res = auditUkEnglish(sample.text);
      assert.strictEqual(res.passed, false, `Expected failure for: ${sample.text}`);
      assert.ok(
        res.violations.some((v) => v.id === sample.rule && v.found.toLowerCase() === sample.found.toLowerCase()),
        `Expected violation ${sample.rule} for ${sample.found}`
      );
    }

    // 3. Allows valid software programming context
    const softwareContext = 'Wrote a software program in Python and developed automated scripts.';
    const softwareCheck = auditUkEnglish(softwareContext);
    assert.strictEqual(softwareCheck.passed, true);

    // 4. validateTailoredBullets fails closed on US spelling
    const usBullets = [
      { factId: 'SUMM_01', text: 'Built Power BI dashboards and automated Excel reporting, reducing manual preparation time by approximately 40%.' },
      { factId: 'SKILL_01', text: 'Financial analysis and management reporting.' },
    ];
    // Alter bullet to include US spelling
    const tamperedBullets = [
      { factId: 'SUMM_01', text: 'Built Power BI dashboards to optimize manual reporting by 40%.' },
    ];
    const bulletCheck = validateTailoredBullets(tamperedBullets, masterProfile);
    assert.strictEqual(bulletCheck.valid, false);
    assert.ok(bulletCheck.errors.some((e) => e.includes('UK_ENGLISH_VIOLATION') || e.includes('UNAPPROVED_TEXT_MUTATION')));
  });
});
