#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSocialConfigs } from './daily-agenda.mjs';
import {
  loadSecrets,
  resolvePlatformAccountAndSecret,
  resolveStateDir,
} from './lib/secrets.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const BSKY_PDS = 'https://bsky.social';

/**
 * Builds AT Protocol app.bsky.feed.generator records for all configured countries.
 */
export function buildFeedRecords(accounts, feedHostOverride = '', countriesFilter = null) {
  const feedHost = String(
    feedHostOverride ||
      accounts?.sharedAccounts?.bluesky?.feedHostname ||
      'feeds.cardapiofc.com'
  )
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  const serviceDid = `did:web:${feedHost}`;

  const entries = [];
  for (const [countryCode, cfg] of Object.entries(accounts?.countries || {})) {
    if (countriesFilter && countriesFilter.length > 0 && !countriesFilter.includes(countryCode)) {
      continue;
    }
    const feedCfg = cfg.blueskyFeed;
    if (!feedCfg?.rkey || !feedCfg?.displayName) {
      continue;
    }
    entries.push({
      countryCode,
      rkey: feedCfg.rkey,
      record: {
        $type: 'app.bsky.feed.generator',
        did: serviceDid,
        displayName: feedCfg.displayName,
        description: feedCfg.description || '',
      },
    });
  }

  return { feedHost, serviceDid, entries };
}

/**
 * Publishes or updates app.bsky.feed.generator records on the shared Bluesky account.
 */
export async function publishFeeds({
  rootDir = ROOT_DIR,
  accounts,
  secrets,
  feedHostOverride = '',
  countriesFilter = null,
  includeAvatar = true,
  fetchImpl = globalThis.fetch,
}) {
  const sharedHandle = accounts?.sharedAccounts?.bluesky?.handle;
  const resolved = resolvePlatformAccountAndSecret({
    accounts,
    secrets,
    countryCode: Object.keys(accounts?.countries || {})[0] || 'GB',
    platform: 'bluesky',
  });
  const handle = sharedHandle || resolved.account?.handle;
  const appPassword = secrets?.shared?.bluesky?.appPassword || resolved.secret?.appPassword;

  if (!handle || !appPassword) {
    throw new Error(
      'Missing shared Bluesky handle or secrets.shared.bluesky.appPassword in secrets.json'
    );
  }

  const sessionResp = await fetchImpl(`${BSKY_PDS}/xrpc/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: handle, password: appPassword }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!sessionResp.ok) {
    const body = await sessionResp.text().catch(() => '');
    throw new Error(`Bluesky login failed (${sessionResp.status}): ${body}`);
  }
  const session = await sessionResp.json();

  let avatarBlob = null;
  if (includeAvatar) {
    const avatarPath = path.join(rootDir, 'assets', 'images', 'favicon.png');
    if (fs.existsSync(avatarPath)) {
      const buf = fs.readFileSync(avatarPath);
      const upResp = await fetchImpl(`${BSKY_PDS}/xrpc/com.atproto.repo.uploadBlob`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.accessJwt}`,
          'Content-Type': 'image/png',
        },
        body: buf,
        signal: AbortSignal.timeout(15_000),
      });
      if (upResp.ok) {
        const upData = await upResp.json();
        avatarBlob = upData?.blob || null;
      }
    }
  }

  const { feedHost, serviceDid, entries } = buildFeedRecords(
    accounts,
    feedHostOverride,
    countriesFilter
  );
  const published = [];

  for (const item of entries) {
    const record = {
      ...item.record,
      ...(avatarBlob ? { avatar: avatarBlob } : {}),
      createdAt: new Date().toISOString(),
    };
    const putResp = await fetchImpl(`${BSKY_PDS}/xrpc/com.atproto.repo.putRecord`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.accessJwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        repo: session.did,
        collection: 'app.bsky.feed.generator',
        rkey: item.rkey,
        record,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!putResp.ok) {
      const body = await putResp.text().catch(() => '');
      throw new Error(`putRecord(${item.rkey}) failed (${putResp.status}): ${body}`);
    }
    const putData = await putResp.json();
    published.push({
      countryCode: item.countryCode,
      rkey: item.rkey,
      uri: putData.uri,
      feedUrl: `https://bsky.app/profile/${session.handle || handle}/feed/${item.rkey}`,
    });
  }

  return {
    publisherDid: session.did,
    handle: session.handle || handle,
    feedHost,
    serviceDid,
    published,
  };
}

function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    host: '',
    countries: null,
    includeAvatar: true,
    stateDir: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-avatar') opts.includeAvatar = false;
    else if (arg === '--host') opts.host = next();
    else if (arg.startsWith('--host=')) opts.host = arg.split('=')[1];
    else if (arg === '--country') opts.countries = next().toUpperCase().split(',').filter(Boolean);
    else if (arg.startsWith('--country='))
      opts.countries = arg.split('=')[1].toUpperCase().split(',').filter(Boolean);
    else if (arg === '--state-dir') opts.stateDir = next();
    else if (arg.startsWith('--state-dir=')) opts.stateDir = arg.split('=')[1];
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { accounts } = loadSocialConfigs(ROOT_DIR);

  if (opts.dryRun) {
    const plan = buildFeedRecords(accounts, opts.host, opts.countries);
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const stateDir = resolveStateDir(opts.stateDir);
  const { secrets } = loadSecrets(stateDir);
  const res = await publishFeeds({
    rootDir: ROOT_DIR,
    accounts,
    secrets,
    feedHostOverride: opts.host,
    countriesFilter: opts.countries,
    includeAvatar: opts.includeAvatar,
  });
  console.log(JSON.stringify(res, null, 2));
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
