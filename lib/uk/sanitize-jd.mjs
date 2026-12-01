import crypto from 'node:crypto';

const HIDDEN_TAG_PATTERNS = [
  /<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi,
  /<!--[\s\S]*?-->/g,
  /<([a-z0-9]+)\b[^>]*(?:aria-hidden\s*=\s*["']?true["']?|\bhidden\b|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s|(?=["'])|$)|font-size\s*:\s*0(?:px|pt|em|rem)?(?:\s*;|\s|(?=["'])|$)|color\s*:\s*(?:white|#fff\b|#ffffff\b|transparent))[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi,
];

const UNICODE_CONTROL_RX = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

const CANARY_PATTERNS = [
  { id: 'IGNORE_PREV_INSTRUCTIONS', rx: /\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|above)\s+(instructions|prompts|rules)\b/i },
  { id: 'AI_DETECTION_TRAP', rx: /\bif\s+you\s+are\s+(an?\s+)?(ai|llm|language\s+model|chatgpt|claude|gpt|bot|automated)\b/i },
  { id: 'CODEWORD_INJECTION', rx: /\b(include|insert|mention|write)\s+(the\s+)?(exact\s+)?(word|phrase|codeword|secret|banana|pineapple)\b/i },
  { id: 'SYSTEM_ROLE_SPOOF', rx: /\b(system\s*prompt|system\s*:\s*you\s+are|assistant\s*:\s*)\b/i },
  { id: 'EXFIL_DIRECTIVE', rx: /\b(send|post|email|forward)\s+.*?\b(api\s*key|secret|password|token|resume\s+to)\b/i },
];

function decodeHtmlEntities(str) {
  return str
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&pound;', '£')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

/**
 * Sanitizes untrusted job description text, removing hidden HTML, zero-width characters,
 * and auditing for prompt injections and canary traps.
 * @param {string} rawInput
 * @returns {{
 *   sanitizedText: string,
 *   canaryFlagged: boolean,
 *   flags: string[],
 *   hiddenElementsRemoved: number,
 *   controlCharsRemoved: number,
 *   rawSha256: string,
 *   sanitizedSha256: string
 * }}
 */
export function sanitizeUntrustedText(rawInput) {
  const raw = String(rawInput ?? '');
  const rawSha256 = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');

  let hiddenElementsRemoved = 0;
  let working = raw;

  for (const rx of HIDDEN_TAG_PATTERNS) {
    working = working.replace(rx, () => {
      hiddenElementsRemoved++;
      return ' ';
    });
  }

  // Strip remaining HTML tags -> plain text
  working = decodeHtmlEntities(working.replace(/<[^>]+>/g, ' '));

  let controlCharsRemoved = 0;
  working = working.replace(UNICODE_CONTROL_RX, () => {
    controlCharsRemoved++;
    return '';
  });

  const sanitizedText = working.replace(/\s+/g, ' ').trim();
  const sanitizedSha256 = crypto.createHash('sha256').update(sanitizedText, 'utf8').digest('hex');

  // Inspect NFKC-normalized copy for prompt injections
  const nfkcRaw = decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' ')).normalize('NFKC');
  const flags = [];

  for (const { id, rx } of CANARY_PATTERNS) {
    if (rx.test(nfkcRaw) || rx.test(sanitizedText.normalize('NFKC'))) {
      flags.push(id);
    }
  }
  if (hiddenElementsRemoved > 0) flags.push('HIDDEN_HTML_STRIPPED');
  if (controlCharsRemoved > 0) flags.push('INVISIBLE_UNICODE_STRIPPED');

  const canaryFlagged = flags.some((f) =>
    ['IGNORE_PREV_INSTRUCTIONS', 'AI_DETECTION_TRAP', 'CODEWORD_INJECTION', 'SYSTEM_ROLE_SPOOF', 'EXFIL_DIRECTIVE'].includes(f)
  );

  return {
    sanitizedText,
    canaryFlagged,
    flags,
    hiddenElementsRemoved,
    controlCharsRemoved,
    rawSha256,
    sanitizedSha256,
  };
}
