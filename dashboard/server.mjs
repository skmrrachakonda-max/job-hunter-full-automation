// @ts-check
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { loadApplicationsLedger } from '../lib/uk/applications-ledger.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_ROOT = process.env.CAREER_OPS_ROOT || 'C:\\CareerOpsData';
const HOST = '127.0.0.1';
const DEFAULT_PORT = 4173;

/**
 * Resolve the agy-node.cmd launcher. At runtime process.execPath is the
 * Electron binary; we need the .cmd wrapper which sets ELECTRON_RUN_AS_NODE=1.
 * Falls back to plain `node` on PATH for non-AGY environments.
 */
const AGY_NODE_CMD = (() => {
  const candidates = [
    path.join(
      path.dirname(process.execPath),
      '..', 'AppData', 'Roaming', 'Antigravity', 'bin', 'agy-node.cmd'
    ),
    'C:\\Users\\Admin\\AppData\\Roaming\\Antigravity\\bin\\agy-node.cmd',
    process.env.AGY_NODE_CMD || '',
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return 'node'; // fallback: plain node on PATH
})();

// ── Helpers ──────────────────────────────────────────────────────────────────

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/** Validate a URL scheme — block javascript:, data:, vbscript: etc. */
function isSafeUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const lower = raw.trim().toLowerCase();
  return lower.startsWith('https://') || lower.startsWith('http://');
}

// ── KPI computation ──────────────────────────────────────────────────────────

export function computeKpis(applications = []) {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  let shortlisted = 0;
  let submittedToday = 0;
  let submittedAllTime = 0;
  let needsManualAction = 0;
  let interviewReplies = 0;
  let rejectedFilter = 0;

  for (const app of applications) {
    if (app.status === 'SHORTLISTED') shortlisted++;
    if (app.status === 'SUBMITTED') {
      submittedAllTime++;
      if (typeof app.submittedAt === 'string' && app.submittedAt.startsWith(todayPrefix)) {
        submittedToday++;
      }
    }
    if (app.status === 'NEEDS_MANUAL_ACTION') needsManualAction++;
    if (app.status === 'INTERVIEW_REPLY') interviewReplies++;
    if (app.status === 'REJECTED_FILTER') rejectedFilter++;
  }

  return {
    totalDiscovered: applications.length,
    shortlisted,
    submittedToday,
    submittedAllTime,
    needsManualAction,
    interviewReplies,
    rejectedFilter,
  };
}

// ── PDF path safety ───────────────────────────────────────────────────────────

export function resolveSafeOutputPdf(outputDir, requestedFile) {
  if (!requestedFile || typeof requestedFile !== 'string') {
    return { allowed: false, reason: 'Missing file parameter' };
  }
  const decoded = decodeURIComponent(requestedFile);
  if (
    decoded.includes('..') ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    !decoded.toLowerCase().endsWith('.pdf')
  ) {
    return { allowed: false, reason: 'Path traversal or invalid PDF filename blocked' };
  }
  const baseDir = path.resolve(outputDir);
  const resolved = path.resolve(baseDir, decoded);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return { allowed: false, reason: 'Resolved path escapes output directory' };
  }
  return { allowed: true, path: resolved };
}

// ── Run logs ─────────────────────────────────────────────────────────────────

