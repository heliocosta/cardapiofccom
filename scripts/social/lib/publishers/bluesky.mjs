import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../secrets.mjs';

const BSKY_PDS = 'https://bsky.social';
const DID_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const URL_REGEX = /https?:\/\/[^\s)]+/g;
const MENTION_REGEX = /(^|[^a-zA-Z0-9._-])@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)/g;

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function loadDidCache(stateDir) {
  if (!stateDir) {
    return {};
  }
  const cachePath = path.join(stateDir, 'did-cache.json');
  if (!fs.existsSync(cachePath)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8')) || {};
  } catch {
    return {};
  }
}

function saveDidCache(stateDir, cache) {
  if (!stateDir) {
    return;
  }
  writeJsonAtomic(path.join(stateDir, 'did-cache.json'), cache);
}

/**
 * Resolves Bluesky handles to DIDs with a 7-day local cache. Returns a lowercase handle -> DID|null map.
 * @param {string[]} handles
 * @param {string} stateDir
 * @param {typeof fetch} [fetchImpl]
 * @param {number} [nowMs]
 * @returns {Promise<Map<string, string | null>>}
 */
export async function resolveHandlesToDids(
  handles,
  stateDir,
  fetchImpl = globalThis.fetch,
  nowMs = Date.now()
) {
  const unique = [
    ...new Set(
      (handles || [])
        .map((h) => String(h || '').replace(/^@/, '').trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  const result = new Map();
  if (unique.length === 0) {
    return result;
  }

  const cache = loadDidCache(stateDir);
  let dirty = false;

  for (const handle of unique) {
    const cached = cache[handle];
    if (
      cached &&
      cached.did &&
      typeof cached.resolvedAt === 'number' &&
      nowMs - cached.resolvedAt < DID_CACHE_TTL_MS
    ) {
      result.set(handle, cached.did);
      continue;
    }

    try {
      const url = `${BSKY_PDS}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`;
      const resp = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(8_000),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data?.did) {
          cache[handle] = { did: data.did, resolvedAt: nowMs };
          dirty = true;
          result.set(handle, data.did);
          continue;
        }
      }
      result.set(handle, null);
    } catch {
      result.set(handle, null);
    }
  }

  if (dirty) {
    saveDidCache(stateDir, cache);
  }

  return result;
}

/**
 * Computes AT Protocol UTF-8 byte-offset facets for links and resolved @mentions.
 * @param {string} text
 * @param {Map<string, string | null>} handleDidMap
 * @returns {Array<object>}
 */
export function buildBlueskyFacets(text, handleDidMap = new Map(), explicitLinks = []) {
  const facets = [];
  const source = String(text || '');
  const claimedRanges = [];

  for (const link of explicitLinks || []) {
    if (!link?.text || !link?.uri) continue;
    let searchFrom = 0;
    while (searchFrom < source.length) {
      const idx = source.indexOf(link.text, searchFrom);
      if (idx === -1) break;
      const end = idx + link.text.length;
      const overlaps = claimedRanges.some(([s, e]) => idx < e && end > s);
      if (!overlaps) {
        claimedRanges.push([idx, end]);
        facets.push({
          index: {
            byteStart: Buffer.byteLength(source.slice(0, idx), 'utf8'),
            byteEnd: Buffer.byteLength(source.slice(0, end), 'utf8'),
          },
          features: [{ $type: 'app.bsky.richtext.facet#link', uri: link.uri }],
        });
        break;
      }
      searchFrom = end;
    }
  }

  for (const match of source.matchAll(URL_REGEX)) {
    const uri = match[0];
    const startChar = match.index;
    const endChar = startChar + uri.length;
    if (claimedRanges.some(([s, e]) => startChar < e && endChar > s)) {
      continue;
    }
    claimedRanges.push([startChar, endChar]);
    facets.push({
      index: {
        byteStart: Buffer.byteLength(source.slice(0, startChar), 'utf8'),
        byteEnd: Buffer.byteLength(source.slice(0, endChar), 'utf8'),
      },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
    });
  }

  for (const match of source.matchAll(MENTION_REGEX)) {
    const prefix = match[1];
    const handle = match[2];
    const did = handleDidMap.get(handle.toLowerCase());
    if (!did) {
      continue;
    }
    const startChar = match.index + prefix.length;
    const endChar = startChar + 1 + handle.length;
    facets.push({
      index: {
        byteStart: Buffer.byteLength(source.slice(0, startChar), 'utf8'),
        byteEnd: Buffer.byteLength(source.slice(0, endChar), 'utf8'),
      },
      features: [{ $type: 'app.bsky.richtext.facet#mention', did }],
    });
  }

  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  return facets;
}

async function createSession(handle, appPassword, fetchImpl) {
  const resp = await fetchImpl(`${BSKY_PDS}/xrpc/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: handle, password: appPassword }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Bluesky login failed (${resp.status}): ${body}`);
  }
  return resp.json();
}

