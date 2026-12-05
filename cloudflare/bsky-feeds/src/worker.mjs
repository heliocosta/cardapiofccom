export const FEEDS = {
  'cardapiofc-gb': { countryCode: 'GB', edition: 'en-gb', locale: 'en-GB' },
  'cardapiofc-ie': { countryCode: 'IE', edition: 'en-ie', locale: 'en-IE' },
  'cardapiofc-br': { countryCode: 'BR', edition: 'pt-br', locale: 'pt-BR' },
  'cardapiofc-pt': { countryCode: 'PT', edition: 'pt-pt', locale: 'pt-PT' },
  'cardapiofc-ar': { countryCode: 'AR', edition: 'es-ar', locale: 'es-AR' },
  'cardapiofc-us': { countryCode: 'US', edition: 'en-us', locale: 'en-US' },
  'cardapiofc-jp': { countryCode: 'JP', edition: 'ja', locale: 'ja' },
};

const BSKY_PUBLIC_API = 'https://public.api.bsky.app';

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function extractFeedRkey(feedUri) {
  const match = String(feedUri || '').match(
    /^at:\/\/([^/]+)\/app\.bsky\.feed\.generator\/([a-zA-Z0-9._-]+)$/
  );
  if (!match) {
    return null;
  }
  return { did: match[1], rkey: match[2] };
}

/**
 * Checks whether an AT Protocol feed item belongs to the requested country custom feed.
 */
export function matchesFeedFilter(item, cfg, publisherDid) {
  if (!item || item.reason || item.reply) {
    return false;
  }
  const post = item.post;
  if (!post || post.author?.did !== publisherDid) {
    return false;
  }
  const record = post.record || {};
  // Only show root posts of each daily thread in the feed (users click to read league replies)
  if (record.reply) {
    return false;
  }

  const tags = Array.isArray(record.tags)
    ? record.tags.map((t) => String(t).toLowerCase())
    : [];
  const hasCountryTag = tags.some((t) => t.startsWith('country:'));

  const targetCountryTag = `country:${cfg.countryCode.toLowerCase()}`;
  const targetEditionTag = `edition:${cfg.edition.toLowerCase()}`;
  if (tags.includes(targetCountryTag) || tags.includes(targetEditionTag)) {
    return true;
  }
  if (hasCountryTag) {
    return false;
  }

  const langs = Array.isArray(record.langs)
    ? record.langs.map((l) => String(l).toLowerCase())
    : [];
  return langs.includes(cfg.locale.toLowerCase());
}

async function fetchAuthorFeedCached({ publisherDid, ttlSeconds, fetchImpl, ctx }) {
  const upstreamUrl = `${BSKY_PUBLIC_API}/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(publisherDid)}&filter=posts_no_replies&limit=100`;
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = cache ? new Request(upstreamUrl, { method: 'GET' }) : null;

  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      return hit.json();
    }
  }

  const resp = await fetchImpl(upstreamUrl, {
    method: 'GET',
    headers: { accept: 'application/json' },
  });
  if (!resp.ok) {
    throw new Error(`Bluesky getAuthorFeed failed (${resp.status})`);
  }
  const data = await resp.json();

  if (cache && cacheKey && ttlSeconds > 0) {
    const cachedResp = new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': `public, max-age=${ttlSeconds}`,
      },
    });
    const putPromise = cache.put(cacheKey, cachedResp);
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  }

  return data;
}

/**
 * Builds the Worker fetch handler (injectable fetchImpl for unit testing).
 */
export function createWorkerHandler(fetchImpl = globalThis.fetch) {
  return async function handleRequest(request, env = {}, ctx) {
    const startedAt = Date.now();
    const url = new URL(request.url);
    const feedHost = (env.FEED_HOSTNAME || url.hostname).trim();
    const serviceDid = `did:web:${feedHost}`;
    const publisherDid = String(env.PUBLISHER_DID || '').trim();
    const ttlSeconds = Math.max(0, Number(env.CACHE_TTL_SECONDS ?? 300) || 300);

    if (url.pathname === '/health') {
      return jsonResponse({ ok: true, serviceDid, feeds: Object.keys(FEEDS) });
    }

    if (url.pathname === '/.well-known/did.json') {
      return jsonResponse(
        {
          '@context': ['https://www.w3.org/ns/did/v1'],
          id: serviceDid,
          service: [
            {
              id: '#bsky_fg',
              type: 'BskyFeedGenerator',
              serviceEndpoint: `https://${feedHost}`,
            },
          ],
        },
        200,
        { 'cache-control': 'public, max-age=3600' }
      );
    }

    if (url.pathname === '/xrpc/app.bsky.feed.describeFeedGenerator') {
      if (!publisherDid) {
        return jsonResponse(
          { error: 'MisconfiguredWorker', message: 'PUBLISHER_DID is not configured' },
          500
        );
      }
      return jsonResponse({
        did: serviceDid,
        feeds: Object.keys(FEEDS).map((rkey) => ({
          uri: `at://${publisherDid}/app.bsky.feed.generator/${rkey}`,
        })),
      });
    }

    if (url.pathname === '/xrpc/app.bsky.feed.getFeedSkeleton') {
      if (!publisherDid) {
        return jsonResponse(
          { error: 'MisconfiguredWorker', message: 'PUBLISHER_DID is not configured' },
          500
        );
      }

      const feedParam = url.searchParams.get('feed');
      const parsedFeed = extractFeedRkey(feedParam);
      if (!parsedFeed || !FEEDS[parsedFeed.rkey]) {
        return jsonResponse(
          { error: 'UnknownFeed', message: 'Unsupported or missing feed parameter' },
          400
        );
      }

      const rawLimit = Number(url.searchParams.get('limit') || '30');
      const limit = Math.min(100, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 30));
      const cursor = url.searchParams.get('cursor') || '';
      const cfg = FEEDS[parsedFeed.rkey];

      try {
        const authorData = await fetchAuthorFeedCached({
          publisherDid,
          ttlSeconds,
          fetchImpl,
          ctx,
        });
        const allMatched = (authorData?.feed || []).filter((item) =>
          matchesFeedFilter(item, cfg, publisherDid)
        );

        let startIndex = 0;
        if (cursor) {
          if (/^\d+$/.test(cursor)) {
            startIndex = Number(cursor);
          } else {
            const idx = allMatched.findIndex((item) => item.post?.uri === cursor);
            if (idx >= 0) {
              startIndex = idx + 1;
            }
          }
        }

        const pageItems = allMatched.slice(startIndex, startIndex + limit);
        const hasMore = startIndex + pageItems.length < allMatched.length;
        const nextCursor = hasMore ? pageItems[pageItems.length - 1]?.post?.uri : undefined;

        console.log(
          JSON.stringify({
            event: 'getFeedSkeleton',
            rkey: parsedFeed.rkey,
            matched: allMatched.length,
            returned: pageItems.length,
            ms: Date.now() - startedAt,
          })
        );

        return jsonResponse(
          {
            ...(nextCursor ? { cursor: nextCursor } : {}),
            feed: pageItems.map((item) => ({ post: item.post.uri })),
          },
          200,
          { 'cache-control': 'public, max-age=60' }
        );
      } catch (err) {
        console.error(
          JSON.stringify({
            event: 'getFeedSkeletonError',
            rkey: parsedFeed.rkey,
            error: err.message,
          })
        );
        return jsonResponse({ error: 'UpstreamError', message: err.message }, 502);
      }
    }

    return jsonResponse({ error: 'NotFound', message: 'Unknown route' }, 404);
  };
}

export default {
  fetch: createWorkerHandler(globalThis.fetch),
};