export function readRecentRunLogs(logsDir, limit = 80) {
  if (!fs.existsSync(logsDir)) return [];
  const files = fs
    .readdirSync(logsDir)
    .filter((f) => /^daily-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .sort()
    .reverse()
    .slice(0, 7);

  const entries = [];
  for (const f of files) {
    if (entries.length >= limit) break; // stop early once cap is hit
    const raw = fs.readFileSync(path.join(logsDir, f), 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      if (entries.length >= limit * 2) break; // per-file soft cap (2× to allow reversal trim)
      try {
        entries.push(JSON.parse(line));
      } catch {
        // Ignore malformed line
      }
    }
  }
  return entries.reverse().slice(0, limit);
}

// ── Dashboard server ──────────────────────────────────────────────────────────

/**
 * Creates the local dashboard HTTP server bound strictly to 127.0.0.1.
 * @param {object} [options]
 */
export function createDashboardServer({
  dataRoot = DEFAULT_DATA_ROOT,
  onTriggerRun = null,
  onSubmitSelected = null,
} = {}) {
  const indexHtmlPath = path.join(__dirname, 'index.html');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${HOST}`);
    const pathname = url.pathname;

    // Basic origin guard — only allow requests from 127.0.0.1 or localhost
    const origin = req.headers['origin'] || '';
    if (origin && !['http://127.0.0.1:4173', 'http://localhost:4173', ''].includes(origin)) {
      sendJson(res, 403, { error: 'FORBIDDEN', reason: 'Cross-origin request blocked' });
      return;
    }

    try {
      // GET / → serve index.html
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(indexHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0',
          'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline';",
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        });
        res.end(html);
        return;
      }

      // GET /api/applications
      if (req.method === 'GET' && pathname === '/api/applications') {
        const ledgerPath = path.join(dataRoot, 'data', 'applications.json');
        const ledger = loadApplicationsLedger(ledgerPath);
        const kpis = computeKpis(ledger.applications);

        // Read submissionDisabled from env/config — not hardcoded
        const submissionDisabled = process.env.CAREER_OPS_SUBMISSION_DISABLED === '1' ||
          process.env.SUBMISSION_DISABLED === 'true';
        const maxApplyCap = Number(process.env.CAREER_OPS_MAX_APPLY || 5);

        // Sanitize sourceUrls before sending to UI (block javascript: etc.)
        const safeApps = ledger.applications.map((app) => ({
          ...app,
          sourceUrl: isSafeUrl(app.sourceUrl) ? app.sourceUrl : '#',
        }));

        sendJson(res, 200, {
          updatedAt: ledger.updatedAt,
          submissionDisabled,
          maxApplyCap,
          kpis,
          applications: safeApps,
        });
        return;
      }

      // GET /api/runs
      if (req.method === 'GET' && pathname === '/api/runs') {
        const logsDir = path.join(dataRoot, 'logs');
        const runs = readRecentRunLogs(logsDir);
        sendJson(res, 200, { runs });
        return;
      }

      // GET /api/cv-html?file=<basename>.html — inline CV HTML viewer
      if (req.method === 'GET' && pathname === '/api/cv-html') {
        const fileParam = url.searchParams.get('file') || '';
        const outputDir = path.join(dataRoot, 'output');
        // Reuse same traversal guard, just for .html instead of .pdf
        const decoded = decodeURIComponent(fileParam);
        if (
          !decoded ||
          decoded.includes('..') ||
          decoded.includes('/') ||
          decoded.includes('\\') ||
          !decoded.toLowerCase().endsWith('.html')
        ) {
          sendJson(res, 403, { error: 'FORBIDDEN', reason: 'Path traversal or invalid HTML filename' });
          return;
        }
        const baseDir = path.resolve(outputDir);
        const resolved = path.resolve(baseDir, decoded);
        if (!resolved.startsWith(baseDir + path.sep)) {
          sendJson(res, 403, { error: 'FORBIDDEN', reason: 'Resolved path escapes output directory' });
          return;
        }
        if (!fs.existsSync(resolved)) {
          sendJson(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        const htmlBytes = fs.readFileSync(resolved, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'SAMEORIGIN',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; font-src 'self';",
        });
        res.end(htmlBytes);
        return;
      }

      // GET /api/pdf?file=<basename>.pdf
      if (req.method === 'GET' && pathname === '/api/pdf') {
        const fileParam = url.searchParams.get('file') || '';
        const outputDir = path.join(dataRoot, 'output');
        const check = resolveSafeOutputPdf(outputDir, fileParam);
        if (!check.allowed) {
          sendJson(res, 403, { error: 'FORBIDDEN', reason: check.reason });
          return;
        }
        if (!fs.existsSync(check.path)) {
          sendJson(res, 404, { error: 'NOT_FOUND' });
          return;
        }
        const pdfBytes = fs.readFileSync(check.path);
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="${path.basename(check.path)}"`,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'",
        });
        res.end(pdfBytes);
        return;
      }

      // POST /api/trigger-run
      if (req.method === 'POST' && pathname === '/api/trigger-run') {
        const lockPath = path.join(dataRoot, 'data', 'run.lock');
        if (fs.existsSync(lockPath)) {
          sendJson(res, 409, { error: 'LOCK_HELD', message: 'A pipeline run is already active.' });
          return;
        }
        const body = await readJsonBody(req);
        const dryRun = Boolean(body.dryRun);
        const maxApply = Math.min(Math.max(0, Number(body.maxApply ?? 5)), 5);

        if (onTriggerRun) {
          const result = await onTriggerRun({ dryRun, maxApply });
          sendJson(res, 202, { status: 'STARTED', dryRun, maxApply, result });
          return;
        }

        const psScript = path.join(REPO_ROOT, 'scripts', 'run-daily-agents.ps1');
        const psArgs = [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript,
          '-MaxApply', String(maxApply),
        ];
        if (dryRun) psArgs.push('-DryRun');

        const child = spawn('powershell.exe', psArgs, {
          detached: true,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        child.on('error', (err) => {
          console.error('[dashboard] Failed to spawn pipeline run:', err.message);
        });
        child.unref();
        sendJson(res, 202, { status: 'STARTED', pid: child.pid, dryRun, maxApply });
        return;
      }

      // POST /api/submit-selected
      if (req.method === 'POST' && pathname === '/api/submit-selected') {
        const lockPath = path.join(dataRoot, 'data', 'applications.lock');
        if (fs.existsSync(lockPath)) {
          sendJson(res, 409, { error: 'LOCK_HELD', message: 'Ledger lock is active.' });
          return;
        }
        const body = await readJsonBody(req);
        const roleIds = Array.isArray(body.roleIds)
          ? body.roleIds.map(String).slice(0, 5)
          : [];
        const dryRun = Boolean(body.dryRun);
        const maxApply = Math.min(Math.max(1, Number(body.maxApply ?? 5)), 5);

        if (roleIds.length === 0) {
          sendJson(res, 400, { error: 'BAD_REQUEST', message: 'No roleIds selected.' });
          return;
        }

        if (onSubmitSelected) {
          const result = await onSubmitSelected({ roleIds, dryRun, maxApply });
          sendJson(res, 200, result);
          return;
        }

        const cliScript = path.join(REPO_ROOT, 'scripts', 'auto-submit-cli.mjs');
        const cliArgs = [cliScript, '--role-ids', roleIds.join(','), '--max-apply', String(maxApply)];
        if (dryRun) cliArgs.push('--dry-run');

        // Spawn via agy-node.cmd (the .cmd wrapper sets ELECTRON_RUN_AS_NODE=1 correctly)
        // Using cmd.exe /c so Windows resolves the .cmd extension properly in a detached process
        const child = spawn(
          'cmd.exe',
          ['/c', AGY_NODE_CMD, ...cliArgs],
          {
            detached: true,
            stdio: ['ignore', 'ignore', 'ignore'],
          }
        );
        child.on('error', (err) => {
          console.error('[dashboard] Failed to spawn auto-submit CLI:', err.message);
        });
        child.unref();
        sendJson(res, 202, { status: 'STARTED', roleIds, maxApply, dryRun });
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      console.error('[dashboard] Request error:', err.message);
      sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err.message });
    }
  });

  return server;
}

// ── Entry point ───────────────────────────────────────────────────────────────

if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const server = createDashboardServer({ dataRoot: DEFAULT_DATA_ROOT });

  server.listen(port, HOST, () => {
    console.log(`Career-Ops Local Dashboard listening strictly on http://${HOST}:${port}`);
    console.log(`Data Root: ${DEFAULT_DATA_ROOT}`);
    console.log(`Node launcher: ${AGY_NODE_CMD}`);
  });

  // Graceful shutdown
  const shutdown = (signal) => {
    console.log(`[dashboard] ${signal} received — closing server…`);
    server.close(() => {
      console.log('[dashboard] Server closed cleanly.');
      process.exit(0);
    });
    // Force-exit after 5 s if connections hang
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));
}