async function tryUploadEmbedImage(ogImageUrl, accessJwt, fetchImpl) {
  if (!ogImageUrl) {
    return null;
  }
  try {
    const imgResp = await fetchImpl(ogImageUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(6_000),
    });
    if (!imgResp.ok) {
      return null;
    }
    const contentType = imgResp.headers.get('content-type') || 'image/png';
    if (!contentType.startsWith('image/')) {
      return null;
    }
    const buffer = Buffer.from(await imgResp.arrayBuffer());
    if (buffer.byteLength === 0 || buffer.byteLength > 950_000) {
      return null;
    }
    const uploadResp = await fetchImpl(`${BSKY_PDS}/xrpc/com.atproto.repo.uploadBlob`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessJwt}`,
        'Content-Type': contentType,
      },
      body: buffer,
      signal: AbortSignal.timeout(10_000),
    });
    if (!uploadResp.ok) {
      return null;
    }
    const data = await uploadResp.json();
    return data?.blob || null;
  } catch {
    return null;
  }
}

async function createRecord(repo, collection, record, accessJwt, fetchImpl) {
  const resp = await fetchImpl(`${BSKY_PDS}/xrpc/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessJwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ repo, collection, record }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Bluesky createRecord(${collection}) failed (${resp.status}): ${body}`);
  }
  return resp.json();
}

/**
 * Verifies Bluesky credentials via createSession without publishing.
 */
export async function verifyBlueskyCreds({ account, secret, fetchImpl = globalThis.fetch }) {
  if (!account?.handle || !secret?.appPassword) {
    throw new Error('Missing Bluesky handle or appPassword');
  }
  const session = await createSession(account.handle, secret.appPassword, fetchImpl);
  return { handle: session.handle, did: session.did };
}

export function buildBlueskyPostLangs(locale) {
  const clean = String(locale || 'en').trim();
  const base = clean.split('-')[0];
  const langs = [];
  if (clean) langs.push(clean);
  if (base && !langs.includes(base)) langs.push(base);
  return langs.slice(0, 3);
}

export function buildBlueskyPostTags(countryCode, countryConfig, post) {
  const tags = [
    'cardapiofc',
    'daily-agenda',
    `country:${countryCode}`,
    `edition:${countryConfig.edition}`,
  ];
  if (post?.leagueSlug) {
    tags.push(`league:${post.leagueSlug}`);
  }
  return [...new Set(tags.map((t) => String(t).slice(0, 64)))].slice(0, 8);
}

/**
 * Publishes a complete Bluesky thread and auto-follows newly tagged Bluesky accounts.
 */
export async function publishBlueskyThread({
  countryCode,
  countryConfig,
  account,
  secret,
  thread,
  stateDir,
  state,
  defaults = {},
  handleDidMap: preResolvedDids,
  fetchImpl = globalThis.fetch,
  waitMs = 400,
}) {
  if (!account?.handle || !secret?.appPassword) {
    throw new Error(`Missing Bluesky handle or appPassword for ${countryCode}`);
  }

  const session = await createSession(account.handle, secret.appPassword, fetchImpl);
  const handleDidMap =
    preResolvedDids ||
    (await resolveHandlesToDids(
      (thread.taggedHandles || []).map((t) => t.handle),
      stateDir,
      fetchImpl
    ));

  const langs = buildBlueskyPostLangs(countryConfig.locale);
  let rootRef = null;
  let parentRef = null;
  const postUris = [];

  for (let i = 0; i < thread.posts.length; i++) {
    const post = thread.posts[i];
    const facets = buildBlueskyFacets(post.text, handleDidMap, post.explicitLinks);
    const tags = buildBlueskyPostTags(countryCode, countryConfig, post);

    let embed;
    if (post.embed?.uri) {
      const thumbBlob = await tryUploadEmbedImage(
        post.embed.ogImageUrl,
        session.accessJwt,
        fetchImpl
      );
      embed = {
        $type: 'app.bsky.embed.external',
        external: {
          uri: post.embed.uri,
          title: post.embed.title || 'CardápioFC',
          description: post.embed.description || '',
          ...(thumbBlob ? { thumb: thumbBlob } : {}),
        },
      };
    }

    const record = {
      $type: 'app.bsky.feed.post',
      text: post.text,
      createdAt: new Date().toISOString(),
      langs,
      tags,
      ...(facets.length > 0 ? { facets } : {}),
      ...(embed ? { embed } : {}),
      ...(rootRef && parentRef ? { reply: { root: rootRef, parent: parentRef } } : {}),
    };

    const created = await createRecord(
      session.did,
      'app.bsky.feed.post',
      record,
      session.accessJwt,
      fetchImpl
    );
    const ref = { uri: created.uri, cid: created.cid };
    if (!rootRef) {
      rootRef = ref;
    }
    parentRef = ref;
    postUris.push(created.uri);

    if (i < thread.posts.length - 1) {
      await sleep(waitMs);
    }
  }

  const autoFollowEnabled =
    account.autoFollowTagged ?? defaults.autoFollowTagged?.bluesky ?? true;
  const maxFollowsPerRun = defaults.autoFollowTagged?.maxPerRun ?? 10;
  const followedNow = [];

  if (autoFollowEnabled) {
    if (!state.followedDids) {
      state.followedDids = { bluesky: {} };
    }
    if (!state.followedDids.bluesky) {
      state.followedDids.bluesky = {};
    }
    const followBucketKey = session.did || account.handle || countryCode;
    if (!Array.isArray(state.followedDids.bluesky[followBucketKey])) {
      state.followedDids.bluesky[followBucketKey] = [];
    }

    const legacyCountryFollowed = Array.isArray(state.followedDids.bluesky[countryCode])
      ? state.followedDids.bluesky[countryCode]
      : [];
    const alreadyFollowed = new Set([
      ...state.followedDids.bluesky[followBucketKey],
      ...legacyCountryFollowed,
    ]);
    for (const item of thread.taggedHandles || []) {
      if (followedNow.length >= maxFollowsPerRun) {
        break;
      }
      const did = handleDidMap.get(String(item.handle || '').toLowerCase());
      if (!did || did === session.did || alreadyFollowed.has(did)) {
        continue;
      }
      await createRecord(
        session.did,
        'app.bsky.graph.follow',
        {
          $type: 'app.bsky.graph.follow',
          subject: did,
          createdAt: new Date().toISOString(),
        },
        session.accessJwt,
        fetchImpl
      );
      alreadyFollowed.add(did);
      state.followedDids.bluesky[followBucketKey].push(did);
      followedNow.push({ handle: item.handle, did });
      await sleep(Math.min(waitMs, 250));
    }
  }

  const rkey = rootRef.uri.split('/').pop();
  const profileHandle = session.handle || account.handle;
  return {
    rootUri: rootRef.uri,
    rootUrl: `https://bsky.app/profile/${profileHandle}/post/${rkey}`,
    postUris,
    followed: followedNow,
  };
}
