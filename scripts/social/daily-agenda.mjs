#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBroadcasterRules, loadDataset } from './lib/dataset.mjs';
import { buildCountryThread } from './lib/formatter.mjs';
import {
  publishBlueskyThread,
  resolveHandlesToDids,
  verifyBlueskyCreds,
} from './lib/publishers/bluesky.mjs';
import {
  publishThreadsThread,
  refreshThreadsTokenIfNeeded,
  verifyThreadsCreds,
} from './lib/publishers/threads.mjs';
import { markXFailed, markXPublished, queueXThread } from './lib/publishers/x-queue.mjs';
import {
  filterCountryMatches,
  getMatchWindow,
  isCountryPlatformDue,
  loadState,
  recordRunStatus,
  saveState,
  updateFollowChecklist,
} from './lib/schedule.mjs';
import {
  loadSecrets,
  resolvePlatformAccountAndSecret,
  resolveStateDir,
} from './lib/secrets.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const PLATFORMS = ['bluesky', 'threads', 'x'];

function readJsonFile(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8'));
}

export function loadSocialConfigs(rootDir = ROOT_DIR) {
  const accounts = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'social', 'accounts.json'), 'utf8')
  );
  const handles = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'social', 'handles.json'), 'utf8')
  );
  const i18n = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'data', 'social', 'i18n.json'), 'utf8')
  );
  return { accounts, handles, i18n };
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'dry-run',
    countries: null,
    platforms: null,
    date: '',
    now: '',
    sample: false,
    payload: '',
    stateDir: '',
    force: false,
    json: false,
    url: '',
    reason: '',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : '');
    if (arg === '--dry-run') opts.mode = 'dry-run';
    else if (arg === '--due') opts.mode = 'due';
    else if (arg === '--run') opts.mode = 'run';
    else if (arg === '--mark-x-published') opts.mode = 'mark-x-published';
    else if (arg === '--mark-x-failed') opts.mode = 'mark-x-failed';
    else if (arg === '--verify-creds') opts.mode = 'verify-creds';
    else if (arg === '--refresh-threads-tokens') opts.mode = 'refresh-threads-tokens';
    else if (arg === '--sample') opts.sample = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--country') opts.countries = next().toUpperCase().split(',').filter(Boolean);
    else if (arg.startsWith('--country='))
      opts.countries = arg.split('=')[1].toUpperCase().split(',').filter(Boolean);
    else if (arg === '--platform')
      opts.platforms = next().toLowerCase().split(',').filter(Boolean);
    else if (arg.startsWith('--platform='))
      opts.platforms = arg.split('=')[1].toLowerCase().split(',').filter(Boolean);
    else if (arg === '--date') opts.date = next();
    else if (arg.startsWith('--date=')) opts.date = arg.split('=')[1];
    else if (arg === '--now') opts.now = next();
    else if (arg.startsWith('--now=')) opts.now = arg.split('=')[1];
    else if (arg === '--payload') opts.payload = next();
    else if (arg.startsWith('--payload=')) opts.payload = arg.split('=')[1];
    else if (arg === '--state-dir') opts.stateDir = next();
    else if (arg.startsWith('--state-dir=')) opts.stateDir = arg.split('=')[1];
    else if (arg === '--url') opts.url = next();
    else if (arg.startsWith('--url=')) opts.url = arg.split('=')[1];
    else if (arg === '--reason') opts.reason = next();
    else if (arg.startsWith('--reason=')) opts.reason = arg.split('=')[1];
  }

  if (opts.platforms && opts.platforms.includes('all')) {
    opts.platforms = null;
  }

  return opts;
}

function selectCountries(accounts, filterList) {
  const allCodes = Object.keys(accounts.countries || {});
  if (!filterList || filterList.length === 0) {
    return allCodes;
  }
  return allCodes.filter((cc) => filterList.includes(cc));
}

function selectPlatforms(filterList) {
  if (!filterList || filterList.length === 0) {
    return [...PLATFORMS];
  }
  return PLATFORMS.filter((p) => filterList.includes(p));
}

