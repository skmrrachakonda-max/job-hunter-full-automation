import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerSecretForRedaction, redactSecrets, loadSecret } from '../../lib/uk/dpapi-secrets.mjs';

describe('DPAPI Secrets & Redaction (lib/uk/dpapi-secrets.mjs)', () => {
  it('registers secret and redacts raw, URL-encoded, and base64 forms', () => {
    const secret = 'ReedSuperSecretApiKey_2026';
    registerSecretForRedaction(secret);

    const rawMsg = `Connecting with key ${secret} to reed`;
    assert.strictEqual(redactSecrets(rawMsg), 'Connecting with key [REDACTED] to reed');

    const base64Reed = Buffer.from(`${secret}:`, 'utf8').toString('base64');
    const authHeader = `Authorization: Basic ${base64Reed}`;
    assert.strictEqual(redactSecrets(authHeader), 'Authorization: Basic [REDACTED]');

    const urlEncoded = encodeURIComponent(secret);
    const urlMsg = `https://api.example.com?token=${urlEncoded}`;
    assert.strictEqual(redactSecrets(urlMsg), 'https://api.example.com?token=[REDACTED]');
  });

  it('validates secret name format', () => {
    assert.throws(() => loadSecret('invalid name with spaces'), /Invalid secret name/);
    assert.throws(() => loadSecret('x'), /Invalid secret name/);
  });

  it('loads test secret via environment override', () => {
    process.env['TEST_SECRET_TEST_KEY'] = 'test-val-12345';
    try {
      const val = loadSecret('TEST_KEY');
      assert.strictEqual(val, 'test-val-12345');
      assert.strictEqual(redactSecrets(`Loaded test-val-12345`), 'Loaded [REDACTED]');
    } finally {
      delete process.env['TEST_SECRET_TEST_KEY'];
    }
  });
});
