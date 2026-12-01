// @ts-check
import { fetchBounded } from './egress-guard.mjs';
import { loadSecret } from './dpapi-secrets.mjs';
import { sanitizeUntrustedText } from './sanitize-jd.mjs';
import { evaluateUkGates } from './uk-gates.mjs';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const GMAIL_BASE = 'https://gmail.googleapis.com';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

/**
 * Strips tracking parameters and canonicalizes URLs for supported job boards.
 * @param {string} rawUrl
 * @returns {string|null}
 */
export function canonicalizeJobUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname;

    // 1. LinkedIn
    if (host.includes('linkedin.com')) {
      const viewMatch = pathname.match(/\/jobs\/view\/(\d+)/i) || pathname.match(/\/comm\/jobs\/view\/(\d+)/i);
      if (viewMatch) {
        return `https://www.linkedin.com/jobs/view/${viewMatch[1]}`;
      }
      const currentJobId = parsed.searchParams.get('currentJobId') || parsed.searchParams.get('jobId');
      if (currentJobId && /^\d+$/.test(currentJobId)) {
        return `https://www.linkedin.com/jobs/view/${currentJobId}`;
      }
    }

    // 2. Reed UK
    if (host.includes('reed.co.uk')) {
      const match = pathname.match(/\/jobs\/[^\/]+\/(\d+)/i) || pathname.match(/\/jobs\/(\d+)/i);
      if (match) {
        return `https://www.reed.co.uk/jobs/${match[1]}`;
      }
    }

    // 3. Indeed
    if (host.includes('indeed.com') || host.includes('indeed.co.uk')) {
      const jk = parsed.searchParams.get('jk') || rawUrl.match(/[?&]jk=([a-f0-9]+)/i)?.[1];
      if (jk) {
        return `https://uk.indeed.com/viewjob?jk=${jk}`;
      }
    }

    // 4. Otta / Welcome to the Jungle
    if (host.includes('otta.com')) {
      const match = pathname.match(/\/jobs\/([a-zA-Z0-9_-]+)/i);
      if (match) {
        return `https://app.otta.com/jobs/${match[1]}`;
      }
    }

    // 5. eFinancialCareers
    if (host.includes('efinancialcareers.')) {
      const match = pathname.match(/\/jobs\/(?:.*\/)?([a-zA-Z0-9_-]+)\/?$/i);
      if (match) {
        return `https://www.efinancialcareers.co.uk/jobs/${match[1]}`;
      }
    }

    // Generic job boards (Greenhouse, Lever, Ashby, Workable)
    if (
      host.includes('greenhouse.io') ||
      host.includes('lever.co') ||
      host.includes('ashbyhq.com') ||
      host.includes('workable.com')
    ) {
      return `${parsed.protocol}//${parsed.hostname}${parsed.pathname.replace(/\/+$/, '')}`;
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Extracts all unique canonical job URLs from email text or HTML markup.
 * @param {string} content
 * @returns {string[]}
 */
export function extractJobAlertUrls(content) {
  if (!content || typeof content !== 'string') return [];
  const urlRegex = /https?:\/\/[^\s"'<>\)]+/gi;
  const matches = content.match(urlRegex) || [];
  const canonicalSet = new Set();

  for (const raw of matches) {
    // Unescape common HTML entity encoding in URLs (e.g. &amp; -> &)
    const cleaned = raw.replace(/&amp;/g, '&');
    const canon = canonicalizeJobUrl(cleaned);
    if (canon) {
      canonicalSet.add(canon);
    }
  }

  return [...canonicalSet];
}

/**
 * Extracts and decodes base64url message payload body.
 * @param {object} payload
 * @returns {string}
 */
export function extractEmailBody(payload) {
  if (!payload) return '';
  let body = '';

  if (payload.body?.data) {
    try {
      body += Buffer.from(payload.body.data, 'base64url').toString('utf8');
    } catch {
      // Ignore decode error
    }
  }

  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.body?.data) {
        try {
          body += ' ' + Buffer.from(part.body.data, 'base64url').toString('utf8');
        } catch {
          // Ignore decode error
        }
      }
      if (part.parts) {
        body += ' ' + extractEmailBody(part);
      }
    }
  }

  return body;
}