/**
 * Strips unresolvable Bluesky handles from a copy of `handles` so dead @handles fall back to club names.
 */
function extractAllBlueskyHandles(rawVal) {
  if (!rawVal) return [];
  if (typeof rawVal === 'string') return [rawVal];
  if (typeof rawVal === 'object') return Object.values(rawVal).filter(Boolean);
  return [];
}

function buildVerifiedHandlesCopy(handles, handleDidMap, platform) {
  if (platform !== 'bluesky' || !handleDidMap) {
    return handles;
  }
  const clone = { leagues: {}, teams: {} };
  for (const kind of ['leagues', 'teams']) {
    for (const [slug, map] of Object.entries(handles[kind] || {})) {
      const bskyRaw = map.bluesky;
      let verifiedBsky = '';
      if (typeof bskyRaw === 'string') {
        const h = bskyRaw.replace(/^@/, '').trim().toLowerCase();
        verifiedBsky = h && handleDidMap.get(h) ? bskyRaw : '';
      } else if (bskyRaw && typeof bskyRaw === 'object') {
        const filteredObj = {};
        for (const [loc, val] of Object.entries(bskyRaw)) {
          const h = String(val || '').replace(/^@/, '').trim().toLowerCase();
          if (h && handleDidMap.get(h)) {
            filteredObj[loc] = val;
          }
        }
        verifiedBsky = filteredObj;
      }
      clone[kind][slug] = {
        ...map,
        bluesky: verifiedBsky,
      };
    }
  }
  return clone;
}

/**
 * Computes which (countryCode, platform) jobs are due at `now`.
 */
export function computeDueJobs({ accounts, state, now, countriesFilter, platformsFilter, force }) {
  const countries = selectCountries(accounts, countriesFilter);
  const platforms = selectPlatforms(platformsFilter);
  const due = [];

  for (const countryCode of countries) {
    const countryConfig = accounts.countries[countryCode];
    for (const platform of platforms) {
      if (force) {
        const window = getMatchWindow(now, countryConfig, accounts.defaults);
        due.push({
          countryCode,
          platform,
          localDate: window.localDate,
          currentHourLocal: window.currentHourLocal,
          forced: true,
        });
        continue;
      }
      const check = isCountryPlatformDue(
        now,
        countryCode,
        countryConfig,
        platform,
        state,
        accounts.defaults
      );
      if (check.due) {
        due.push({
          countryCode,
          platform,
          localDate: check.localDate,
          currentHourLocal: check.currentHourLocal,
        });
      }
    }
  }

  return due;
}

/**
 * Executes the `--run` publishing pipeline cleanly (injectable for automated tests).
 */
