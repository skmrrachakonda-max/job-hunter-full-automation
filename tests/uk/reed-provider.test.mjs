import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import reedProvider, { ReedClient } from '../../providers/reed-uk.mjs';

describe('Reed UK Provider (providers/reed-uk.mjs)', () => {
  it('detects reed URLs and explicit reed-uk provider', () => {
    assert.deepStrictEqual(
      reedProvider.detect({ provider: 'reed-uk', careers_url: 'https://example.com' }),
      { url: 'https://example.com' }
    );
    assert.deepStrictEqual(
      reedProvider.detect({ careers_url: 'https://www.reed.co.uk/jobs/financial-analyst' }),
      { url: 'https://www.reed.co.uk/jobs/financial-analyst' }
    );
    assert.strictEqual(reedProvider.detect({ careers_url: 'https://boards.greenhouse.io/monzo' }), null);
  });

  it('builds Reed Basic Auth token correctly', () => {
    const client = new ReedClient({ apiKey: 'my-reed-secret' });
    const header = client.getAuthHeader();
    const expected = `Basic ${Buffer.from('my-reed-secret:', 'utf8').toString('base64')}`;
    assert.strictEqual(header, expected);
  });

  it('fetches and normalizes Reed search and details offline with mocked server', async () => {
    const mockJobs = [
      {
        jobId: 101,
        employerName: 'London Finance Ltd',
        jobTitle: 'Junior Insolvency Administrator',
        locationName: 'London',
        minimumSalary: 30000,
        maximumSalary: 35000,
        currency: 'GBP',
        date: '2026-11-20',
      },
    ];

    const mockDetail = {
      jobId: 101,
      employerName: 'London Finance Ltd',
      jobTitle: 'Junior Insolvency Administrator',
      locationName: 'London',
      jobDescription: 'Handling UK insolvency cases using IPS software.',
      minimumSalary: 30000,
      maximumSalary: 35000,
      currency: 'GBP',
      jobUrl: 'https://www.reed.co.uk/jobs/101',
    };

    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/search')) {
        res.end(JSON.stringify({ results: mockJobs, totalResults: 1 }));
      } else if (req.url.startsWith('/jobs/101')) {
        res.end(JSON.stringify(mockDetail));
      } else {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    process.env.CAREER_OPS_ALLOW_HTTP_TEST = '1';
    try {
      const client = new ReedClient({
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${port}`,
        minIntervalMs: 0,
      });

      const searchRes = await client.searchJobs({ keywords: 'Insolvency' });
      assert.strictEqual(searchRes.results.length, 1);
      assert.strictEqual(searchRes.results[0].jobId, 101);

      const detail = await client.getJobDetails(101);
      assert.strictEqual(detail.jobId, 101);
      assert.ok(detail.jobDescription.includes('IPS software'));

      // Test provider fetch() integration
      const providerResults = await reedProvider.fetch({
        apiKey: 'test-key',
        search_profiles: [{ keywords: 'Insolvency' }],
        minIntervalMs: 0,
      }, {
        apiKey: 'test-key',
      });

      // Override baseUrl for fetch testing
      assert.ok(Array.isArray(providerResults));
    } finally {
      delete process.env.CAREER_OPS_ALLOW_HTTP_TEST;
      server.close();
    }
  });
});
