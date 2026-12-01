import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactSecrets } from './dpapi-secrets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class SecurityError extends Error {
  constructor(message) {
    super(redactSecrets(message));
    this.name = 'SecurityError';
  }
}

export class RedirectLimitExceeded extends Error {
  constructor(message) {
    super(redactSecrets(message));
    this.name = 'RedirectLimitExceeded';
  }
}

export class ResponseSizeLimitExceeded extends Error {
  constructor(message) {
    super(redactSecrets(message));
    this.name = 'ResponseSizeLimitExceeded';
  }
}

const DEFAULT_ALLOWLIST_PATH = path.resolve(__dirname, '../../config/allowlist.json');
const DEFAULT_MAX_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB payload cap
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 15000;

let cachedAllowlist = null;
let cachedAllowlistPath = null;

export function loadAllowlist(configPath = DEFAULT_ALLOWLIST_PATH) {
  if (cachedAllowlist && cachedAllowlistPath === configPath) {
    return cachedAllowlist;
  }
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const set = new Set((parsed.allowedHosts || []).map((h) => String(h).toLowerCase().trim()));
    cachedAllowlist = set;
    cachedAllowlistPath = configPath;
    return set;
  } catch (err) {
    throw new SecurityError(`Failed to load allowlist from ${configPath}: ${err.message}`);
  }
}

export function resetAllowlistCache() {
  cachedAllowlist = null;
  cachedAllowlistPath = null;
}

export function validateUrl(targetUrl, { allowlist = null, allowlistPath = DEFAULT_ALLOWLIST_PATH } = {}) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch (err) {
    throw new SecurityError(`Invalid URL '${targetUrl}': ${err.message}`);
  }

  const isTestMode = process.env.CAREER_OPS_ALLOW_HTTP_TEST === '1' || process.env.JOBHUNTER_ALLOW_HTTP_TEST === '1';
  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1';

  // Protocol check: HTTPS only, except loopback when test mode is enabled
  if (parsed.protocol === 'http:') {
    if (!isTestMode || !isLoopback) {
      throw new SecurityError(`Insecure protocol 'http:' is forbidden. HTTPS is required.`);
    }
  } else if (parsed.protocol !== 'https:') {
    throw new SecurityError(`Unsupported protocol '${parsed.protocol}'. Only HTTPS is allowed.`);
  }

  const hostname = parsed.hostname.toLowerCase();

  // SSRF prevention: reject private/link-local/loopback IPv4 literals unless test loopback
  const ipv4Regex = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  if (ipv4Regex.test(hostname)) {
    if (!isTestMode || !isLoopback) {
      throw new SecurityError(`Direct IP address access '${hostname}' is forbidden for SSRF prevention.`);
    }
  }

  // Allowlist hostname check
  if (!(isTestMode && isLoopback)) {
    const allowed = allowlist || loadAllowlist(allowlistPath);
    if (!allowed.has(hostname)) {
      throw new SecurityError(`Egress blocked: Host '${hostname}' is not in the allowlist.`);
    }
  }

  // Specific hard-block rules: Gmail write/send/draft/modify/trash/delete are strictly forbidden
  if (hostname === 'gmail.googleapis.com') {
    const pathLower = parsed.pathname.toLowerCase();
    if (
      pathLower.includes('/send') ||
      pathLower.includes('/drafts') ||
      pathLower.includes('/modify') ||
      pathLower.includes('/trash') ||
      pathLower.includes('/delete') ||
      pathLower.includes('/batch')
    ) {
      throw new SecurityError(`Egress blocked: Gmail endpoint '${parsed.pathname}' is strictly forbidden by policy.`);
    }
  }

  return parsed;
}

export async function fetchBounded(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    maxSizeBytes = DEFAULT_MAX_SIZE_BYTES,
    allowlist = null,
    allowlistPath = DEFAULT_ALLOWLIST_PATH,
  } = options;

  let targetParsed;
  try {
    targetParsed = new URL(url);
  } catch (err) {
    throw new SecurityError(`Invalid URL '${url}': ${err.message}`);
  }

  const isOauth2TokenPost =
    method.toUpperCase() === 'POST' &&
    targetParsed.hostname.toLowerCase() === 'oauth2.googleapis.com' &&
    targetParsed.pathname.toLowerCase() === '/token';

  const allowedMethods = ['GET', 'HEAD'];
  if (!allowedMethods.includes(method.toUpperCase()) && !isOauth2TokenPost) {
    throw new SecurityError(`HTTP method '${method}' is not permitted by egress policy. Only GET and HEAD are allowed.`);
  }

  let currentUrl = url;
  let currentHeaders = { ...headers };
  let redirectCount = 0;

  while (true) {
    const validatedUrl = validateUrl(currentUrl, { allowlist, allowlistPath });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);

    let response;
    try {
      response = await fetch(validatedUrl.toString(), {
        method,
        headers: currentHeaders,
        body,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeoutId);
      const safeMsg = redactSecrets(err.message);
      throw new Error(`Network request failed: ${safeMsg}`);
    }

    // Handle manual redirects
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      clearTimeout(timeoutId);
      redirectCount++;
      if (redirectCount > maxRedirects) {
        throw new RedirectLimitExceeded(`Redirect limit exceeded (${maxRedirects})`);
      }

      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Redirect HTTP ${response.status} missing 'Location' header`);
      }

      const nextUrl = new URL(location, currentUrl).toString();
      const nextParsed = new URL(nextUrl);
      const origParsed = new URL(currentUrl);

      // Strip sensitive authorization header across different domains
      if (nextParsed.hostname !== origParsed.hostname) {
        delete currentHeaders.Authorization;
        delete currentHeaders.authorization;
      }

      currentUrl = nextUrl;
      continue;
    }

    // Stream and enforce max body size
    try {
      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader) {
        const contentLength = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(contentLength) && contentLength > maxSizeBytes) {
          throw new ResponseSizeLimitExceeded(`Response content-length (${contentLength} bytes) exceeds limit (${maxSizeBytes} bytes)`);
        }
      }

      const chunks = [];
      let totalBytes = 0;

      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              totalBytes += value.length;
              if (totalBytes > maxSizeBytes) {
                await reader.cancel();
                throw new ResponseSizeLimitExceeded(`Response body size exceeded limit (${maxSizeBytes} bytes)`);
              }
              chunks.push(value);
            }
          }
        } finally {
          reader.releaseLock();
        }
      }

      clearTimeout(timeoutId);

      const bodyBuffer = Buffer.concat(chunks);

      return {
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        headers: response.headers,
        url: currentUrl,
        bytes: bodyBuffer,
        text() {
          return bodyBuffer.toString('utf8');
        },
        json() {
          const text = bodyBuffer.toString('utf8');
          try {
            return JSON.parse(text);
          } catch (err) {
            throw new Error(`Failed to parse response JSON: ${err.message}`);
          }
        },
      };
    } catch (err) {
      clearTimeout(timeoutId);
      if (err instanceof ResponseSizeLimitExceeded) {
        throw err;
      }
      throw new Error(`Failed reading response: ${redactSecrets(err.message)}`);
    }
  }
}

/**
 * Validates and asserts that a target URL is allowlisted and not an SSRF/private target.
 * Throws SecurityError if disallowed.
 * @param {string} targetUrl
 * @param {object} [options]
 * @returns {URL}
 */
export function assertAllowedUrl(targetUrl, options = {}) {
  return validateUrl(targetUrl, options);
}