/**
 * Authenticates via OAuth2 refresh token stored in Windows DPAPI vault.
 * Fails closed if DPAPI secrets are absent.
 * @param {object} [options]
 * @returns {Promise<string|null>} Access token, or null if auth absent
 */
export async function getGmailAccessToken({ fetchFn = fetchBounded, loadSecretFn = loadSecret } = {}) {
  let clientId, clientSecret, refreshToken;
  try {
    clientId = loadSecretFn('GMAIL_CLIENT_ID');
    clientSecret = loadSecretFn('GMAIL_CLIENT_SECRET');
    refreshToken = loadSecretFn('GMAIL_REFRESH_TOKEN');
  } catch (err) {
    return null;
  }

  if (!clientId || !clientSecret || !refreshToken) {
    return null;
  }

  const body = new URLSearchParams({
    client_id: clientId.trim(),
    client_secret: clientSecret.trim(),
    refresh_token: refreshToken.trim(),
    grant_type: 'refresh_token',
  });

  const response = await fetchFn(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`OAUTH_REFRESH_FAILED: HTTP ${response.status} ${errText}`);
  }

  const json = await response.json();
  return json.access_token || null;
}

/**
 * Queries Gmail for recent job alert messages.
 * @param {string} accessToken
 * @param {object} [options]
 * @returns {Promise<Array<object>>}
 */
