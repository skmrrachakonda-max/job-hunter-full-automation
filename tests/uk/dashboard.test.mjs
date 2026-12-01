// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createDashboardServer, resolveSafeOutputPdf } from '../../dashboard/server.mjs';
import { upsertApplicationRecord } from '../../lib/uk/applications-ledger.mjs';

describe('Local Visual Dashboard (tests/uk/dashboard.test.mjs)', () => {
  it('binds strictly to 127.0.0.1, computes KPIs, and rejects PDF path traversal with 403', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-dashboard-'));
    const dataDir = path.join(dir, 'data');
    const outputDir = path.join(dir, 'output');
    const logsDir = path.join(dir, 'logs');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    const ledgerPath = path.join(dataDir, 'applications.json');
    upsertApplicationRecord(ledgerPath, {
      roleId: '501',
      title: '<script>alert("xss")</script> Financial Analyst',
      company: 'Monzo Bank',
      location: 'London',
      salary: '£48,000',
      sourceUrl: 'https://boards.greenhouse.io/monzo/jobs/501',
      matchScore: 4.6,
      cvArtifactPath: path.join(outputDir, 'Role-501-Financial-Analyst.pdf'),
      status: 'SUBMITTED',
      submittedAt: new Date().toISOString(),
    }, { useLock: false });

    fs.writeFileSync(path.join(outputDir, 'Role-501-Financial-Analyst.pdf'), '%PDF-1.4\n%test', 'utf8');

    const server = createDashboardServer({ dataRoot: dir });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      assert.strictEqual(server.address().address, '127.0.0.1');

      // 1. HTML dashboard serves with escapeHtml XSS protection
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.strictEqual(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('function escapeHtml('), 'UI must include escapeHtml XSS sanitizer');
      assert.ok(html.includes('Bound strictly to 127.0.0.1'));

      // 2. KPI & Applications endpoint
      const apiRes = await fetch(`${baseUrl}/api/applications`);
      assert.strictEqual(apiRes.status, 200);
      const apiJson = await apiRes.json();
      assert.strictEqual(apiJson.kpis.totalDiscovered, 1);
      assert.strictEqual(apiJson.kpis.submittedToday, 1);
      assert.strictEqual(apiJson.kpis.submittedAllTime, 1);

      // 3. Valid PDF inside output/ returns 200
      const okPdf = await fetch(`${baseUrl}/api/pdf?file=Role-501-Financial-Analyst.pdf`);
      assert.strictEqual(okPdf.status, 200);

      // 4. Path traversal returns 403 Forbidden
      const badPdf1 = await fetch(`${baseUrl}/api/pdf?file=../data/applications.json`);
      assert.strictEqual(badPdf1.status, 403);
      const badPdf2 = await fetch(`${baseUrl}/api/pdf?file=..\\..\\Windows\\win.ini`);
      assert.strictEqual(badPdf2.status, 403);
      assert.strictEqual(resolveSafeOutputPdf(outputDir, '../secret.pdf').allowed, false);
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
