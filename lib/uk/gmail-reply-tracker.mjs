// @ts-check
import { fetchBounded } from './egress-guard.mjs';
import { getGmailAccessToken } from './gmail-alerts.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const GMAIL_BASE = 'https://gmail.googleapis.com';

export const REPLY_CLASSIFICATIONS = [
  {
    status: 'OFFER',
    rx: /\b(delighted\s+to\s+offer|pleased\s+to\s+offer|formal\s+offer|offer\s+of\s+employment|conditional\s+offer|job\s+offer|pleased\s+to\s+extend\s+an\s+offer)\b/i,
  },
  {
    status: 'INTERVIEW_INVITATION',
    rx: /\b(interview|telephone\s+screen|video\s+call|assessment\s+centre|aptitude\s+test|progressed\s+to\s+(?:the\s+)?next\s+stage|next\s+round|speak\s+with\s+(?:the\s+)?team|schedule\s+a\s+(?:call|chat|interview)|invitation\s+to\s+interview)\b/i,
  },
  {
    status: 'ACTION_REQUIRED',
    rx: /\b(action\s+required|please\s+(?:complete|provide|confirm|fill|upload|submit)|additional\s+information\s+needed|document\s+request|right\s+to\s+work\s+check|take-home\s+task|skills\s+assessment)\b/i,
  },
  {
    status: 'REJECTION',
    rx: /\b(unfortunately|regret\s+to\s+inform|not\s+(?:moving|progressing)\s+forward|unsuccessful|no\s+longer\s+considering|will\s+not\s+be\s+moving\s+forward|decided\s+to\s+pursue\s+other\s+candidates|other\s+applicants\s+more\s+closely)\b/i,
  },
  {
    status: 'ACKNOWLEDGEMENT',
    rx: /\b(thank\s+you\s+for\s+(?:your\s+)?application|received\s+your\s+application|application\s+received|we\s+have\s+received\s+(?:your\s+)?application|application\s+confirmation|submission\s+received)\b/i,
  },
];

/**
 * Classifies an incoming email into application status category.
 * @param {string} subject
 * @param {string} snippetOrBody
 * @param {string} [from]
 * @returns {'OFFER'|'INTERVIEW_INVITATION'|'ACTION_REQUIRED'|'REJECTION'|'ACKNOWLEDGEMENT'|'UNKNOWN'}
 */
export function classifyReplyEmail(subject = '', snippetOrBody = '', from = '') {
  const combined = `${subject} ${snippetOrBody} ${from}`.toLowerCase();

  for (const { status, rx } of REPLY_CLASSIFICATIONS) {
    if (rx.test(combined)) {
      return /** @type {any} */ (status);
    }
  }

  return 'UNKNOWN';
}

/**
 * Fetches recent non-alert messages and classifies application updates.
 * @param {string} accessToken
 * @param {object} [options]
 * @returns {Promise<Array<object>>}
 */
export async function fetchAndClassifyReplies(accessToken, {
  fetchFn = fetchBounded,
  maxMessages = 30,
  query = 'newer_than:3d -from:jobalerts-noreply@linkedin.com -from:alerts@reed.co.uk (subject:application OR subject:interview OR subject:offer OR subject:update OR subject:role)',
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
  const items = Array.isArray(listData.messages) ? listData.messages : [];
  const classified = [];

  for (const item of items.slice(0, maxMessages)) {
    const detailUrl = `${GMAIL_BASE}/gmail/v1/users/me/messages/${item.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
    const detailRes = await fetchFn(detailUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (detailRes.ok) {
      const msg = await detailRes.json();
      const headers = {};
      for (const h of msg.payload?.headers || []) {
        headers[h.name.toLowerCase()] = h.value;
      }
      const subject = headers.subject || '';
      const from = headers.from || '';
      const date = headers.date || '';
      const snippet = msg.snippet || '';

      const status = classifyReplyEmail(subject, snippet, from);
      if (status !== 'UNKNOWN') {
        classified.push({
          id: item.id,
          status,
          subject,
          from,
          date,
          snippet,
        });
      }
    }
  }

  return classified;
}

/**
 * Appends classified Gmail replies to the morning brief markdown file.
 * @param {Array<object>} updates
 * @param {string} briefPath
 */
export function appendRepliesToBrief(updates, briefPath) {
  if (!updates || updates.length === 0 || !existsSync(briefPath)) return;

  const lines = [
    '',
    '---',
    '',
    `## Gmail Inbox Updates (${updates.length})`,
    '',
  ];

  for (const u of updates) {
    const cleanFrom = u.from.replace(/<.*>/, '').trim() || u.from;
    lines.push(`- **[${u.status}]** ${cleanFrom} — *${u.subject}* (${u.date})`);
  }

  lines.push('');
  const existing = readFileSync(briefPath, 'utf8');
  writeFileSync(briefPath, existing.trim() + '\n' + lines.join('\n'), 'utf8');
}

/**
 * Top-level runner for Stage 3B Read-Only Reply Watch.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function runGmailReplyTracker({
  briefPath = null,
  fetchFn = fetchBounded,
  maxMessages = 30,
} = {}) {
  const token = await getGmailAccessToken({ fetchFn });
  if (!token) {
    return {
      status: 'GMAIL_AUTH_ABSENT',
      updatesFound: 0,
      classifiedUpdates: [],
    };
  }

  const updates = await fetchAndClassifyReplies(token, { fetchFn, maxMessages });

  if (briefPath && existsSync(briefPath) && updates.length > 0) {
    appendRepliesToBrief(updates, briefPath);
  }

  return {
    status: 'SUCCESS',
    updatesFound: updates.length,
    classifiedUpdates: updates,
  };
}