export async function fetchRecentJobAlerts(accessToken, {
  fetchFn = fetchBounded,
  maxMessages = 25,
  query = 'from:(jobalerts-noreply@linkedin.com OR @reed.co.uk OR @indeed.com OR @indeed.co.uk OR @otta.com OR @welcometothejungle.com OR @efinancialcareers.com) newer_than:2d',
} = {}) {
  const qp = new URLSearchParams({ q: query, maxResults: String(maxMessages) });
  const listUrl = `${GMAIL_BASE}/gmail/v1/users/me/messages?${qp.toString()}`;

  const listRes = await fetchFn(listUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (!listRes.ok) {
    throw new Error(`Gmail API list failed: HTTP ${listRes.status}`);
  }

  const listData = await listRes.json();
  const messages = Array.isArray(listData.messages) ? listData.messages : [];
  const fullMessages = [];

  for (const item of messages.slice(0, maxMessages)) {
    const detailUrl = `${GMAIL_BASE}/gmail/v1/users/me/messages/${item.id}?format=full`;
    const detailRes = await fetchFn(detailUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (detailRes.ok) {
      const detailJson = await detailRes.json();
      fullMessages.push(detailJson);
    }
  }

  return fullMessages;
}

/**
 * Extracts and filters UK roles from alert messages.
 * @param {Array<object>} messages
 * @param {object} candidateProfile
 * @returns {{ roles: Array<object>, totalUrls: number, passedCount: number }}
 */
export function extractAndFilterAlertJobs(messages, candidateProfile) {
  const allExtractedUrls = new Set();
  const parsedRoles = [];

  for (const msg of messages) {
    const bodyText = extractEmailBody(msg.payload);
    const urls = extractJobAlertUrls(bodyText);

    // Also check headers for Subject/From metadata
    const headers = {};
    for (const h of msg.payload?.headers || []) {
      headers[h.name.toLowerCase()] = h.value;
    }
    const subject = headers.subject || '';

    for (const url of urls) {
      allExtractedUrls.add(url);

      // Construct candidate role object from alert context
      const role = {
        title: subject.replace(/^(?:Fwd:\s*|New\s+jobs?:\s*|\d+\s+new\s+jobs?\s+for\s*)/i, '').slice(0, 80).trim() || 'Role from Job Alert',
        company: headers.from ? headers.from.replace(/<.*>/, '').trim() : 'Company via Job Alert',
        location: 'London, UK', // Alerts targeted to candidate's UK preferences
        url,
        description: `Discovered via job alert email: ${subject}. URL: ${url}`,
      };

      // Sanitize description
      const sanitized = sanitizeUntrustedText(role.description);
      role.description = sanitized.sanitizedText;
      role.digest = sanitized.sanitizedSha256;

      // Evaluate UK gates
      const gateEvaluation = evaluateUkGates(role, candidateProfile, { canaryFlagged: sanitized.canaryFlagged });
      if (gateEvaluation.status === 'PASS' || gateEvaluation.status === 'UNKNOWN') {
        parsedRoles.push({
          ...role,
          gateStatus: gateEvaluation.status,
          gateFlags: gateEvaluation.flags,
        });
      }
    }
  }

  return {
    roles: parsedRoles,
    totalUrls: allExtractedUrls.size,
    passedCount: parsedRoles.length,
  };
}

/**
 * Appends vetted alert roles to data/pipeline.md under ## Pending.
 * @param {Array<object>} roles
 * @param {string} dataRoot
 */
export function queueRolesToPipeline(roles, dataRoot) {
  if (!roles || roles.length === 0) return 0;
  const pipelinePath = path.join(dataRoot, 'data', 'pipeline.md');
  const dataDir = path.dirname(pipelinePath);
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }

  let existing = '';
  if (existsSync(pipelinePath)) {
    existing = readFileSync(pipelinePath, 'utf8');
  }

  const linesToAdd = [];
  for (const r of roles) {
    // Avoid duplicate URLs already present in pipeline.md
    if (existing.includes(r.url)) continue;
    linesToAdd.push(`- [ ] **${r.title}** — ${r.company} ([Listing](${r.url})) <!-- gate:${r.gateStatus} -->`);
  }

  if (linesToAdd.length === 0) return 0;

  let newContent;
  if (existing.includes('## Pending')) {
    newContent = existing.replace('## Pending', `## Pending\n${linesToAdd.join('\n')}`);
  } else {
    newContent = `## Pending\n${linesToAdd.join('\n')}\n\n## Processed\n${existing}`;
  }

  writeFileSync(pipelinePath, newContent, 'utf8');
  return linesToAdd.length;
}

/**
 * Top-level runner for Stage 1B Gmail Alerts Scout.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function runGmailAlertsScout({
  dataRoot = 'C:\\CareerOpsData',
  maxMessages = 25,
  fetchFn = fetchBounded,
  loadSecretFn = loadSecret,
  candidateProfile = null,
} = {}) {
  // 1. Check DPAPI Secrets
  const token = await getGmailAccessToken({ fetchFn, loadSecretFn });
  if (!token) {
    return {
      status: 'GMAIL_AUTH_ABSENT',
      alertsScanned: 0,
      urlsExtracted: 0,
      ukPassed: 0,
      queued: 0,
    };
  }

  // 2. Fetch alerts
  const messages = await fetchRecentJobAlerts(token, { fetchFn, maxMessages });

  // 3. Extract & evaluate
  const result = extractAndFilterAlertJobs(messages, candidateProfile || {
    market_defaults: { currency: 'GBP', country: 'GB' },
    uk_compliance: {
      visa_route_category: 'GRADUATE_ROUTE',
      sponsorship_need_future: false,
      target_soc_going_rate_gbp: 41700,
      route_thresholds_gbp: { STANDARD_SKILLED_WORKER: 41700, NEW_ENTRANT: 33400, HOURLY_FLOOR_GBP: 17.13 },
      commutable_locations: ['london', 'reading', 'surrey'],
      accepts_remote_uk: true,
    },
  });

  // 4. Queue to pipeline
  const queued = queueRolesToPipeline(result.roles, dataRoot);

  return {
    status: 'SUCCESS',
    alertsScanned: messages.length,
    urlsExtracted: result.totalUrls,
    ukPassed: result.passedCount,
    queued,
  };
}
