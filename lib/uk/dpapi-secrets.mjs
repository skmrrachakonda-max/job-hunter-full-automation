import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PS_SCRIPT = path.resolve(__dirname, '../../scripts/dpapi-secrets.ps1');

const registeredPatterns = new Set();

/**
 * Registers a secret value and its encoding variants for log redaction.
 * @param {string} secretValue
 */
export function registerSecretForRedaction(secretValue) {
  if (!secretValue || typeof secretValue !== 'string') return;
  const trimmed = secretValue.trim();
  if (trimmed.length < 3) return;

  const variants = [
    trimmed,
    encodeURIComponent(trimmed),
    Buffer.from(trimmed, 'utf8').toString('base64'),
    Buffer.from(`${trimmed}:`, 'utf8').toString('base64'), // Reed Basic Auth token format
  ];
  for (const v of variants) {
    if (v.length >= 3) {
      registeredPatterns.add(v);
    }
  }
}

/**
 * Redacts all registered secret tokens from a given string.
 * @param {string} text
 * @returns {string} Redacted text
 */
export function redactSecrets(text) {
  if (!text) return text;
  let out = String(text);
  const sorted = [...registeredPatterns].sort((a, b) => b.length - a.length);
  for (const token of sorted) {
    out = out.split(token).join('[REDACTED]');
  }
  return out;
}

/**
 * Loads a secret from the Windows DPAPI vault.
 * Falls back to process.env in non-production test environments.
 * @param {string} name
 * @param {object} [options]
 * @returns {string} Plaintext secret value
 */
export function loadSecret(name, { scriptPath = DEFAULT_PS_SCRIPT } = {}) {
  if (!/^[A-Z0-9_]{2,64}$/.test(name)) {
    throw new Error(`Invalid secret name: ${name}`);
  }

  // Allow test overrides
  if (process.env[`TEST_SECRET_${name}`]) {
    const val = process.env[`TEST_SECRET_${name}`];
    registerSecretForRedaction(val);
    return val;
  }

  if (process.platform === 'win32') {
    try {
      const value = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Action', 'get', '-Name', name],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }
      );
      registerSecretForRedaction(value);
      return value;
    } catch (err) {
      // In testing or fallback environments
      if (process.env[name]) {
        const envVal = process.env[name];
        registerSecretForRedaction(envVal);
        return envVal;
      }
      throw new Error(`SECRET_NOT_FOUND:${name}`);
    }
  }

  const envVal = process.env[name];
  if (!envVal) throw new Error(`SECRET_NOT_FOUND:${name}`);
  registerSecretForRedaction(envVal);
  return envVal;
}

/**
 * Saves a secret to the DPAPI vault (Windows only).
 * @param {string} name
 * @param {string} value
 * @param {object} [options]
 */
export function setSecret(name, value, { scriptPath = DEFAULT_PS_SCRIPT } = {}) {
  if (!/^[A-Z0-9_]{2,64}$/.test(name)) {
    throw new Error(`Invalid secret name: ${name}`);
  }
  if (!value || typeof value !== 'string') {
    throw new Error('Secret value must be a non-empty string');
  }

  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Action', 'set', '-Name', name, '-Value', value],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 }
    );
    registerSecretForRedaction(value);
  } else {
    process.env[name] = value;
    registerSecretForRedaction(value);
  }
}
