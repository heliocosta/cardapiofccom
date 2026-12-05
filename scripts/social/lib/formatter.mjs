import { formatLocalDateHeading } from './schedule.mjs';

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const URL_REGEX = /https?:\/\/[^\s)]+/g;

/**
 * Computes weighted character length according to X's t.co (23-char URL) & CJK/emoji weighting.
 * @param {string} text
 * @returns {number}
 */
export function countXLength(text) {
  const placeholder = 'x'.repeat(23);
  const normalized = String(text || '').replace(URL_REGEX, placeholder);
  let total = 0;
  for (const ch of normalized) {
    const cp = ch.codePointAt(0);
    if (
      cp > 0xffff ||
      (cp >= 0x1100 && cp <= 0x11ff) ||
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      total += 2;
    } else {
      total += 1;
    }
  }
  return total;
}

/**
 * Counts Unicode grapheme clusters (used by Bluesky's 300-grapheme post cap).
 * @param {string} text
 * @returns {number}
 */
export function countGraphemes(text) {
  let count = 0;
  for (const _ of graphemeSegmenter.segment(String(text || ''))) {
    count++;
  }
  return count;
}

/**
 * Returns the platform-specific length and maximum allowed limit.
 * @param {string} text
 * @param {'x' | 'threads' | 'bluesky'} platform
 * @returns {{ length: number, limit: number }}
 */
export function measureForPlatform(text, platform) {
  if (platform === 'x') {
    return { length: countXLength(text), limit: 280 };
  }
  if (platform === 'bluesky') {
    return { length: countGraphemes(text), limit: 300 };
  }
  return { length: String(text || '').length, limit: 500 };
}

function interpolate(template, vars) {
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) =>
    vars[key] !== undefined ? String(vars[key]) : `{${key}}`
  );
}

/**
 * Picks the best localized name from a Contract v1 LocalisedText map.
 * @param {Record<string, string> | undefined} map
 * @param {string} edition
 * @param {string} fallback
 * @returns {string}
 */
export function pickLocalizedText(map, edition, fallback = '') {
  if (!map || typeof map !== 'object') {
    return fallback;
  }
  const baseLang = edition.split('-')[0];
  return map[edition] || map[baseLang] || map.en || Object.values(map)[0] || fallback;
}

/**
 * Converts a 2-letter ISO country code into its Unicode flag emoji, or 🏆 when null/international.
 * @param {string | null | undefined} countryCode
 * @returns {string}
 */
export function countryCodeToFlag(countryCode) {
  const cc = String(countryCode || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc) || cc === 'XX' || cc === 'ZZ') {
    return '🏆';
  }
  const A = 0x1f1e6;
  return (
    String.fromCodePoint(A + cc.charCodeAt(0) - 65) +
    String.fromCodePoint(A + cc.charCodeAt(1) - 65)
  );
}

function getHandleForEntity(handles, kind, slug, platform, edition = '') {
  const raw = handles?.[kind]?.[slug]?.[platform];
  if (!raw) {
    return '';
  }
  let chosen = '';
  if (typeof raw === 'string') {
    chosen = raw;
  } else if (typeof raw === 'object') {
    const baseLang = String(edition || '').split('-')[0];
    chosen = raw[edition] || raw[baseLang] || raw.default || '';
  }
  return String(chosen).replace(/^@/, '').trim();
}

function formatTimeToken(match, localeStrings) {
  if (!match.isNextDay) {
    return match.localTime;
  }
  if (localeStrings.overnightMode === 'prefix') {
    return `${localeStrings.overnightToken}${match.localTime}`;
  }
  return `${match.localTime}${localeStrings.overnightToken}`;
}

function rankLeagues(groupedEntries, leaguesMap, countryConfig) {
  const priorityList = countryConfig.priorityLeagueSlugs || [];
  const domesticSet = new Set(
    (countryConfig.domesticCountryCodes || []).map((c) => c.toUpperCase())
  );

  return [...groupedEntries].sort((a, b) => {
    const pA = priorityList.indexOf(a.leagueSlug);
    const pB = priorityList.indexOf(b.leagueSlug);
    const rankA = pA === -1 ? Number.MAX_SAFE_INTEGER : pA;
    const rankB = pB === -1 ? Number.MAX_SAFE_INTEGER : pB;
    if (rankA !== rankB) {
      return rankA - rankB;
    }

    const leagueA = leaguesMap[a.leagueSlug];
    const leagueB = leaguesMap[b.leagueSlug];
    const domA = domesticSet.has(leagueA?.country?.code?.toUpperCase()) ? 0 : 1;
    const domB = domesticSet.has(leagueB?.country?.code?.toUpperCase()) ? 0 : 1;
    if (domA !== domB) {
      return domA - domB;
    }

    const popA = leagueA?.popular ? 0 : 1;
    const popB = leagueB?.popular ? 0 : 1;
    if (popA !== popB) {
      return popA - popB;
    }

    if (b.matches.length !== a.matches.length) {
      return b.matches.length - a.matches.length;
    }

    return a.matches[0].kickoffMs - b.matches[0].kickoffMs;
  });
}

