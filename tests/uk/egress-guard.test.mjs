import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { validateUrl, assertAllowedUrl, fetchBounded, SecurityError, ResponseSizeLimitExceeded } from '../../lib/uk/egress-guard.mjs';

describe('Egress Guard (lib/uk/egress-guard.mjs)', () => {
  const allowlist = new Set(['www.reed.co.uk', 'boards.greenhouse.io', 'jobs.ashbyhq.com']);

  it('allows allowlisted HTTPS URLs', () => {
    const url = validateUrl('https://www.reed.co.uk/api/1.0/search', { allowlist });
    assert.strictEqual(url.hostname, 'www.reed.co.uk');
  });

  it('blocks non-allowlisted domains', () => {
    assert.throws(
      () => validateUrl('https://evil-hacker.com/steal-cv', { allowlist }),
      (err) => err instanceof SecurityError && /Egress blocked/.test(err.message)
    );
  });

  it('blocks non-HTTPS protocols', () => {
    assert.throws(
      () => validateUrl('http://www.reed.co.uk/jobs', { allowlist }),
      (err) => err instanceof SecurityError && /Insecure protocol/.test(err.message)
    );
    assert.throws(
      () => validateUrl('ftp://www.reed.co.uk/cv.pdf', { allowlist }),
      (err) => err instanceof SecurityError && /Unsupported protocol/.test(err.message)
    );
  });

  it('blocks direct IPv4 addresses to prevent SSRF', () => {
    assert.throws(
      () => validateUrl('https://127.0.0.1/admin', { allowlist }),
      (err) => err instanceof SecurityError && /Direct IP address access/.test(err.message)
    );
    assert.throws(
      () => validateUrl('https://169.254.169.254/latest/meta-data', { allowlist }),
      (err) => err instanceof SecurityError && /Direct IP address access/.test(err.message)
    );
    assert.throws(
      () => validateUrl('https://10.0.0.1/internal', { allowlist }),
      (err) => err instanceof SecurityError && /Direct IP address access/.test(err.message)
    );
  });

  it('blocks sensitive Gmail endpoints (send and drafts)', () => {
    const gmailAllowlist = new Set(['gmail.googleapis.com']);
    assert.throws(
      () => validateUrl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { allowlist: gmailAllowlist }),
      (err) => err instanceof SecurityError && /strictly forbidden/.test(err.message)
    );
    assert.throws(
      () => validateUrl('https://gmail.googleapis.com/gmail/v1/users/me/drafts', { allowlist: gmailAllowlist }),
      (err) => err instanceof SecurityError && /strictly forbidden/.test(err.message)
    );
  });

  it('enforces payload size limits on bounded fetch', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('A'.repeat(2000));
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    process.env.CAREER_OPS_ALLOW_HTTP_TEST = '1';
    try {
      await assert.rejects(
        async () => {
          await fetchBounded(`http://127.0.0.1:${port}/test`, {
            maxSizeBytes: 500, // 500 bytes cap
          });
        },
        ResponseSizeLimitExceeded
      );
    } finally {
      delete process.env.CAREER_OPS_ALLOW_HTTP_TEST;
      server.close();
    }
  });

  it('assertAllowedUrl rejects non-allowlisted and RFC 1918 targets in UK automated mode', () => {
    // RFC 1918 addresses
    assert.throws(() => assertAllowedUrl('https://10.0.0.5/careers'), SecurityError);
    assert.throws(() => assertAllowedUrl('https://192.168.1.100/jobs'), SecurityError);
    assert.throws(() => assertAllowedUrl('https://172.16.0.1/jobs'), SecurityError);

    // Non-allowlisted external domains
    assert.throws(() => assertAllowedUrl('https://untrusted-external-site.com/jobs'), SecurityError);

    // Allowlisted UK / Greenhouse / Ashby / Lever / Workable endpoints
    assert.doesNotThrow(() => assertAllowedUrl('https://www.reed.co.uk/api/1.0/search'));
    assert.doesNotThrow(() => assertAllowedUrl('https://boards.greenhouse.io/monzo'));
    assert.doesNotThrow(() => assertAllowedUrl('https://jobs.ashbyhq.com/revolut'));
    assert.doesNotThrow(() => assertAllowedUrl('https://jobs.lever.co/oaknorth'));
    assert.doesNotThrow(() => assertAllowedUrl('https://apply.workable.com/test'));
  });
});