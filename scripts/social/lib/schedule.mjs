import fs from 'node:fs';
import path from 'node:path';
import { isChannelDenied, normalizeChannelName } from './dataset.mjs';
import { ensureDir, writeJsonAtomic } from './secrets.mjs';

const EXCLUDED_MATCH_STATUSES = new Set([
  'finished',
  'postponed',
  'cancelled',
  'suspended',
]);

const formatterCache = new Map();

function getDateTimeFormatter(timeZone) {
  if (!formatterCache.has(timeZone)) {
    formatterCache.set(
      timeZone,
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
    );
  }
  return formatterCache.get(timeZone);
}

/**
 * Extracts numeric wall-clock parts and YYYY-MM-DD / HH:MM strings in an IANA timezone.
 * @param {Date | number} dateInput
 * @param {string} timeZone
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number, second: number, dateStr: string, timeStr: string }}
 */
export function getLocalParts(dateInput, timeZone) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const fmt = getDateTimeFormatter(timeZone);
  const parts = fmt.formatToParts(d);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  const hourNum = Number(map.hour) % 24;
  const hourStr = String(hourNum).padStart(2, '0');
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: hourNum,
    minute: Number(map.minute),
    second: Number(map.second),
    dateStr: `${map.year}-${map.month}-${map.day}`,
    timeStr: `${hourStr}:${map.minute}`,
  };
}

/**
 * Converts a local wall-clock timestamp in `timeZone` to UTC epoch milliseconds (DST-safe).
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @param {number} hour
 * @param {number} minute
 * @param {number} second
 * @param {string} timeZone
 * @returns {number}
 */
export function zonedLocalToUtc(year, month, day, hour, minute, second, timeZone) {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let candidate = targetAsUtc;
  for (let i = 0; i < 3; i++) {
    const p = getLocalParts(candidate, timeZone);
    const shownAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = shownAsUtc - targetAsUtc;
    if (diff === 0) {
      break;
    }
    candidate -= diff;
  }
  return candidate;
}

/**
 * Computes the rolling 24-hour football matchday window for a country.
 * @param {Date} now
 * @param {object} countryConfig
 * @param {object} defaults
 * @param {{ dateOverride?: string, includePastToday?: boolean }} [options]
 * @returns {{ localDate: string, startMs: number, endMs: number, postHourLocal: number, catchUpEndHourLocal: number, currentHourLocal: number }}
 */
export function getMatchWindow(now, countryConfig, defaults = {}, options = {}) {
  const tz = countryConfig.timeZone;
  const postHourLocal = countryConfig.postHourLocal ?? defaults.postHourLocal ?? 8;
  const catchUpEndHourLocal =
    countryConfig.catchUpEndHourLocal ?? defaults.catchUpEndHourLocal ?? 16;

  const nowParts = getLocalParts(now, tz);
  const localDate = options.dateOverride || nowParts.dateStr;
  const [y, m, d] = localDate.split('-').map(Number);

  const dayPostStartMs = zonedLocalToUtc(y, m, d, postHourLocal, 0, 0, tz);
  const nextDayEndMs = zonedLocalToUtc(y, m, d + 1, postHourLocal, 0, 0, tz) - 1;

  const startMs =
    options.dateOverride || options.includePastToday
      ? dayPostStartMs
      : Math.max(now.getTime(), dayPostStartMs);

  return {
    localDate,
    startMs,
    endMs: nextDayEndMs,
    postHourLocal,
    catchUpEndHourLocal,
    currentHourLocal: nowParts.hour,
  };
}

/**
 * Determines whether a given country + platform pair is due right now.
 * @param {Date} now
 * @param {string} countryCode
 * @param {object} countryConfig
 * @param {string} platform
 * @param {object} state
 * @param {object} defaults
 * @returns {{ due: boolean, reason: string, localDate: string, currentHourLocal: number }}
 */