export async function executeRun({
  rootDir = ROOT_DIR,
  stateDir,
  now = new Date(),
  countriesFilter = null,
  platformsFilter = null,
  force = false,
  sample = false,
  payloadPath = '',
  fetchImpl = globalThis.fetch,
  waitMs,
}) {
  const { accounts, handles, i18n } = loadSocialConfigs(rootDir);
  const state = loadState(stateDir);
  const secretsLoaded = loadSecrets(stateDir);

  const due = computeDueJobs({
    accounts,
    state,
    now,
    countriesFilter,
    platformsFilter,
    force,
  });

  if (due.length === 0) {
    return { due: [], results: [], queuedX: [], checklistAdded: [] };
  }

  const broadcasterRules = loadBroadcasterRules(rootDir);
  const dataset = await loadDataset({ rootDir, sample, payloadPath, fetchImpl });

  const results = [];
  const queuedX = [];
  const checklistAdded = [];
  let bskyPubCount = 0;
  let threadsPubCount = 0;

  // Group due platforms by country so we filter matches once per country
  const byCountry = new Map();
  for (const item of due) {
    if (!byCountry.has(item.countryCode)) {
      byCountry.set(item.countryCode, []);
    }
    byCountry.get(item.countryCode).push(item.platform);
  }

  for (const [countryCode, platforms] of byCountry.entries()) {
    const countryConfig = accounts.countries[countryCode];
    const window = getMatchWindow(now, countryConfig, accounts.defaults);
    const matches = filterCountryMatches(
      dataset,
      countryCode,
      countryConfig,
      window,
      broadcasterRules
    );

    if (matches.length === 0) {
      for (const platform of platforms) {
        recordRunStatus(state, countryCode, window.localDate, platform, {
          status: 'skipped_no_matches',
          matchCount: 0,
        });
        results.push({
          countryCode,
          platform,
          localDate: window.localDate,
          status: 'skipped_no_matches',
        });
      }
      saveState(stateDir, state);
      continue;
    }

    for (const platform of platforms) {
      const { account, secret } = resolvePlatformAccountAndSecret({
        accounts,
        secrets: secretsLoaded.secrets,
        countryCode,
        platform,
      });

      try {
        let activeHandles = handles;
        let resolvedBskyDids = null;

        if (platform === 'bluesky') {
          const candidateHandles = [];
          for (const m of matches) {
            for (const [kind, slug] of [
              ['leagues', m.leagueSlug],
              ['teams', m.homeSlug],
              ['teams', m.awaySlug],
            ]) {
              candidateHandles.push(...extractAllBlueskyHandles(handles?.[kind]?.[slug]?.bluesky));
            }
          }
          resolvedBskyDids = await resolveHandlesToDids(
            candidateHandles,
            stateDir,
            fetchImpl,
            now.getTime()
          );
          activeHandles = buildVerifiedHandlesCopy(handles, resolvedBskyDids, 'bluesky');
        }

        const thread = buildCountryThread({
          countryCode,
          countryConfig,
          defaults: accounts.defaults,
          matches,
          leagues: dataset.leagues,
          teams: dataset.teams,
          handles: activeHandles,
          i18n,
          platform,
          baseUrl: accounts.baseUrl,
          appLinks: accounts.appLinks,
          localDate: window.localDate,
        });

        if (!thread) {
          recordRunStatus(state, countryCode, window.localDate, platform, {
            status: 'skipped_no_matches',
            matchCount: 0,
          });
          results.push({
            countryCode,
            platform,
            localDate: window.localDate,
            status: 'skipped_no_matches',
          });
          saveState(stateDir, state);
          continue;
        }

        if (platform === 'bluesky') {
          if (bskyPubCount > 0 && (waitMs ?? 1500) > 0) {
            await new Promise((r) => setTimeout(r, waitMs ?? 1500));
          }
          bskyPubCount++;
          const pub = await publishBlueskyThread({
            countryCode,
            countryConfig,
            account,
            secret,
            thread,
            stateDir,
            state,
            defaults: accounts.defaults,
            handleDidMap: resolvedBskyDids,
            fetchImpl,
            waitMs: waitMs ?? 400,
          });
          recordRunStatus(state, countryCode, window.localDate, 'bluesky', {
            status: 'published',
            rootUrl: pub.rootUrl,
            rootUri: pub.rootUri,
            postCount: pub.postUris.length,
            followedCount: pub.followed.length,
          });
          results.push({
            countryCode,
            platform: 'bluesky',
            localDate: window.localDate,
            status: 'published',
            ...pub,
          });
        } else if (platform === 'threads') {
          if (threadsPubCount > 0 && (waitMs ?? 1500) > 0) {
            await new Promise((r) => setTimeout(r, waitMs ?? 1500));
          }
          threadsPubCount++;
          const pub = await publishThreadsThread({
            countryCode,
            countryConfig,
            account,
            secret,
            secretsLoaded,
            thread,
            fetchImpl,
            waitMs: waitMs ?? 1500,
            now,
          });
          recordRunStatus(state, countryCode, window.localDate, 'threads', {
            status: 'published',
            rootUrl: pub.rootUrl,
            rootId: pub.rootId,
            postCount: pub.postIds.length,
            tokenRefreshed: pub.tokenRefreshed,
          });
          results.push({
            countryCode,
            platform: 'threads',
            localDate: window.localDate,
            status: 'published',
            ...pub,
          });
          const added = updateFollowChecklist(
            stateDir,
            countryCode,
            'threads',
            thread.taggedHandles,
            state
          );
          if (added.length > 0) {
            checklistAdded.push({ countryCode, platform: 'threads', added });
          }
        } else if (platform === 'x') {
          const queued = queueXThread({
            countryCode,
            localDate: window.localDate,
            account,
            thread,
            stateDir,
          });
          recordRunStatus(state, countryCode, window.localDate, 'x', {
            status: 'queued_for_browser',
            queueFile: queued.queueFile,
            postCount: queued.postCount,
          });
          queuedX.push(queued);
          results.push({
            countryCode,
            platform: 'x',
            localDate: window.localDate,
            status: 'queued_for_browser',
            ...queued,
          });
          const added = updateFollowChecklist(
            stateDir,
            countryCode,
            'x',
            thread.taggedHandles,
            state
          );
          if (added.length > 0) {
            checklistAdded.push({ countryCode, platform: 'x', added });
          }
        }
      } catch (err) {
        recordRunStatus(state, countryCode, window.localDate, platform, {
          status: 'failed',
          error: err.message,
        });
        results.push({
          countryCode,
          platform,
          localDate: window.localDate,
          status: 'failed',
          error: err.message,
        });
      }

      saveState(stateDir, state);
    }
  }

  return { due, results, queuedX, checklistAdded };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const stateDir = resolveStateDir(opts.stateDir);
  const now = opts.now ? new Date(opts.now) : new Date();

  if (opts.mode === 'mark-x-published') {
    if (!opts.countries?.[0] || !opts.date || !opts.url) {
      console.error('Usage: --mark-x-published --country CC --date YYYY-MM-DD --url https://x.com/...');
      process.exit(1);
    }
    const res = markXPublished({
      stateDir,
      countryCode: opts.countries[0],
      localDate: opts.date,
      url: opts.url,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (opts.mode === 'mark-x-failed') {
    if (!opts.countries?.[0] || !opts.date) {
      console.error('Usage: --mark-x-failed --country CC --date YYYY-MM-DD --reason "..."');
      process.exit(1);
    }
    const res = markXFailed({
      stateDir,
      countryCode: opts.countries[0],
      localDate: opts.date,
      reason: opts.reason,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const { accounts, handles, i18n } = loadSocialConfigs(ROOT_DIR);

  if (opts.mode === 'due') {
    const state = loadState(stateDir);
    const due = computeDueJobs({
      accounts,
      state,
      now,
      countriesFilter: opts.countries,
      platformsFilter: opts.platforms,
      force: opts.force,
    });
    console.log(JSON.stringify({ now: now.toISOString(), due }, null, opts.json ? 0 : 2));
    return;
  }

  if (opts.mode === 'verify-creds') {
    const secretsLoaded = loadSecrets(stateDir);
    const countries = selectCountries(accounts, opts.countries);
    const platforms = selectPlatforms(opts.platforms).filter((p) => p !== 'x');
    const report = [];
    const seenChecks = new Set();

    for (const cc of countries) {
      for (const platform of platforms) {
        const { account, secret } = resolvePlatformAccountAndSecret({
          accounts,
          secrets: secretsLoaded.secrets,
          countryCode: cc,
          platform,
        });
        const hasCred =
          platform === 'bluesky'
            ? Boolean(secret?.appPassword)
            : Boolean(secret?.accessToken && secret?.userId);
        if (!account.enabled && !opts.countries && !hasCred) {
          continue;
        }
        const dedupKey = `${platform}:${account.handle || cc}:${secret?.userId || ''}`;
        if (seenChecks.has(dedupKey)) {
          continue;
        }
        seenChecks.add(dedupKey);
        try {
          if (platform === 'bluesky') {
            const info = await verifyBlueskyCreds({ account, secret });
            report.push({ countryCode: cc, platform, ok: true, ...info });
          } else if (platform === 'threads') {
            const info = await verifyThreadsCreds({ secret });
            report.push({ countryCode: cc, platform, ok: true, ...info });
          }
        } catch (err) {
          report.push({ countryCode: cc, platform, ok: false, error: err.message });
        }
      }
    }
    console.log(JSON.stringify({ verified: report }, null, 2));
    return;
  }

  if (opts.mode === 'refresh-threads-tokens') {
    const secretsLoaded = loadSecrets(stateDir);
    const countries = selectCountries(accounts, opts.countries);
    const out = [];
    if (secretsLoaded.secrets.shared?.threads?.accessToken) {
      try {
        const res = await refreshThreadsTokenIfNeeded({
          countryCode: 'SHARED',
          secret: secretsLoaded.secrets.shared.threads,
          secretsLoaded,
          now,
          force: opts.force,
        });
        out.push({ scope: 'shared', ok: true, ...res });
      } catch (err) {
        out.push({ scope: 'shared', ok: false, error: err.message });
      }
    }
    for (const cc of countries) {
      const secret = secretsLoaded.secrets.countries?.[cc]?.threads;
      if (!secret?.accessToken) {
        continue;
      }
      try {
        const res = await refreshThreadsTokenIfNeeded({
          countryCode: cc,
          secret,
          secretsLoaded,
          now,
          force: opts.force,
        });
        out.push({ countryCode: cc, ok: true, ...res });
      } catch (err) {
        out.push({ countryCode: cc, ok: false, error: err.message });
      }
    }
    console.log(JSON.stringify({ refreshed: out }, null, 2));
    return;
  }

  if (opts.mode === 'run') {
    const summary = await executeRun({
      rootDir: ROOT_DIR,
      stateDir,
      now,
      countriesFilter: opts.countries,
      platformsFilter: opts.platforms,
      force: opts.force,
      sample: opts.sample,
      payloadPath: opts.payload,
    });
    console.log(JSON.stringify(summary, null, opts.json ? 0 : 2));
    return;
  }

  // Default: --dry-run
  const broadcasterRules = loadBroadcasterRules(ROOT_DIR);
  const dataset = await loadDataset({
    rootDir: ROOT_DIR,
    sample: opts.sample,
    payloadPath: opts.payload,
  });
  const countries = selectCountries(accounts, opts.countries);
  const platforms = selectPlatforms(opts.platforms);
  const previews = [];

  for (const cc of countries) {
    const countryConfig = accounts.countries[cc];
    const window = getMatchWindow(now, countryConfig, accounts.defaults, {
      dateOverride: opts.date || undefined,
      includePastToday: true,
    });
    const matches = filterCountryMatches(
      dataset,
      cc,
      countryConfig,
      window,
      broadcasterRules
    );

    for (const platform of platforms) {
      const thread = buildCountryThread({
        countryCode: cc,
        countryConfig,
        defaults: accounts.defaults,
        matches,
        leagues: dataset.leagues,
        teams: dataset.teams,
        handles,
        i18n,
        platform,
        baseUrl: accounts.baseUrl,
        appLinks: accounts.appLinks,
        localDate: window.localDate,
      });
      previews.push({ countryCode: cc, platform, localDate: window.localDate, matches, thread });
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(previews, null, 2));
    return;
  }

  for (const p of previews) {
    console.log('='.repeat(72));
    console.log(
      `[${p.countryCode}] ${p.platform.toUpperCase()} — ${p.localDate} (${p.matches.length} televised matches)`
    );
    if (!p.thread) {
      console.log('  (No scheduled televised matches in 24h window)');
      continue;
    }
    console.log(
      `  Posts: ${p.thread.posts.length} | Leagues shown: ${p.thread.shownLeagueCount}/${p.thread.leagueCount} | Tagged handles: ${p.thread.taggedHandles.map((t) => `@${t.handle}`).join(', ') || 'none'}`
    );
    for (let i = 0; i < p.thread.posts.length; i++) {
      const post = p.thread.posts[i];
      console.log(`\n--- Post ${i + 1}/${p.thread.posts.length} [${post.kind}] (${post.length}/${post.limit}) ---`);
      console.log(post.text);
    }
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
