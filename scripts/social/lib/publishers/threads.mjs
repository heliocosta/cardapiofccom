import { saveSecrets } from '../secrets.mjs';

const THREADS_API = 'https://graph.threads.net';
const REFRESH_THRESHOLD_MS = 14 * 24 * 60 * 60 * 1000;

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * Sanitizes a Threads API topic_tag (1-50 chars, no periods or ampersands).
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeThreadsTopicTag(raw) {
  return String(raw || '')
    .replace(/[.&]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 50);
}

/**
 * Refreshes a 60-day long-lived Threads OAuth token when within 14 days of expiration.
 */
export async function refreshThreadsTokenIfNeeded({
  countryCode,
  secret,
  secretsLoaded,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  force = false,
}) {
  if (!secret?.accessToken) {
    throw new Error(`Missing Threads accessToken for ${countryCode}`);
  }

  const expiresMs = secret.expiresAt ? Date.parse(secret.expiresAt) : NaN;
  const needsRefresh =
    force || !Number.isFinite(expiresMs) || expiresMs - now.getTime() < REFRESH_THRESHOLD_MS;

  if (!needsRefresh) {
    return { refreshed: false, expiresAt: secret.expiresAt };
  }

  const url = `${THREADS_API}/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(secret.accessToken)}`;
  const resp = await fetchImpl(url, {
    method: 'GET',
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Threads token refresh failed (${resp.status}): ${body}`);
  }
  const data = await resp.json();
  if (!data?.access_token) {
    throw new Error('Threads token refresh returned empty access_token');
  }

  const expiresInSec = Number(data.expires_in) || 5_184_000; // 60 days default
  const newToken = data.access_token;
  const newExpiresAt = new Date(now.getTime() + expiresInSec * 1000).toISOString();
  secret.accessToken = newToken;
  secret.expiresAt = newExpiresAt;

  if (secretsLoaded?.secrets) {
    const countryTarget = secretsLoaded.secrets.countries?.[countryCode]?.threads;
    if (countryTarget && countryTarget.accessToken) {
      countryTarget.accessToken = newToken;
      countryTarget.expiresAt = newExpiresAt;
    } else if (secretsLoaded.secrets.shared?.threads) {
      secretsLoaded.secrets.shared.threads.accessToken = newToken;
      secretsLoaded.secrets.shared.threads.expiresAt = newExpiresAt;
    }
    saveSecrets(secretsLoaded);
  }

  return { refreshed: true, expiresAt: newExpiresAt };
}

/**
 * Verifies Threads user ID, token validity, and daily publishing quota without posting.
 */
export async function verifyThreadsCreds({ secret, fetchImpl = globalThis.fetch }) {
  if (!secret?.userId || !secret?.accessToken) {
    throw new Error('Missing Threads userId or accessToken');
  }

  const profileUrl = `${THREADS_API}/v1.0/${encodeURIComponent(secret.userId)}?fields=id,username&access_token=${encodeURIComponent(secret.accessToken)}`;
  const profileResp = await fetchImpl(profileUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(15_000),
  });
  if (!profileResp.ok) {
    const body = await profileResp.text().catch(() => '');
    throw new Error(`Threads profile check failed (${profileResp.status}): ${body}`);
  }
  const profile = await profileResp.json();

  const limitUrl = `${THREADS_API}/v1.0/${encodeURIComponent(secret.userId)}/threads_publishing_limit?fields=quota_usage,config&access_token=${encodeURIComponent(secret.accessToken)}`;
  const limitResp = await fetchImpl(limitUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(15_000),
  });
  const limitData = limitResp.ok ? await limitResp.json().catch(() => ({})) : {};

  return {
    id: profile.id,
    username: profile.username,
    quota: limitData?.data?.[0] || null,
  };
}

/**
 * Publishes a multi-post Threads thread via the official two-step container + publish API.
 */
export async function publishThreadsThread({
  countryCode,
  countryConfig = {},
  account,
  secret,
  secretsLoaded,
  thread,
  fetchImpl = globalThis.fetch,
  waitMs = 1500,
  now = new Date(),
}) {
  if (!secret?.userId || !secret?.accessToken) {
    throw new Error(`Missing Threads userId or accessToken for ${countryCode}`);
  }

  const refreshResult = await refreshThreadsTokenIfNeeded({
    countryCode,
    secret,
    secretsLoaded,
    fetchImpl,
    now,
  });

  const userId = encodeURIComponent(secret.userId);
  const topicTag = sanitizeThreadsTopicTag(countryConfig?.threadsTopicTag || '');
  let rootId = null;
  let parentId = null;
  const postIds = [];

  for (let i = 0; i < thread.posts.length; i++) {
    const post = thread.posts[i];

    const createParams = new URLSearchParams({
      media_type: 'TEXT',
      text: post.text,
      access_token: secret.accessToken,
    });
    if (i === 0 && topicTag) {
      createParams.set('topic_tag', topicTag);
    }
    if (parentId) {
      createParams.set('reply_to_id', parentId);
    }

    const createResp = await fetchImpl(`${THREADS_API}/v1.0/${userId}/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: createParams.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!createResp.ok) {
      const body = await createResp.text().catch(() => '');
      throw new Error(`Threads container creation failed (${createResp.status}): ${body}`);
    }
    const { id: creationId } = await createResp.json();

    await sleep(waitMs);

    const publishParams = new URLSearchParams({
      creation_id: creationId,
      access_token: secret.accessToken,
    });
    const publishResp = await fetchImpl(`${THREADS_API}/v1.0/${userId}/threads_publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: publishParams.toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!publishResp.ok) {
      const body = await publishResp.text().catch(() => '');
      throw new Error(`Threads publish failed (${publishResp.status}): ${body}`);
    }
    const { id: publishedId } = await publishResp.json();

    if (!rootId) {
      rootId = publishedId;
    }
    parentId = publishedId;
    postIds.push(publishedId);
  }

  let rootUrl = account?.handle
    ? `https://www.threads.net/@${account.handle.replace(/^@/, '')}`
    : `https://www.threads.net`;

  try {
    const linkResp = await fetchImpl(
      `${THREADS_API}/v1.0/${encodeURIComponent(rootId)}?fields=id,permalink&access_token=${encodeURIComponent(secret.accessToken)}`,
      { method: 'GET', signal: AbortSignal.timeout(10_000) }
    );
    if (linkResp.ok) {
      const linkData = await linkResp.json();
      if (linkData?.permalink) {
        rootUrl = linkData.permalink;
      }
    }
  } catch {
    // Fallback URL already set cleanly
  }

  return {
    rootId,
    rootUrl,
    postIds,
    topicTag: topicTag || null,
    tokenRefreshed: refreshResult.refreshed,
    tokenExpiresAt: refreshResult.expiresAt,
  };
}