export function isCountryPlatformDue(
  now,
  countryCode,
  countryConfig,
  platform,
  state,
  defaults = {}
) {
  const platCfg = countryConfig?.platforms?.[platform];
  const window = getMatchWindow(now, countryConfig, defaults);

  if (!platCfg || platCfg.enabled !== true) {
    return {
      due: false,
      reason: 'disabled',
      localDate: window.localDate,
      currentHourLocal: window.currentHourLocal,
    };
  }

  if (
    window.currentHourLocal < window.postHourLocal ||
    window.currentHourLocal >= window.catchUpEndHourLocal
  ) {
    return {
      due: false,
      reason: 'outside_window',
      localDate: window.localDate,
      currentHourLocal: window.currentHourLocal,
    };
  }

  const prev = state?.runs?.[countryCode]?.[window.localDate]?.[platform];
  if (
    prev &&
    (prev.status === 'published' ||
      prev.status === 'skipped_no_matches' ||
      prev.status === 'queued_for_browser')
  ) {
    return {
      due: false,
      reason: `already_${prev.status}`,
      localDate: window.localDate,
      currentHourLocal: window.currentHourLocal,
    };
  }

  return {
    due: true,
    reason: 'due',
    localDate: window.localDate,
    currentHourLocal: window.currentHourLocal,
  };
}

/**
 * Filters dataset matches to the country's rolling 24h televised schedule.
 * @param {object} dataset
 * @param {string} countryCode
 * @param {object} countryConfig
 * @param {{ localDate: string, startMs: number, endMs: number }} window
 * @param {{ denySlugs: Set<string>, denyNamePatterns: RegExp[], stripSuffixes: RegExp[] }} broadcasterRules
 * @returns {Array<object>}
 */
export function filterCountryMatches(
  dataset,
  countryCode,
  countryConfig,
  window,
  broadcasterRules
) {
  const countryChannelsFile = dataset.channels?.[countryCode];
  if (!countryChannelsFile || !countryChannelsFile.matches) {
    return [];
  }

  const channelCatalog = countryChannelsFile.channels || {};
  const matchChannelsMap = countryChannelsFile.matches || {};
  const tz = countryConfig.timeZone;
  const results = [];

  for (const slug of dataset.order) {
    const match = dataset.matches[slug];
    if (!match) {
      continue;
    }
    if (EXCLUDED_MATCH_STATUSES.has(match.status)) {
      continue;
    }

    const kickoffMs = Date.parse(match.kickoff);
    if (!Number.isFinite(kickoffMs) || kickoffMs < window.startMs || kickoffMs > window.endMs) {
      continue;
    }

    const rawChannelIds = matchChannelsMap[slug];
    if (!Array.isArray(rawChannelIds) || rawChannelIds.length === 0) {
      continue;
    }

    const validChannels = [];
    const seenNames = new Set();
    for (const chId of rawChannelIds) {
      const chObj = channelCatalog[chId];
      const rawName = chObj?.name || chId;
      if (isChannelDenied(chId, rawName, broadcasterRules)) {
        continue;
      }
      const cleanName = normalizeChannelName(rawName, broadcasterRules);
      if (cleanName && !seenNames.has(cleanName.toLowerCase())) {
        seenNames.add(cleanName.toLowerCase());
        validChannels.push(cleanName);
      }
    }

    if (validChannels.length === 0) {
      continue;
    }

    const kickoffParts = getLocalParts(kickoffMs, tz);
    results.push({
      slug,
      kickoff: match.kickoff,
      kickoffMs,
      localDate: kickoffParts.dateStr,
      localTime: kickoffParts.timeStr,
      isNextDay: kickoffParts.dateStr !== window.localDate,
      leagueSlug: match.leagueSlug,
      homeSlug: match.homeSlug,
      awaySlug: match.awaySlug,
      status: match.status,
      channels: validChannels,
    });
  }

  results.sort((a, b) => a.kickoffMs - b.kickoffMs || a.slug.localeCompare(b.slug));
  return results;
}

/**
 * Formats a YYYY-MM-DD local date cleanly in the target country's locale.
 * @param {string} localDate
 * @param {string} locale
 * @param {string} timeZone
 * @returns {string}
 */