export function appendUtmParams(url, includeUtm, platform, countryCode) {
  const raw = String(url || '');
  if (!includeUtm || !raw) {
    return raw;
  }
  const sep = raw.includes('?') ? '&' : '?';
  return `${raw}${sep}utm_source=${encodeURIComponent(platform)}&utm_medium=social&utm_campaign=daily_${countryCode.toLowerCase()}`;
}

function buildEditionUrl(baseUrl, edition, relativePath, includeUtm, platform, countryCode) {
  const cleanBase = String(baseUrl || 'https://cardapiofc.com').replace(/\/+$/, '');
  const prefix = edition && edition !== 'en' ? `/${edition}` : '';
  const cleanPath = relativePath.startsWith('/') ? relativePath : `/${relativePath}`;
  return appendUtmParams(`${cleanBase}${prefix}${cleanPath}`, includeUtm, platform, countryCode);
}

/**
 * Formats one match line while respecting mention budget and platform length limits.
 */
function buildMatchLine({
  match,
  teamsMap,
  edition,
  handles,
  platform,
  localeStrings,
  remainingMentions,
  maxChannels,
  useShortNames = false,
  compact = false,
}) {
  const homeTeam = teamsMap[match.homeSlug];
  const awayTeam = teamsMap[match.awaySlug];
  const homeFallback = useShortNames
    ? pickLocalizedText(homeTeam?.shortNames, edition, '') ||
      pickLocalizedText(homeTeam?.names, edition, match.homeSlug)
    : pickLocalizedText(homeTeam?.names, edition, match.homeSlug);
  const awayFallback = useShortNames
    ? pickLocalizedText(awayTeam?.shortNames, edition, '') ||
      pickLocalizedText(awayTeam?.names, edition, match.awaySlug)
    : pickLocalizedText(awayTeam?.names, edition, match.awaySlug);

  let usedMentions = 0;
  const lineTagged = [];

  const resolveTeamLabel = (slug, fallback) => {
    const h =
      remainingMentions - usedMentions > 0
        ? getHandleForEntity(handles, 'teams', slug, platform, edition)
        : '';
    if (h) {
      usedMentions++;
      lineTagged.push({ handle: h, entityType: 'team', slug, platform });
      return `@${h}`;
    }
    return fallback;
  };

  const homeLabel = resolveTeamLabel(match.homeSlug, homeFallback);
  const awayLabel = resolveTeamLabel(match.awaySlug, awayFallback);
  const timeStr = formatTimeToken(match, localeStrings);
  const channelsStr = match.channels.slice(0, maxChannels).join(', ');

  const line = compact
    ? `⏰ ${timeStr} ${homeLabel} ${localeStrings.vsSeparator} ${awayLabel} — ${channelsStr}`
    : `⏰ ${timeStr} ${homeLabel} ${localeStrings.vsSeparator} ${awayLabel}\n📺 ${channelsStr}`;

  return {
    line,
    usedMentions,
    tagged: lineTagged,
  };
}

/**
 * Packs a league's matches into 1..maxPostsPerLeague posts guaranteed within platform character limits.
 */
