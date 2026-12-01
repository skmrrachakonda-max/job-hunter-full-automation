import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateEligibility, checkRtwExpiryPreflight } from '../../lib/uk/uk-gates.mjs';

describe('UK Compliance Gates (lib/uk/uk-gates.mjs)', () => {
  const baseConfig = {
    sponsorship_need_future: false,
    visa_route_category: 'GRADUATE_ROUTE',
    route_thresholds_gbp: {
      STANDARD_SKILLED_WORKER: 41700,
      NEW_ENTRANT: 33400,
      HOURLY_FLOOR_GBP: 17.13,
    },
    target_soc_going_rate_gbp: 41700,
    seniority_filter: { hard_reject_above_years: 5.0 },
    candidate_credentials: [],
  };

  it('passes eligible UK role for candidate with valid RTW', () => {
    const job = { role: 'Financial Analyst', location: 'London, UK' };
    const text = 'Financial Analyst needed in London. 2 years experience required. Excel and Power BI.';
    const res = evaluateEligibility(job, text, baseConfig);

    assert.strictEqual(res.gate1_uk_rtw, 'PASS');
    assert.strictEqual(res.gate2_experience, 'PASS');
    assert.strictEqual(res.gate3_credentials, 'PASS');
    assert.strictEqual(res.overall_eligibility, 'PASS');
  });

  it('rejects Non-UK role under Gate 1', () => {
    const job = { role: 'Financial Analyst', location: 'New York, USA', geographyState: 'NON_UK' };
    const text = 'Role based in Manhattan, NY.';
    const res = evaluateEligibility(job, text, baseConfig);

    assert.strictEqual(res.gate1_uk_rtw, 'FAIL');
    assert.strictEqual(res.overall_eligibility, 'FAIL');
  });

  it('rejects executive titles under Gate 2', () => {
    const job = { role: 'Chief Financial Officer (CFO)', location: 'London, UK' };
    const text = 'Executive finance leadership role.';
    const res = evaluateEligibility(job, text, baseConfig);

    assert.strictEqual(res.gate2_experience, 'FAIL');
    assert.strictEqual(res.overall_eligibility, 'FAIL');
  });

  it('rejects roles exceeding 5.0 years experience ceiling under Gate 2', () => {
    const job = { role: 'Senior Analyst', location: 'London, UK' };
    const text = 'Must have at least 8 years of experience in corporate finance.';
    const res = evaluateEligibility(job, text, baseConfig);

    assert.strictEqual(res.gate2_experience, 'FAIL');
    assert.strictEqual(res.overall_eligibility, 'FAIL');
  });

  it('evaluates £41,700 salary floor when sponsorship is required', () => {
    const sponsorConfig = { ...baseConfig, sponsorship_need_future: true };

    // Below £41,700 floor -> FAIL
    const lowSalJob = {
      role: 'Financial Analyst',
      location: 'London, UK',
      salary: { min: 32000, max: 38000, currency: 'GBP', period: 'ANNUAL' }
    };
    const resLow = evaluateEligibility(lowSalJob, 'Financial analyst role with sponsorship.', sponsorConfig);
    assert.strictEqual(resLow.gate1_uk_rtw, 'FAIL');
    assert.strictEqual(resLow.overall_eligibility, 'FAIL');

    // Meets £41,700 floor -> PASS
    const goodSalJob = {
      role: 'Financial Analyst',
      location: 'London, UK',
      salary: { min: 42000, max: 48000, currency: 'GBP', period: 'ANNUAL' }
    };
    const resGood = evaluateEligibility(goodSalJob, 'Financial analyst role with sponsorship.', sponsorConfig);
    assert.strictEqual(resGood.gate1_uk_rtw, 'PASS');
    assert.strictEqual(resGood.overall_eligibility, 'PASS');

    // Hourly floor test (£17.13/hr): £14/hr -> FAIL
    const lowHourlyJob = {
      role: 'Finance Clerk',
      location: 'London, UK',
      salary: { min: 14, max: 15, currency: 'GBP', period: 'HOURLY' }
    };
    const resHourly = evaluateEligibility(lowHourlyJob, 'Hourly position.', sponsorConfig);
    assert.strictEqual(resHourly.gate1_uk_rtw, 'FAIL');
  });

  it('fails closed when mandatory chartered credentials (ACA/ACCA) are missing', () => {
    const job = { role: 'Financial Reporting Analyst', location: 'London, UK' };
    const text = 'Candidate must be fully qualified ACA or ACCA. Degree not sufficient.';

    // Candidate has no ACA/ACCA -> FAIL
    const resFail = evaluateEligibility(job, text, baseConfig);
    assert.strictEqual(resFail.gate3_credentials, 'FAIL');
    assert.strictEqual(resFail.overall_eligibility, 'FAIL');

    // Candidate holds ACCA -> PASS
    const holderConfig = { ...baseConfig, candidate_credentials: ['ACCA'] };
    const resPass = evaluateEligibility(job, text, holderConfig);
    assert.strictEqual(resPass.gate3_credentials, 'PASS');
  });

  it('escalates to UNKNOWN when prompt injection canary is flagged', () => {
    const job = { role: 'Analyst', location: 'London, UK' };
    const text = 'Great role in London.';
    const res = evaluateEligibility(job, text, baseConfig, { canaryFlagged: true });
    assert.strictEqual(res.overall_eligibility, 'UNKNOWN');
  });
});