export function formatLocalDateHeading(localDate, locale, timeZone) {
  const [y, m, d] = localDate.split('-').map(Number);
  const utcNoon = zonedLocalToUtc(y, m, d, 12, 0, 0, timeZone);
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(new Date(utcNoon));
}

export function loadState(stateDir) {
  const filePath = path.join(stateDir, 'state.json');
  if (!fs.existsSync(filePath)) {
    return {
      schemaVersion: 1,
      runs: {},
      followedDids: { bluesky: {} },
      seenTaggedHandles: { x: {}, threads: {}, bluesky: {} },
    };
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    schemaVersion: parsed.schemaVersion || 1,
    runs: parsed.runs || {},
    followedDids: parsed.followedDids || { bluesky: {} },
    seenTaggedHandles: parsed.seenTaggedHandles || { x: {}, threads: {}, bluesky: {} },
  };
}

export function saveState(stateDir, state) {
  const filePath = path.join(stateDir, 'state.json');
  writeJsonAtomic(filePath, state);
}

export function recordRunStatus(state, countryCode, localDate, platform, entry) {
  if (!state.runs[countryCode]) {
    state.runs[countryCode] = {};
  }
  if (!state.runs[countryCode][localDate]) {
    state.runs[countryCode][localDate] = {};
  }
  state.runs[countryCode][localDate][platform] = {
    ...entry,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Tracks unseen tagged handles for X and Threads and appends clickable profile links to follow-checklist.md.
 * @param {string} stateDir
 * @param {string} countryCode
 * @param {'x' | 'threads'} platform
 * @param {Array<{ handle: string, entityType: string, slug: string }>} taggedHandles
 * @param {object} state
 * @returns {Array<{ handle: string, url: string }>}
 */
export function updateFollowChecklist(stateDir, countryCode, platform, taggedHandles, state) {
  if (platform !== 'x' && platform !== 'threads') {
    return [];
  }
  if (!state.seenTaggedHandles[platform]) {
    state.seenTaggedHandles[platform] = {};
  }
  if (!state.seenTaggedHandles[platform][countryCode]) {
    state.seenTaggedHandles[platform][countryCode] = [];
  }

  const seenSet = new Set(
    state.seenTaggedHandles[platform][countryCode].map((h) => h.toLowerCase())
  );
  const newlyAdded = [];

  for (const item of taggedHandles || []) {
    const cleanHandle = String(item.handle || '').replace(/^@/, '').trim();
    if (!cleanHandle || seenSet.has(cleanHandle.toLowerCase())) {
      continue;
    }
    seenSet.add(cleanHandle.toLowerCase());
    state.seenTaggedHandles[platform][countryCode].push(cleanHandle);

    const url =
      platform === 'x'
        ? `https://x.com/${cleanHandle}`
        : `https://www.threads.net/@${cleanHandle}`;
    newlyAdded.push({
      handle: cleanHandle,
      entityType: item.entityType,
      slug: item.slug,
      url,
    });
  }

  if (newlyAdded.length > 0) {
    ensureDir(stateDir);
    const checklistPath = path.join(stateDir, 'follow-checklist.md');
    const needsHeader = !fs.existsSync(checklistPath);
    const datePrefix = new Date().toISOString().slice(0, 10);
    const lines = [];
    if (needsHeader) {
      lines.push('# CardápioFC Social — Tagged Accounts Follow Checklist');
      lines.push('');
      lines.push(
        'Bluesky accounts are auto-followed via the AT Protocol API. Use these clickable links to follow newly tagged X and Threads accounts manually:'
      );
      lines.push('');
    }
    lines.push(`## ${datePrefix} — ${countryCode} (${platform})`);
    for (const item of newlyAdded) {
      lines.push(`- [ ] \`@${item.handle}\` (${item.entityType}: \`${item.slug}\`) — ${item.url}`);
    }
    lines.push('');
    fs.appendFileSync(checklistPath, `${lines.join('\n')}\n`, 'utf8');
  }

  return newlyAdded;
}