function packLeaguePosts({
  leagueSlug,
  leagueObj,
  matches,
  teamsMap,
  countryCode,
  countryConfig,
  defaults,
  handles,
  platform,
  localeStrings,
  baseUrl,
}) {
  const edition = countryConfig.edition;
  const maxPostsPerLeague = countryConfig.maxPostsPerLeague ?? defaults.maxPostsPerLeague ?? 2;
  const maxChannels = countryConfig.maxChannelsPerMatch ?? defaults.maxChannelsPerMatch ?? 3;
  const enableMentions = countryConfig.enableMentions ?? defaults.enableMentions ?? true;
  const maxMentionsPerPost = enableMentions
    ? (countryConfig.maxMentionsPerPost?.[platform] ?? defaults.maxMentionsPerPost?.[platform] ?? 6)
    : 0;
  const includeUtm = countryConfig.includeUtm ?? defaults.includeUtm ?? false;

  const leagueName = pickLocalizedText(leagueObj?.names, edition, leagueSlug);
  const leagueEmoji = countryCodeToFlag(leagueObj?.country?.code);
  const leagueHandle = enableMentions
    ? getHandleForEntity(handles, 'leagues', leagueSlug, platform, edition)
    : '';
  const cleanBase = String(baseUrl || 'https://cardapiofc.com').replace(/\/+$/, '');
  const singleMatch = matches.length === 1 ? matches[0] : null;
  const relPath = singleMatch ? `/match/${singleMatch.slug}/` : `/leagues/${leagueSlug}/`;
  const cleanUrl = buildEditionUrl(cleanBase, edition, relPath, false, platform, countryCode);
  const trackedUrl = appendUtmParams(cleanUrl, includeUtm, platform, countryCode);
  const visibleUrl = platform === 'bluesky' ? cleanUrl : trackedUrl;
  const ogImageUrl = singleMatch
    ? `${cleanBase}/og/matches/${singleMatch.slug}.png`
    : `${cleanBase}/og/leagues/${leagueSlug}.png`;

  let embedTitle = `${leagueName} — CardápioFC`;
  let embedDescription = localeStrings.headerSummary
    ? `${leagueName} (${countryConfig.zoneLabel})`
    : leagueName;
  if (singleMatch) {
    const homeName = pickLocalizedText(
      teamsMap[singleMatch.homeSlug]?.names,
      edition,
      singleMatch.homeSlug
    );
    const awayName = pickLocalizedText(
      teamsMap[singleMatch.awaySlug]?.names,
      edition,
      singleMatch.awaySlug
    );
    embedTitle = `${homeName} ${localeStrings.vsSeparator} ${awayName} — CardápioFC`;
    embedDescription = `${leagueName} (${countryConfig.zoneLabel})`;
  }

  const renderPost = (headerTitle, lines, footerExtra = '', includeLink = true) => {
    const parts = [headerTitle, '', ...lines];
    if (footerExtra) {
      parts.push(footerExtra);
    }
    if (includeLink) {
      parts.push('', `📲 ${visibleUrl}`);
    }
    return parts.join('\n');
  };

  const chunks = [];
  let idx = 0;

  while (idx < matches.length && chunks.length < maxPostsPerLeague) {
    const isFirstChunk = chunks.length === 0;
    const headerBase =
      isFirstChunk && leagueHandle && maxMentionsPerPost > 0
        ? `${leagueEmoji} ${leagueName} (@${leagueHandle})`
        : `${leagueEmoji} ${leagueName}`;
    const headerMentionCount = isFirstChunk && leagueHandle && maxMentionsPerPost > 0 ? 1 : 0;
    const chunkTagged =
      headerMentionCount === 1
        ? [{ handle: leagueHandle, entityType: 'league', slug: leagueSlug, platform }]
        : [];

    // Reserve space for potential "(1/2)" suffix in header
    const headerReserve = `${headerBase} (${maxPostsPerLeague}/${maxPostsPerLeague})`;
    const chunkLines = [];
    let mentionsUsed = headerMentionCount;

    while (idx < matches.length) {
      const m = matches[idx];
      let built = buildMatchLine({
        match: m,
        teamsMap,
        edition,
        handles,
        platform,
        localeStrings,
        remainingMentions: Math.max(0, maxMentionsPerPost - mentionsUsed),
        maxChannels,
        useShortNames: false,
      });

      let candidate = renderPost(headerReserve, [...chunkLines, built.line]);
      let measured = measureForPlatform(candidate, platform);

      // If a single line on an empty chunk overflows, progressively compact layout / channels / shortNames / drop mentions
      if (measured.length > measured.limit && chunkLines.length === 0) {
        built = buildMatchLine({
          match: m,
          teamsMap,
          edition,
          handles,
          platform,
          localeStrings,
          remainingMentions: 0,
          maxChannels: 1,
          useShortNames: true,
          compact: true,
        });
        candidate = renderPost(headerReserve, [built.line]);
        measured = measureForPlatform(candidate, platform);
      }

      if (measured.length > measured.limit) {
        if (chunkLines.length === 0) {
          // Last-resort hard trim of the match line so platform cap is never violated
          const prefixBudget = measureForPlatform(
            renderPost(headerReserve, ['']),
            platform
          ).length;
          const allowed = Math.max(20, measured.limit - prefixBudget - 1);
          chunkLines.push(`${built.line.slice(0, allowed)}…`);
          idx++;
        }
        break;
      }

      chunkLines.push(built.line);
      mentionsUsed += built.usedMentions;
      chunkTagged.push(...built.tagged);
      idx++;
    }

    chunks.push({
      headerBase,
      lines: chunkLines,
      tagged: chunkTagged,
    });
  }

  const remainingMatches = matches.length - idx;
  if (remainingMatches > 0 && chunks.length > 0) {
    const last = chunks[chunks.length - 1];
    const moreLine = interpolate(localeStrings.moreInApp, { count: remainingMatches });
    while (last.lines.length > 1) {
      const testText = renderPost(
        `${last.headerBase} (${chunks.length}/${chunks.length})`,
        last.lines,
        moreLine
      );
      const m = measureForPlatform(testText, platform);
      if (m.length <= m.limit) {
        break;
      }
      last.lines.pop();
    }
    last.footerExtra = interpolate(localeStrings.moreInApp, {
      count: remainingMatches + (matches.length - idx === remainingMatches ? 0 : 0),
    });
  }

  return chunks.map((chunk, chunkIdx) => {
    const header =
      chunks.length > 1
        ? `${chunk.headerBase} (${chunkIdx + 1}/${chunks.length})`
        : chunk.headerBase;
    let text = renderPost(header, chunk.lines, chunk.footerExtra || '');
    const m = measureForPlatform(text, platform);
    if (m.length > m.limit && chunk.footerExtra) {
      // Remove one line if footerExtra tipped over
      if (chunk.lines.length > 1) {
        chunk.lines.pop();
        text = renderPost(header, chunk.lines, chunk.footerExtra);
      } else {
        text = renderPost(header, chunk.lines, '');
      }
    }
    return {
      kind: 'league',
      leagueSlug,
      text,
      length: measureForPlatform(text, platform).length,
      limit: measureForPlatform(text, platform).limit,
      explicitLinks:
        platform === 'bluesky' ? [{ text: cleanUrl, uri: trackedUrl }] : [],
      embed: {
        uri: trackedUrl,
        title: embedTitle,
        description: embedDescription,
        ogImageUrl,
      },
      tagged: chunk.tagged,
    };
  });
}

