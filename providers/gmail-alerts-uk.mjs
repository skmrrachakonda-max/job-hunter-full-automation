// @ts-check
import { runGmailAlertsScout, extractAndFilterAlertJobs, fetchRecentJobAlerts, getGmailAccessToken } from '../lib/uk/gmail-alerts.mjs';

export default {
  id: 'gmail-alerts-uk',
  name: 'gmail-alerts-uk',

  detect(entry) {
    if (entry.provider === 'gmail-alerts-uk' || entry.provider === 'gmail-alerts') {
      return { url: 'https://gmail.googleapis.com' };
    }
    return null;
  },

  async fetch(entry, ctx = {}) {
    const maxMessages = entry.maxMessages || ctx.maxMessages || 25;
    const fetchFn = ctx.fetchFn;

    let accessToken = ctx.accessToken;
    if (!accessToken) {
      accessToken = await getGmailAccessToken({ fetchFn });
    }

    if (!accessToken) {
      if (ctx.warn) ctx.warn('Gmail Alerts: GMAIL_AUTH_ABSENT (DPAPI credentials not configured)');
      return [];
    }

    const messages = await fetchRecentJobAlerts(accessToken, {
      fetchFn,
      maxMessages,
      query: entry.query,
    });

    const candidateProfile = ctx.profile || null;
    const { roles } = extractAndFilterAlertJobs(messages, candidateProfile);

    return roles.map((r, i) => ({
      title: r.title,
      company: r.company,
      location: r.location,
      url: r.url,
      description: r.description,
      source: 'gmail-alerts-uk',
      externalId: `gmail-alert-${Date.now()}-${i}`,
      gateStatus: r.gateStatus,
    }));
  },
};
