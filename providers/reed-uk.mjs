// @ts-check
import { fetchBounded } from '../lib/uk/egress-guard.mjs';
import { loadSecret } from '../lib/uk/dpapi-secrets.mjs';

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ReedClient {
  constructor({
    apiKey = null,
    baseUrl = 'https://www.reed.co.uk/api/1.0',
    minIntervalMs = 1050,
    allowlist = null,
    rejectRedirects = false,
  } = {}) {
    this.apiKey = apiKey || (process.env.REED_API_KEY || null);
    if (!this.apiKey) {
      try {
        this.apiKey = loadSecret('REED_API_KEY');
      } catch {
        // May be provided later or in tests
      }
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.minIntervalMs = minIntervalMs;
    this.allowlist = allowlist;
    this.rejectRedirects = rejectRedirects;
    this.lastRequestTime = 0;
  }

  getAuthHeader() {
    if (!this.apiKey) {
      throw new Error('ReedClient requires an apiKey (configured in DPAPI vault or environment)');
    }
    const token = Buffer.from(`${this.apiKey}:`, 'utf8').toString('base64');
    return `Basic ${token}`;
  }

  async pacedFetch(url) {
    const parsed = new URL(url);
    const validEndpoints = ['/api/1.0/search', '/api/1.0/jobs', '/search', '/jobs'];
    const isDocEndpoint = validEndpoints.some((ep) => parsed.pathname === ep || parsed.pathname.startsWith(ep + '/'));
    if (!isDocEndpoint) {
      throw new Error(`ENDPOINT_NOT_PERMITTED: Only documented Reed search and job details endpoints are allowed (${parsed.pathname})`);
    }

    const now = Date.now();
    const elapsed = now - this.lastRequestTime;
    if (elapsed < this.minIntervalMs) {
      await sleep(this.minIntervalMs - elapsed);
    }
    this.lastRequestTime = Date.now();

    const response = await fetchBounded(url, {
      method: 'GET',
      headers: {
        Authorization: this.getAuthHeader(),
      },
      allowlist: this.allowlist,
      maxRedirects: this.rejectRedirects ? 0 : 3,
    });

    if (response.status === 401 || response.status === 403) {
      throw new Error(`REED_AUTH_ERROR: Authentication failed with HTTP ${response.status}`);
    }

    if (response.status === 429) {
      throw new Error(`REED_THROTTLED: Rate limit exceeded with HTTP 429`);
    }

    return response;
  }

  async searchJobs({
    keywords,
    locationName = 'London',
    distanceFromLocation = 15,
    resultsToTake = 50,
    resultsToSkip = 0,
  }) {
    const params = new URLSearchParams({
      keywords: keywords || '',
      locationName: locationName || '',
      distanceFromLocation: String(distanceFromLocation),
      resultsToTake: String(resultsToTake),
      resultsToSkip: String(resultsToSkip),
    });

    const url = `${this.baseUrl}/search?${params.toString()}`;
    const response = await this.pacedFetch(url);

    if (!response.ok) {
      throw new Error(`Reed search failed with HTTP ${response.status}: ${response.statusText}`);
    }

    return response.json();
  }

  async getJobDetails(jobId) {
    const url = `${this.baseUrl}/jobs/${jobId}`;
    const response = await this.pacedFetch(url);

    if (!response.ok) {
      if (response.status === 404) return null;
      throw new Error(`Reed job details for ${jobId} failed with HTTP ${response.status}: ${response.statusText}`);
    }

    return response.json();
  }
}

/**
 * Career-Ops Provider definition for Reed UK
 */
export default {
  id: 'reed-uk',

  detect(entry) {
    if (entry.provider === 'reed-uk') return { url: entry.careers_url };
    if (entry.careers_url && /reed\.co\.uk/i.test(entry.careers_url)) {
      return { url: entry.careers_url };
    }
    return null;
  },

  async fetch(entry, ctx = {}) {
    const client = new ReedClient({
      apiKey: entry.apiKey || ctx.apiKey,
      minIntervalMs: entry.minIntervalMs ?? 1050,
    });

    const searchProfiles = entry.search_profiles || [
      {
        keywords: entry.keywords || 'Financial Analyst',
        locationName: entry.location || 'London',
        distanceFromLocation: entry.distanceFromLocation || 15,
      },
    ];

    const results = [];
    const maxDetailRequests = entry.maxDetailRequests ?? 5;
    let detailCount = 0;

    for (const profile of searchProfiles) {
      try {
        const searchData = await client.searchJobs({
          keywords: profile.keywords,
          locationName: profile.locationName || 'London',
          distanceFromLocation: profile.distanceFromLocation || 15,
          resultsToTake: profile.resultsToTake || 20,
        });

        const items = Array.isArray(searchData?.results) ? searchData.results : [];
        for (const item of items) {
          const jobId = String(item.jobId);
          let detail = null;

          if (detailCount < maxDetailRequests) {
            try {
              detail = await client.getJobDetails(jobId);
              detailCount++;
            } catch {
              // Non-fatal: fall back to search summary
            }
          }

          const active = detail || item;
          const minSal = typeof active.minimumSalary === 'number' ? active.minimumSalary : item.minimumSalary;
          const maxSal = typeof active.maximumSalary === 'number' ? active.maximumSalary : item.maximumSalary;
          const cur = active.currency || item.currency || 'GBP';

          results.push({
            title: active.jobTitle || item.jobTitle || '',
            url: active.jobUrl || item.jobUrl || `https://www.reed.co.uk/jobs/${jobId}`,
            company: active.employerName || item.employerName || 'Reed UK Employer',
            location: active.locationName || item.locationName || 'London, UK',
            description: active.jobDescription || item.jobDescription || '',
            salary: minSal != null ? { min: minSal, max: maxSal, currency: cur, period: 'ANNUAL' } : null,
            postedAt: active.date ? Date.parse(active.date) : Date.now(),
            externalId: jobId,
            source: 'reed-uk',
            rawPayload: active,
          });
        }
      } catch (err) {
        if (ctx.warn) {
          ctx.warn(`Reed search profile failed for ${profile.keywords}: ${err.message}`);
        }
      }
    }

    return results;
  },
};