/**
 * Formats a complete daily thread for a country and platform.
 * Returns null if there are no scheduled/televised matches.
 */
export function buildCountryThread({
  countryCode,
  countryConfig,
  defaults = {},
  matches,
  leagues,
  teams,
  handles = {},
  i18n = {},
  platform,
  baseUrl = 'https://cardapiofc.com',
  appLinks = {},
  localDate,
}) {
  if (!matches || matches.length === 0) {
    return null;
  }

  const localeStrings = i18n[countryConfig.locale] || i18n['en-GB'];
  if (!localeStrings) {
    throw new Error(`Missing i18n templates for locale ${countryConfig.locale}`);
  }

  const groupedMap = new Map();
  for (const m of matches) {
    if (!groupedMap.has(m.leagueSlug)) {
      groupedMap.set(m.leagueSlug, { leagueSlug: m.leagueSlug, matches: [] });
    }
    groupedMap.get(m.leagueSlug).matches.push(m);
  }

  const rankedLeagues = rankLeagues(groupedMap.values(), leagues, countryConfig);
  const maxLeagues = countryConfig.maxLeaguesPerThread ?? defaults.maxLeaguesPerThread ?? 7;
  const shownLeagues = rankedLeagues.slice(0, maxLeagues);
  const extraLeaguesCount = Math.max(0, rankedLeagues.length - shownLeagues.length);

  const dateLabel = formatLocalDateHeading(
    localDate,
    countryConfig.locale,
    countryConfig.timeZone
  );

  const topLeagueNames = shownLeagues
    .slice(0, 4)
    .map((g) => {
      const lObj = leagues[g.leagueSlug];
      const emoji = countryCodeToFlag(lObj?.country?.code);
      return `${emoji} ${pickLocalizedText(lObj?.names, countryConfig.edition, g.leagueSlug)}`;
    });

  const headerVars = {
    flag: countryConfig.flag || '',
    dateLabel,
    zoneLabel: countryConfig.zoneLabel,
    matchCount: matches.length,
    leagueCount: rankedLeagues.length,
  };

  let hookLines = [
    interpolate(localeStrings.headerTitle, headerVars),
    '',
    interpolate(localeStrings.headerSummary, headerVars),
    '',
    ...topLeagueNames,
    '',
    localeStrings.headerPrompt,
  ];
  let hookText = hookLines.join('\n');
  while (
    measureForPlatform(hookText, platform).length >
      measureForPlatform(hookText, platform).limit &&
    topLeagueNames.length > 0
  ) {
    topLeagueNames.pop();
    hookLines = [
      interpolate(localeStrings.headerTitle, headerVars),
      '',
      interpolate(localeStrings.headerSummary, headerVars),
      ...(topLeagueNames.length ? ['', ...topLeagueNames] : []),
      '',
      localeStrings.headerPrompt,
    ];
    hookText = hookLines.join('\n');
  }

  const posts = [
    {
      kind: 'header',
      text: hookText,
      length: measureForPlatform(hookText, platform).length,
      limit: measureForPlatform(hookText, platform).limit,
      embed: null,
      tagged: [],
    },
  ];

  const allTaggedMap = new Map();

  for (const group of shownLeagues) {
    const leaguePosts = packLeaguePosts({
      leagueSlug: group.leagueSlug,
      leagueObj: leagues[group.leagueSlug],
      matches: group.matches,
      teamsMap: teams,
      countryCode,
      countryConfig,
      defaults,
      handles,
      platform,
      localeStrings,
      baseUrl,
    });
    for (const lp of leaguePosts) {
      posts.push(lp);
      for (const t of lp.tagged) {
        const key = `${t.entityType}:${t.slug}:${t.handle.toLowerCase()}`;
        if (!allTaggedMap.has(key)) {
          allTaggedMap.set(key, t);
        }
      }
    }
  }

  const includeUtm = countryConfig.includeUtm ?? defaults.includeUtm ?? false;
  const agendaUrl = buildEditionUrl(
    baseUrl,
    countryConfig.edition,
    '/my_agenda/',
    includeUtm,
    platform,
    countryCode
  );
  const iosUrl = appLinks?.ios || 'https://apps.apple.com/app/id6745226833';
  const androidUrl =
    appLinks?.android ||
    'https://play.google.com/store/apps/details?id=br.com.cardapiofutebol';
  const trackedIosUrl = appendUtmParams(iosUrl, includeUtm, platform, countryCode);
  const trackedAndroidUrl = appendUtmParams(androidUrl, includeUtm, platform, countryCode);

  const visibleIos = platform === 'bluesky' ? 'App Store' : trackedIosUrl;
  const visibleAndroid = platform === 'bluesky' ? 'Google Play' : trackedAndroidUrl;

  const ctaBody = interpolate(localeStrings.ctaBody, {
    matchCount: matches.length,
    leagueCount: rankedLeagues.length,
    agendaUrl,
    iosUrl: visibleIos,
    androidUrl: visibleAndroid,
  });
  let ctaText =
    extraLeaguesCount > 0 && localeStrings.ctaMoreLeagues
      ? `${interpolate(localeStrings.ctaMoreLeagues, { extraLeagues: extraLeaguesCount })}\n\n${ctaBody}`
      : ctaBody;
  if (
    measureForPlatform(ctaText, platform).length >
    measureForPlatform(ctaText, platform).limit
  ) {
    ctaText = ctaBody;
  }
  posts.push({
    kind: 'cta',
    text: ctaText,
    length: measureForPlatform(ctaText, platform).length,
    limit: measureForPlatform(ctaText, platform).limit,
    explicitLinks:
      platform === 'bluesky'
        ? [
            { text: visibleIos, uri: trackedIosUrl },
            { text: visibleAndroid, uri: trackedAndroidUrl },
          ]
        : [],
    embed: {
      uri: trackedIosUrl,
      title: `CardápioFC — ${countryConfig.zoneLabel}`,
      description: interpolate(localeStrings.headerSummary, headerVars),
      ogImageUrl: `${String(baseUrl).replace(/\/+$/, '')}/images/og-image.png`,
    },
    tagged: [],
  });

  return {
    countryCode,
    edition: countryConfig.edition,
    platform,
    localDate,
    matchCount: matches.length,
    leagueCount: rankedLeagues.length,
    shownLeagueCount: shownLeagues.length,
    posts,
    taggedHandles: [...allTaggedMap.values()],
  };
}
