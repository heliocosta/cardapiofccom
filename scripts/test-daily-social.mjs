#!/usr/bin/env node

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isChannelDenied, loadBroadcasterRules, normalizeChannelName } from './social/lib/dataset.mjs';
import {
  buildCountryThread,
  countryCodeToFlag,
  countGraphemes,
  countXLength,
} from './social/lib/formatter.mjs';
import {
  buildBlueskyFacets,
  buildBlueskyPostLangs,
  buildBlueskyPostTags,
  publishBlueskyThread,
  resolveHandlesToDids,
} from './social/lib/publishers/bluesky.mjs';
import { publishThreadsThread, sanitizeThreadsTopicTag } from './social/lib/publishers/threads.mjs';
import { getXQueueFilePath, markXPublished } from './social/lib/publishers/x-queue.mjs';
import {
  filterCountryMatches,
  getLocalParts,
  getMatchWindow,
  isCountryPlatformDue,
  loadState,
  zonedLocalToUtc,
} from './social/lib/schedule.mjs';
import { resolvePlatformAccountAndSecret } from './social/lib/secrets.mjs';
import { executeRun, loadSocialConfigs } from './social/daily-agenda.mjs';
import { buildFeedRecords, publishFeeds } from './social/publish-bsky-feeds.mjs';
import { createWorkerHandler, FEEDS } from '../cloudflare/bsky-feeds/src/worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cfc-social-test-'));
}

describe('CardápioFC Daily Social Engine', () => {
  const { accounts, handles, i18n } = loadSocialConfigs(ROOT_DIR);

  it('1. resolves timezones, DST boundaries, and JP UTC date rollover accurately', () => {
    // 2026-07-15T07:05:00Z -> UK BST (UTC+1) is 08:05 local on 2026-07-15
    const bstMorning = new Date('2026-07-15T07:05:00Z');
    const gbParts = getLocalParts(bstMorning, 'Europe/London');
    assert.equal(gbParts.dateStr, '2026-07-15');
    assert.equal(gbParts.hour, 8);

    // 2026-12-04T23:05:00Z -> Japan (UTC+9) is 08:05 on 2026-12-05 (next calendar day)
    const jpRollover = new Date('2026-12-04T23:05:00Z');
    const jpParts = getLocalParts(jpRollover, 'Asia/Tokyo');
    assert.equal(jpParts.dateStr, '2026-12-05');
    assert.equal(jpParts.hour, 8);

    // US Eastern EDT (summer: UTC-4 -> 12:00Z is 08:00 local) vs EST (winter: UTC-5 -> 13:00Z is 08:00 local)
    assert.equal(
      zonedLocalToUtc(2026, 7, 15, 8, 0, 0, 'America/New_York'),
      Date.parse('2026-07-15T12:00:00Z')
    );
    assert.equal(
      zonedLocalToUtc(2026, 12, 4, 8, 0, 0, 'America/New_York'),
      Date.parse('2026-12-04T13:00:00Z')
    );

    // Due check inside catch-up window vs outside
    const enabledBr = structuredClone(accounts.countries.BR);
    enabledBr.platforms.bluesky.enabled = true;
    const dueOk = isCountryPlatformDue(
      new Date('2026-12-04T12:05:00Z'), // 09:05 BRT (within 08:00..16:00)
      'BR',
      enabledBr,
      'bluesky',
      { runs: {} },
      accounts.defaults
    );
    assert.equal(dueOk.due, true);
    assert.equal(dueOk.localDate, '2026-12-04');

    const dueLate = isCountryPlatformDue(
      new Date('2026-12-04T19:05:00Z'), // 16:05 BRT (window ended)
      'BR',
      enabledBr,
      'bluesky',
      { runs: {} },
      accounts.defaults
    );
    assert.equal(dueLate.due, false);
    assert.equal(dueLate.reason, 'outside_window');
  });

  it('2. filters rolling 24h window, excludes finished/postponed/untelevised, and tags overnight kickoffs', () => {
    const rules = loadBroadcasterRules(ROOT_DIR);
    const jpConfig = accounts.countries.JP;
    const now = new Date('2026-12-04T23:05:00Z'); // 2026-12-05 08:05 JST
    const window = getMatchWindow(now, jpConfig, accounts.defaults);
    assert.equal(window.localDate, '2026-12-05');

    const syntheticDataset = {
      order: ['m-early', 'm-day', 'm-overnight', 'm-postponed', 'm-denied'],
      leagues: {
        'j1-league': { slug: 'j1-league', names: { en: 'J1 League', ja: 'J1リーグ' }, popular: true, country: { code: 'JP' } },
        'uefa-champions-league': { slug: 'uefa-champions-league', names: { en: 'Champions League', ja: 'UEFA CL' }, popular: true, country: null },
      },
      teams: {
        'vissel-kobe': { slug: 'vissel-kobe', names: { en: 'Vissel Kobe', ja: 'ヴィッセル神戸' } },
        'urawa-reds': { slug: 'urawa-reds', names: { en: 'Urawa Reds', ja: '浦和レッズ' } },
        arsenal: { slug: 'arsenal', names: { en: 'Arsenal', ja: 'アーセナル' } },
        'real-madrid': { slug: 'real-madrid', names: { en: 'Real Madrid', ja: 'レアル・マドリード' } },
      },
      matches: {
        'm-early': {
          slug: 'm-early',
          kickoff: '2026-12-04T22:00:00Z', // 07:00 JST (before 08:05 now -> excluded)
          leagueSlug: 'j1-league',
          homeSlug: 'vissel-kobe',
          awaySlug: 'urawa-reds',
          status: 'finished',
        },
        'm-day': {
          slug: 'm-day',
          kickoff: '2026-12-05T05:00:00Z', // 14:00 JST same day
          leagueSlug: 'j1-league',
          homeSlug: 'vissel-kobe',
          awaySlug: 'urawa-reds',
          status: 'scheduled',
        },
        'm-overnight': {
          slug: 'm-overnight',
          kickoff: '2026-12-05T19:00:00Z', // 04:00 JST on 2026-12-06 (next morning!)
          leagueSlug: 'uefa-champions-league',
          homeSlug: 'arsenal',
          awaySlug: 'real-madrid',
          status: 'scheduled',
        },
        'm-postponed': {
          slug: 'm-postponed',
          kickoff: '2026-12-05T07:00:00Z',
          leagueSlug: 'j1-league',
          homeSlug: 'vissel-kobe',
          awaySlug: 'urawa-reds',
          status: 'postponed',
        },
        'm-denied': {
          slug: 'm-denied',
          kickoff: '2026-12-05T09:00:00Z',
          leagueSlug: 'j1-league',
          homeSlug: 'vissel-kobe',
          awaySlug: 'urawa-reds',
          status: 'scheduled',
        },
      },
      channels: {
        JP: {
          country: 'JP',
          channels: {
            dazn: { id: 'dazn', name: 'DAZN (Watch it live)', type: 'streaming' },
            wowow: { id: 'wowow', name: 'WOWOW', type: 'tv' },
            tba: { id: 'tba', name: 'TBA', type: 'tv' },
          },
          matches: {
            'm-early': ['dazn'],
            'm-day': ['dazn'],
            'm-overnight': ['wowow'],
            'm-postponed': ['dazn'],
            'm-denied': ['tba'],
          },
        },
      },
    };

    const filtered = filterCountryMatches(syntheticDataset, 'JP', jpConfig, window, rules);
    assert.equal(filtered.length, 2);
    assert.equal(filtered[0].slug, 'm-day');
    assert.equal(filtered[0].isNextDay, false);
    assert.deepEqual(filtered[0].channels, ['DAZN']);
    assert.equal(filtered[1].slug, 'm-overnight');
    assert.equal(filtered[1].localTime, '04:00');
    assert.equal(filtered[1].isNextDay, true);

    const thread = buildCountryThread({
      countryCode: 'JP',
      countryConfig: jpConfig,
      defaults: accounts.defaults,
      matches: filtered,
      leagues: syntheticDataset.leagues,
      teams: syntheticDataset.teams,
      handles,
      i18n,
      platform: 'x',
      baseUrl: accounts.baseUrl,
      localDate: window.localDate,
    });
    assert.ok(thread.posts.some((p) => p.text.includes('翌04:00')));
  });

  it('3. applies broadcasters.yaml denylist and suffix normalization', () => {
    const rules = loadBroadcasterRules(ROOT_DIR);
    assert.equal(isChannelDenied('canal-a-confirmar', 'Canal a confirmar', rules), true);
    assert.equal(isChannelDenied('custom-id', 'To Be Confirmed', rules), true);
    assert.equal(isChannelDenied('sportv', 'SporTV (Ver ao vivo)', rules), false);
    assert.equal(normalizeChannelName('ESPN (Watch it live)', rules), 'ESPN');
    assert.equal(normalizeChannelName('Premiere (Ver ao vivo)', rules), 'Premiere');
  });

  it('4. packs per-league threads, splits overflow, respects X t.co, Bluesky graphemes, and Threads limits', () => {
    const gbConfig = accounts.countries.GB;
    const leagues = {
      'premier-league': {
        slug: 'premier-league',
        names: { en: 'Premier League' },
        popular: true,
        country: { code: 'GB' },
      },
    };
    const teams = {};
    const matches = [];
    for (let i = 1; i <= 10; i++) {
      const hSlug = `home-club-fc-${i}`;
      const aSlug = `away-athletic-united-${i}`;
      teams[hSlug] = { slug: hSlug, names: { en: `Home Club Long Name ${i}` }, shortNames: { en: `HC${i}` } };
      teams[aSlug] = { slug: aSlug, names: { en: `Away Athletic Long Name ${i}` }, shortNames: { en: `AA${i}` } };
      matches.push({
        slug: `${hSlug}-vs-${aSlug}-2026-12-05`,
        kickoff: `2026-12-05T${String(11 + Math.floor(i / 2)).padStart(2, '0')}:00:00Z`,
        kickoffMs: Date.parse('2026-12-05T15:00:00Z') + i * 60_000,
        localDate: '2026-12-05',
        localTime: '15:00',
        isNextDay: false,
        leagueSlug: 'premier-league',
        homeSlug: hSlug,
        awaySlug: aSlug,
        channels: ['Sky Sports Premier League', 'discovery+'],
      });
    }

    for (const platform of ['x', 'bluesky', 'threads']) {
      const thread = buildCountryThread({
        countryCode: 'GB',
        countryConfig: gbConfig,
        defaults: accounts.defaults,
        matches,
        leagues,
        teams,
        handles,
        i18n,
        platform,
        baseUrl: accounts.baseUrl,
        localDate: '2026-12-05',
      });

      assert.ok(thread.posts.length >= 4, `${platform} should split oversized league`);
      const leaguePosts = thread.posts.filter((p) => p.kind === 'league');
      assert.ok(leaguePosts.length <= 2, 'should obey maxPostsPerLeague=2');
      assert.match(leaguePosts[0].text, /\(1\/2\)/);

      for (const p of thread.posts) {
        if (platform === 'x') {
          assert.ok(countXLength(p.text) <= 280, `X post overflow (${countXLength(p.text)}): ${p.text}`);
        } else if (platform === 'bluesky') {
          assert.ok(countGraphemes(p.text) <= 300, `Bluesky post overflow (${countGraphemes(p.text)})`);
        } else {
          assert.ok(p.text.length <= 500, `Threads post overflow (${p.text.length})`);
        }
      }
    }
  });

  it('5. generates app deep links matching apple-app-site-association components', () => {
    const aasa = JSON.parse(
      fs.readFileSync(path.join(ROOT_DIR, 'static', '.well-known', 'apple-app-site-association'), 'utf8')
    );
    const components = aasa.applinks.details[0].components.map((c) => c['/']);
    assert.ok(components.includes('/*/match/*'));
    assert.ok(components.includes('/*/leagues/*'));

    const brThread = buildCountryThread({
      countryCode: 'BR',
      countryConfig: accounts.countries.BR,
      defaults: accounts.defaults,
      matches: [
        {
          slug: 'flamengo-vs-palmeiras-2026-12-05',
          kickoffMs: Date.parse('2026-12-05T19:00:00Z'),
          localDate: '2026-12-05',
          localTime: '16:00',
          isNextDay: false,
          leagueSlug: 'brasileirao-serie-a',
          homeSlug: 'flamengo',
          awaySlug: 'palmeiras',
          channels: ['TV Globo'],
        },
        {
          slug: 'arsenal-vs-chelsea-2026-12-05',
          kickoffMs: Date.parse('2026-12-05T15:00:00Z'),
          localDate: '2026-12-05',
          localTime: '12:00',
          isNextDay: false,
          leagueSlug: 'premier-league',
          homeSlug: 'arsenal',
          awaySlug: 'chelsea',
          channels: ['ESPN'],
        },
        {
          slug: 'liverpool-vs-everton-2026-12-05',
          kickoffMs: Date.parse('2026-12-05T17:30:00Z'),
          localDate: '2026-12-05',
          localTime: '14:30',
          isNextDay: false,
          leagueSlug: 'premier-league',
          homeSlug: 'liverpool',
          awaySlug: 'everton',
          channels: ['ESPN'],
        },
      ],
      leagues: {
        'brasileirao-serie-a': { slug: 'brasileirao-serie-a', names: { pt: 'Brasileirão' }, popular: true },
        'premier-league': { slug: 'premier-league', names: { pt: 'Premier League' }, popular: true },
      },
      teams: {
        flamengo: { slug: 'flamengo', names: { pt: 'Flamengo' } },
        palmeiras: { slug: 'palmeiras', names: { pt: 'Palmeiras' } },
        arsenal: { slug: 'arsenal', names: { pt: 'Arsenal' } },
        chelsea: { slug: 'chelsea', names: { pt: 'Chelsea' } },
        liverpool: { slug: 'liverpool', names: { pt: 'Liverpool' } },
        everton: { slug: 'everton', names: { pt: 'Everton' } },
      },
      handles,
      i18n,
      platform: 'bluesky',
      baseUrl: accounts.baseUrl,
      appLinks: accounts.appLinks,
      localDate: '2026-12-05',
    });

    const singleMatchLeaguePost = brThread.posts.find((p) => p.leagueSlug === 'brasileirao-serie-a');
    const multiMatchLeaguePost = brThread.posts.find((p) => p.leagueSlug === 'premier-league');
    const ctaPost = brThread.posts.find((p) => p.kind === 'cta');
    assert.ok(singleMatchLeaguePost.text.includes('https://cardapiofc.com/pt-br/match/flamengo-vs-palmeiras-2026-12-05/'));
    assert.ok(!singleMatchLeaguePost.text.includes('utm_source='), 'Bluesky text keeps clean URL');
    assert.equal(
      singleMatchLeaguePost.embed.uri,
      'https://cardapiofc.com/pt-br/match/flamengo-vs-palmeiras-2026-12-05/?utm_source=bluesky&utm_medium=social&utm_campaign=daily_br'
    );
    assert.ok(singleMatchLeaguePost.embed.ogImageUrl.endsWith('/og/matches/flamengo-vs-palmeiras-2026-12-05.png'));
    assert.ok(multiMatchLeaguePost.text.includes('https://cardapiofc.com/pt-br/leagues/premier-league/'));
    assert.equal(
      multiMatchLeaguePost.embed.uri,
      'https://cardapiofc.com/pt-br/leagues/premier-league/?utm_source=bluesky&utm_medium=social&utm_campaign=daily_br'
    );
    assert.ok(multiMatchLeaguePost.embed.ogImageUrl.endsWith('/og/leagues/premier-league.png'));
    assert.ok(ctaPost.text.includes('App Store'));
    assert.ok(ctaPost.text.includes('Google Play'));

    // Verify Bluesky link facets carry full UTM parameters with exact UTF-8 byte offsets
    const leagueFacets = buildBlueskyFacets(
      singleMatchLeaguePost.text,
      new Map(),
      singleMatchLeaguePost.explicitLinks
    );
    assert.equal(leagueFacets.length, 1);
    assert.equal(
      leagueFacets[0].features[0].uri,
      'https://cardapiofc.com/pt-br/match/flamengo-vs-palmeiras-2026-12-05/?utm_source=bluesky&utm_medium=social&utm_campaign=daily_br'
    );

    const linkFacets = buildBlueskyFacets(ctaPost.text, new Map(), ctaPost.explicitLinks);
    assert.equal(linkFacets.length, 2);
    assert.equal(
      linkFacets[0].features[0].uri,
      'https://apps.apple.com/app/id6745226833?utm_source=bluesky&utm_medium=social&utm_campaign=daily_br'
    );
    assert.equal(
      linkFacets[1].features[0].uri,
      'https://play.google.com/store/apps/details?id=br.com.cardapiofutebol&utm_source=bluesky&utm_medium=social&utm_campaign=daily_br'
    );

    for (const [cc, cfg] of Object.entries(accounts.countries)) {
      for (const plat of ['x', 'bluesky', 'threads']) {
        const testThread = buildCountryThread({
          countryCode: cc,
          countryConfig: cfg,
          defaults: { ...accounts.defaults, maxLeaguesPerThread: 1 },
          matches: [
            { slug: 'm1', kickoffMs: Date.parse('2026-12-05T15:00:00Z'), localDate: '2026-12-05', localTime: '12:00', isNextDay: false, leagueSlug: 'brasileirao-serie-a', homeSlug: 'flamengo', awaySlug: 'palmeiras', channels: ['ESPN'] },
            { slug: 'm2', kickoffMs: Date.parse('2026-12-05T17:00:00Z'), localDate: '2026-12-05', localTime: '14:00', isNextDay: false, leagueSlug: 'premier-league', homeSlug: 'arsenal', awaySlug: 'chelsea', channels: ['ESPN'] },
          ],
          leagues: { 'brasileirao-serie-a': { slug: 'brasileirao-serie-a', names: { en: 'Série A', ja: 'Série A' } }, 'premier-league': { slug: 'premier-league', names: { en: 'EPL', ja: 'EPL' } } },
          teams: { flamengo: { slug: 'flamengo', names: { en: 'FLA' } }, palmeiras: { slug: 'palmeiras', names: { en: 'PAL' } }, arsenal: { slug: 'arsenal', names: { en: 'ARS' } }, chelsea: { slug: 'chelsea', names: { en: 'CHE' } } },
          handles,
          i18n,
          platform: plat,
          baseUrl: accounts.baseUrl,
          appLinks: accounts.appLinks,
          localDate: '2026-12-05',
        });
        const cta = testThread.posts.find((p) => p.kind === 'cta');
        const expectedCampaign = `utm_campaign=daily_${cc.toLowerCase()}`;
        if (plat === 'bluesky') {
          assert.ok(cta.explicitLinks.some((l) => l.uri.includes(expectedCampaign)));
        } else {
          assert.ok(cta.text.includes(accounts.appLinks.ios), `${cc} ${plat} missing iOS link`);
          assert.ok(cta.text.includes(accounts.appLinks.android), `${cc} ${plat} missing Android link`);
          assert.ok(cta.text.includes(expectedCampaign), `${cc} ${plat} missing UTM campaign`);
        }
        assert.ok(cta.length <= cta.limit, `${cc} ${plat} CTA exceeded limit (${cta.length}/${cta.limit})`);
      }
    }
  });

  it('6. enforces @mention caps and graceful fallback for unmapped teams', () => {
    const brConfig = structuredClone(accounts.countries.BR);
    brConfig.maxMentionsPerPost = { x: 2 };
    const thread = buildCountryThread({
      countryCode: 'BR',
      countryConfig: brConfig,
      defaults: accounts.defaults,
      matches: [
        {
          slug: 'm1',
          kickoffMs: Date.parse('2026-12-05T19:00:00Z'),
          localDate: '2026-12-05',
          localTime: '16:00',
          isNextDay: false,
          leagueSlug: 'brasileirao-serie-a',
          homeSlug: 'flamengo',
          awaySlug: 'palmeiras',
          channels: ['TV Globo'],
        },
        {
          slug: 'm2',
          kickoffMs: Date.parse('2026-12-05T21:00:00Z'),
          localDate: '2026-12-05',
          localTime: '18:00',
          isNextDay: false,
          leagueSlug: 'brasileirao-serie-a',
          homeSlug: 'sao-paulo',
          awaySlug: 'unmapped-club',
          channels: ['SporTV'],
        },
      ],
      leagues: {
        'brasileirao-serie-a': { slug: 'brasileirao-serie-a', names: { pt: 'Brasileirão' }, popular: true },
      },
      teams: {
        flamengo: { slug: 'flamengo', names: { pt: 'Flamengo' } },
        palmeiras: { slug: 'palmeiras', names: { pt: 'Palmeiras' } },
        'sao-paulo': { slug: 'sao-paulo', names: { pt: 'São Paulo' } },
        'unmapped-club': { slug: 'unmapped-club', names: { pt: 'Unmapped FC' } },
      },
      handles,
      i18n,
      platform: 'x',
      baseUrl: accounts.baseUrl,
      localDate: '2026-12-05',
    });

    const leaguePost = thread.posts.find((p) => p.kind === 'league');
    // Budget=2 -> @Brasileirao (1) + @Flamengo (2); Palmeiras & São Paulo fall back to plain names
    assert.ok(leaguePost.text.includes('@Brasileirao'));
    assert.ok(leaguePost.text.includes('@Flamengo'));
    assert.ok(leaguePost.text.includes('Palmeiras'));
    assert.ok(!leaguePost.text.includes('@Palmeiras'));
    assert.ok(leaguePost.text.includes('Unmapped FC'));
  });

  it('7. enforces AGENTS.md brand compliance (no ad-free claims in any edition)', () => {
    const forbidden = /(ad[- ]free|zero ads|no ads|sem an[úu]ncios|sem publicidade|sin anuncios|无广告|零广告|広告ゼロ|広告なし)/i;
    const rawI18n = JSON.stringify(i18n);
    assert.equal(forbidden.test(rawI18n), false, 'i18n must never contain ad-free claims');
    // Distinct copy across English editions (GB, IE, US)
    assert.notEqual(i18n['en-GB'].headerTitle, i18n['en-IE'].headerTitle);
    assert.notEqual(i18n['en-GB'].headerTitle, i18n['en-US'].headerTitle);
  });

  it('8. publishes Bluesky (UTF-8 facets + auto-follow), Threads (token refresh + reply chain), and X queue with idempotency', async () => {
    const tmpDir = makeTempDir();

    // 8a. Bluesky facets UTF-8 byte offsets with emojis & Portuguese accents
    const sampleText = '⚽ Brasileirão 🇧🇷 São Paulo x @flamengo.bsky.social\nhttps://cardapiofc.com/pt-br/leagues/brasileirao/';
    const didMap = new Map([['flamengo.bsky.social', 'did:plc:flamengo123']]);
    const facets = buildBlueskyFacets(sampleText, didMap);
    assert.equal(facets.length, 2);
    const mentionFacet = facets.find((f) => f.features[0].$type.includes('#mention'));
    const linkFacet = facets.find((f) => f.features[0].$type.includes('#link'));
    const buf = Buffer.from(sampleText, 'utf8');
    assert.equal(
      buf.subarray(mentionFacet.index.byteStart, mentionFacet.index.byteEnd).toString('utf8'),
      '@flamengo.bsky.social'
    );
    assert.equal(
      buf.subarray(linkFacet.index.byteStart, linkFacet.index.byteEnd).toString('utf8'),
      'https://cardapiofc.com/pt-br/leagues/brasileirao/'
    );

    // 8b. Mocked Bluesky publish + DID cache + app.bsky.graph.follow dedup
    const bskyCalls = [];
    const mockBskyFetch = async (url, init) => {
      bskyCalls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      if (url.includes('resolveHandle')) {
        return new Response(JSON.stringify({ did: 'did:plc:club1' }), { status: 200 });
      }
      if (url.includes('createSession')) {
        return new Response(
          JSON.stringify({ did: 'did:plc:cardapiobr', handle: 'cardapiofcbr.bsky.social', accessJwt: 'jwt-1' }),
          { status: 200 }
        );
      }
      if (url.includes('/og/')) {
        return new Response('not found', { status: 404 });
      }
      if (url.includes('createRecord')) {
        const idx = bskyCalls.filter((c) => c.url.includes('createRecord')).length;
        return new Response(
          JSON.stringify({ uri: `at://did:plc:cardapiobr/app.bsky.feed.post/rkey${idx}`, cid: `cid${idx}` }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const resolvedDids = await resolveHandlesToDids(['club.bsky.social'], tmpDir, mockBskyFetch);
    assert.equal(resolvedDids.get('club.bsky.social'), 'did:plc:club1');

    const bskyState = loadState(tmpDir);
    const bskyResult = await publishBlueskyThread({
      countryCode: 'BR',
      countryConfig: accounts.countries.BR,
      account: { handle: 'cardapiofcbr.bsky.social' },
      secret: { appPassword: 'xxxx-xxxx-xxxx-xxxx' },
      thread: {
        posts: [
          { kind: 'header', text: 'Header post @club.bsky.social', embed: null },
          { kind: 'cta', text: 'CTA https://cardapiofc.com/pt-br/my_agenda/', embed: { uri: 'https://cardapiofc.com/pt-br/my_agenda/', title: 'Agenda', description: 'BR' } },
        ],
        taggedHandles: [
          { handle: 'club.bsky.social', entityType: 'team', slug: 'flamengo', platform: 'bluesky' },
        ],
      },
      stateDir: tmpDir,
      state: bskyState,
      defaults: accounts.defaults,
      handleDidMap: resolvedDids,
      fetchImpl: mockBskyFetch,
      waitMs: 0,
    });
    assert.equal(bskyResult.postUris.length, 2);
    assert.equal(bskyResult.followed.length, 1);
    const followCalls = bskyCalls.filter(
      (c) => c.url.includes('createRecord') && c.body?.collection === 'app.bsky.graph.follow'
    );
    assert.equal(followCalls.length, 1);
    assert.equal(followCalls[0].body.record.subject, 'did:plc:club1');

    // 8c. Mocked Threads publish with 60-day token auto-refresh + secrets.json persistence
    const secretsFile = path.join(tmpDir, 'secrets.json');
    fs.writeFileSync(
      secretsFile,
      JSON.stringify({
        countries: {
          BR: {
            threads: {
              userId: '12345',
              accessToken: 'old-token',
              expiresAt: new Date(Date.now() + 2 * 86400_000).toISOString(), // expires in 2 days (< 14d threshold)
            },
          },
        },
      }),
      'utf8'
    );

    const threadsCalls = [];
    let threadStep = 0;
    const mockThreadsFetch = async (url, init) => {
      threadsCalls.push({ url, body: init?.body || '' });
      if (url.includes('refresh_access_token')) {
        return new Response(JSON.stringify({ access_token: 'fresh-token-60d', expires_in: 5184000 }), { status: 200 });
      }
      if (url.endsWith('/threads')) {
        threadStep++;
        return new Response(JSON.stringify({ id: `creation_${threadStep}` }), { status: 200 });
      }
      if (url.endsWith('/threads_publish')) {
        return new Response(JSON.stringify({ id: `post_${threadStep}` }), { status: 200 });
      }
      if (url.includes('fields=id,permalink')) {
        return new Response(JSON.stringify({ id: 'post_1', permalink: 'https://www.threads.net/@cardapiofc_br/post/ABC' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const secretsLoaded = {
      filePath: secretsFile,
      fromEnv: false,
      secrets: JSON.parse(fs.readFileSync(secretsFile, 'utf8')),
    };
    const thRes = await publishThreadsThread({
      countryCode: 'BR',
      account: { handle: 'cardapiofc_br' },
      secret: secretsLoaded.secrets.countries.BR.threads,
      secretsLoaded,
      thread: {
        posts: [
          { kind: 'header', text: 'Post 1' },
          { kind: 'league', text: 'Post 2' },
        ],
      },
      fetchImpl: mockThreadsFetch,
      waitMs: 0,
    });
    assert.equal(thRes.tokenRefreshed, true);
    assert.equal(thRes.rootUrl, 'https://www.threads.net/@cardapiofc_br/post/ABC');
    const savedSecrets = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
    assert.equal(savedSecrets.countries.BR.threads.accessToken, 'fresh-token-60d');

    // 8d. Full executeRun integration: X queue + follow-checklist.md + mark-x-published + idempotency
    const runDir = makeTempDir();
    const samplePayloadPath = path.join(runDir, 'payload.json');
    fs.writeFileSync(
      samplePayloadPath,
      JSON.stringify({
        leagues: {
          'brasileirao-serie-a': { slug: 'brasileirao-serie-a', names: { pt: 'Brasileirão' }, popular: true, country: { code: 'BR' } },
        },
        teams: {
          flamengo: { slug: 'flamengo', names: { pt: 'Flamengo' } },
          palmeiras: { slug: 'palmeiras', names: { pt: 'Palmeiras' } },
        },
        matches: {
          order: ['flamengo-vs-palmeiras-2026-12-05'],
          matches: {
            'flamengo-vs-palmeiras-2026-12-05': {
              slug: 'flamengo-vs-palmeiras-2026-12-05',
              kickoff: '2026-12-05T19:00:00Z',
              leagueSlug: 'brasileirao-serie-a',
              homeSlug: 'flamengo',
              awaySlug: 'palmeiras',
              status: 'scheduled',
            },
          },
        },
        channels: {
          BR: {
            country: 'BR',
            channels: { 'tv-globo': { id: 'tv-globo', name: 'TV Globo', type: 'free_tv' } },
            matches: { 'flamengo-vs-palmeiras-2026-12-05': ['tv-globo'] },
          },
        },
      }),
      'utf8'
    );

    const run1 = await executeRun({
      rootDir: ROOT_DIR,
      stateDir: runDir,
      now: new Date('2026-12-05T12:00:00Z'), // 09:00 BRT
      countriesFilter: ['BR'],
      platformsFilter: ['x'],
      force: true,
      payloadPath: samplePayloadPath,
    });
    assert.equal(run1.queuedX.length, 1);
    const qFile = getXQueueFilePath(runDir, 'BR', '2026-12-05');
    assert.equal(fs.existsSync(qFile), true);
    const checklistPath = path.join(runDir, 'follow-checklist.md');
    assert.equal(fs.existsSync(checklistPath), true);
    assert.match(fs.readFileSync(checklistPath, 'utf8'), /https:\/\/x\.com\/Flamengo/);

    markXPublished({
      stateDir: runDir,
      countryCode: 'BR',
      localDate: '2026-12-05',
      url: 'https://x.com/cardapiofc_br/status/999',
    });
    assert.equal(fs.existsSync(qFile), false);

    // Repeat run without --force should be idempotent (already published)
    const run2 = await executeRun({
      rootDir: ROOT_DIR,
      stateDir: runDir,
      now: new Date('2026-12-05T13:00:00Z'),
      countriesFilter: ['BR'],
      platformsFilter: ['x'],
      payloadPath: samplePayloadPath,
    });
    assert.equal(run2.due.length, 0);
  });

  it('9. resolves shared single-account Bluesky config, BCP-47 langs, AT Protocol tags, and cross-country follow dedup', async () => {
    const resolved = resolvePlatformAccountAndSecret({
      accounts,
      secrets: { shared: { bluesky: { appPassword: 'shared-app-pw' } }, countries: {} },
      countryCode: 'BR',
      platform: 'bluesky',
    });
    assert.equal(resolved.account.handle, accounts.sharedAccounts.bluesky.handle);
    assert.equal(resolved.secret.appPassword, 'shared-app-pw');

    assert.deepEqual(buildBlueskyPostLangs('pt-BR'), ['pt-BR', 'pt']);
    assert.deepEqual(buildBlueskyPostLangs('ja'), ['ja']);
    assert.deepEqual(
      buildBlueskyPostTags('BR', accounts.countries.BR, { leagueSlug: 'brasileirao-serie-a' }),
      ['cardapiofc', 'daily-agenda', 'country:BR', 'edition:pt-br', 'league:brasileirao-serie-a']
    );

    const tmpDir = makeTempDir();
    const calls = [];
    const mockFetch = async (url, init) => {
      const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({ url, body });
      if (url.includes('createSession')) {
        return new Response(
          JSON.stringify({ did: 'did:plc:sharedcfc', handle: 'cardapiofc.com', accessJwt: 'jwt' }),
          { status: 200 }
        );
      }
      if (url.includes('createRecord')) {
        return new Response(
          JSON.stringify({ uri: `at://did:plc:sharedcfc/app.bsky.feed.post/${calls.length}`, cid: `c${calls.length}` }),
          { status: 200 }
        );
      }
      return new Response('not found', { status: 404 });
    };

    const sharedState = loadState(tmpDir);
    const didMap = new Map([['mlssoccer.com', 'did:plc:mls']]);

    await publishBlueskyThread({
      countryCode: 'GB',
      countryConfig: accounts.countries.GB,
      account: { handle: 'cardapiofc.com' },
      secret: { appPassword: 'shared-app-pw' },
      thread: {
        posts: [{ kind: 'league', leagueSlug: 'mls', text: 'MLS @mlssoccer.com' }],
        taggedHandles: [{ handle: 'mlssoccer.com', entityType: 'league', slug: 'mls' }],
      },
      stateDir: tmpDir,
      state: sharedState,
      defaults: accounts.defaults,
      handleDidMap: didMap,
      fetchImpl: mockFetch,
      waitMs: 0,
    });

    await publishBlueskyThread({
      countryCode: 'IE',
      countryConfig: accounts.countries.IE,
      account: { handle: 'cardapiofc.com' },
      secret: { appPassword: 'shared-app-pw' },
      thread: {
        posts: [{ kind: 'league', leagueSlug: 'mls', text: 'MLS @mlssoccer.com' }],
        taggedHandles: [{ handle: 'mlssoccer.com', entityType: 'league', slug: 'mls' }],
      },
      stateDir: tmpDir,
      state: sharedState,
      defaults: accounts.defaults,
      handleDidMap: didMap,
      fetchImpl: mockFetch,
      waitMs: 0,
    });

    const postRecords = calls.filter(
      (c) => c.url.includes('createRecord') && c.body?.collection === 'app.bsky.feed.post'
    );
    assert.deepEqual(postRecords[0].body.record.langs, ['en-GB', 'en']);
    assert.ok(postRecords[0].body.record.tags.includes('country:GB'));
    assert.deepEqual(postRecords[1].body.record.langs, ['en-IE', 'en']);
    assert.ok(postRecords[1].body.record.tags.includes('country:IE'));

    const followRecords = calls.filter(
      (c) => c.url.includes('createRecord') && c.body?.collection === 'app.bsky.graph.follow'
    );
    assert.equal(followRecords.length, 1, 'shared account must follow @mlssoccer.com only once across GB + IE');
  });

  it('10. serves Bluesky custom feed endpoints from Cloudflare Worker with country/tag filtering and pagination', async () => {
    const publisherDid = 'did:plc:cardapiofc';
    const env = {
      FEED_HOSTNAME: 'feeds.cardapiofc.com',
      PUBLISHER_DID: publisherDid,
      CACHE_TTL_SECONDS: '0',
    };

    const mockUpstream = async (url) => {
      assert.ok(url.includes('app.bsky.feed.getAuthorFeed'));
      return new Response(
        JSON.stringify({
          feed: [
            // Valid BR root post
            { post: { uri: `at://${publisherDid}/app.bsky.feed.post/br2`, author: { did: publisherDid }, record: { langs: ['pt-BR', 'pt'], tags: ['country:BR', 'edition:pt-br'] } } },
            // Repost (must be ignored)
            { reason: { $type: 'app.bsky.feed.defs#reasonRepost' }, post: { uri: `at://${publisherDid}/app.bsky.feed.post/rp1`, author: { did: publisherDid }, record: { tags: ['country:BR'] } } },
            // Reply post inside thread (must be ignored so only root posts show)
            { post: { uri: `at://${publisherDid}/app.bsky.feed.post/br-reply`, author: { did: publisherDid }, record: { reply: { root: {}, parent: {} }, tags: ['country:BR'] } } },
            // Valid GB root post
            { post: { uri: `at://${publisherDid}/app.bsky.feed.post/gb1`, author: { did: publisherDid }, record: { langs: ['en-GB', 'en'], tags: ['country:GB'] } } },
            // Older BR root post (for pagination)
            { post: { uri: `at://${publisherDid}/app.bsky.feed.post/br1`, author: { did: publisherDid }, record: { langs: ['pt-BR'], tags: ['country:BR'] } } },
            // Untagged fallback post matching ja lang
            { post: { uri: `at://${publisherDid}/app.bsky.feed.post/jp1`, author: { did: publisherDid }, record: { langs: ['ja'] } } },
          ],
        }),
        { status: 200 }
      );
    };

    const handler = createWorkerHandler(mockUpstream);

    const didRes = await handler(new Request('https://feeds.cardapiofc.com/.well-known/did.json'), env);
    assert.equal(didRes.status, 200);
    const didDoc = await didRes.json();
    assert.equal(didDoc.id, 'did:web:feeds.cardapiofc.com');
    assert.equal(didDoc.service[0].serviceEndpoint, 'https://feeds.cardapiofc.com');

    const descRes = await handler(
      new Request('https://feeds.cardapiofc.com/xrpc/app.bsky.feed.describeFeedGenerator'),
      env
    );
    assert.equal(descRes.status, 200);
    const descJson = await descRes.json();
    assert.equal(descJson.feeds.length, Object.keys(FEEDS).length);

    // BR feed with limit=1 + cursor pagination
    const page1Res = await handler(
      new Request(
        `https://feeds.cardapiofc.com/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(`at://${publisherDid}/app.bsky.feed.generator/cardapiofc-br`)}&limit=1`
      ),
      env
    );
    assert.equal(page1Res.status, 200);
    const page1 = await page1Res.json();
    assert.deepEqual(page1.feed, [{ post: `at://${publisherDid}/app.bsky.feed.post/br2` }]);
    assert.equal(page1.cursor, `at://${publisherDid}/app.bsky.feed.post/br2`);

    const page2Res = await handler(
      new Request(
        `https://feeds.cardapiofc.com/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(`at://${publisherDid}/app.bsky.feed.generator/cardapiofc-br`)}&limit=5&cursor=${encodeURIComponent(page1.cursor)}`
      ),
      env
    );
    const page2 = await page2Res.json();
    assert.deepEqual(page2.feed, [{ post: `at://${publisherDid}/app.bsky.feed.post/br1` }]);
    assert.equal(page2.cursor, undefined);

    // JP fallback via langs: ['ja']
    const jpRes = await handler(
      new Request(
        `https://feeds.cardapiofc.com/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(`at://${publisherDid}/app.bsky.feed.generator/cardapiofc-jp`)}`
      ),
      env
    );
    const jpData = await jpRes.json();
    assert.deepEqual(jpData.feed, [{ post: `at://${publisherDid}/app.bsky.feed.post/jp1` }]);

    // Unknown feed returns 400
    const badRes = await handler(
      new Request('https://feeds.cardapiofc.com/xrpc/app.bsky.feed.getFeedSkeleton?feed=invalid'),
      env
    );
    assert.equal(badRes.status, 400);
  });

  it('11. builds and publishes all 7 Bluesky feed generator records with AGENTS.md compliance', async () => {
    const plan = buildFeedRecords(accounts);
    assert.equal(plan.serviceDid, `did:web:${accounts.sharedAccounts.bluesky.feedHostname}`);
    assert.equal(plan.entries.length, 7);

    const forbidden = /(ad[- ]free|zero ads|no ads|sem an[úu]ncios|sem publicidade|sin anuncios|无广告|零广告|広告ゼロ|広告なし)/i;
    assert.equal(forbidden.test(JSON.stringify(plan)), false);

    const putCalls = [];
    const mockFetch = async (url, init) => {
      if (url.includes('createSession')) {
        return new Response(
          JSON.stringify({ did: 'did:plc:sharedcfc', handle: 'cardapiofc.com', accessJwt: 'jwt' }),
          { status: 200 }
        );
      }
      if (url.includes('uploadBlob')) {
        return new Response(JSON.stringify({ blob: { $type: 'blob', size: 100 } }), { status: 200 });
      }
      if (url.includes('putRecord')) {
        const body = JSON.parse(init.body);
        putCalls.push(body);
        return new Response(
          JSON.stringify({ uri: `at://did:plc:sharedcfc/app.bsky.feed.generator/${body.rkey}` }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const res = await publishFeeds({
      rootDir: ROOT_DIR,
      accounts,
      secrets: { shared: { bluesky: { appPassword: 'pw' } }, countries: {} },
      fetchImpl: mockFetch,
    });
    assert.equal(res.publisherDid, 'did:plc:sharedcfc');
    assert.equal(res.published.length, 7);
    assert.equal(putCalls.length, 7);
    assert.ok(putCalls[0].record.avatar);
    assert.equal(putCalls[0].record.did, `did:web:${accounts.sharedAccounts.bluesky.feedHostname}`);
  });

  it('12. formats flag/match emojis and locale-scoped Bluesky handles cleanly within platform limits', () => {
    assert.equal(countryCodeToFlag('DE'), '🇩🇪');
    assert.equal(countryCodeToFlag('BR'), '🇧🇷');
    assert.equal(countryCodeToFlag('XX'), '🏆');
    assert.equal(countryCodeToFlag(null), '🏆');

    const baseMatches = [
      {
        slug: 'toulouse-vs-psg',
        kickoffMs: Date.parse('2026-12-05T19:45:00Z'),
        localDate: '2026-12-05',
        localTime: '16:45',
        isNextDay: false,
        leagueSlug: 'ligue-1',
        homeSlug: 'toulouse',
        awaySlug: 'psg',
        channels: ['CazéTV'],
      },
    ];
    const leagues = {
      'ligue-1': { slug: 'ligue-1', names: { pt: 'Ligue 1', es: 'Ligue 1' }, country: { code: 'FR' }, popular: true },
    };
    const teams = {
      toulouse: { slug: 'toulouse', names: { pt: 'Toulouse', es: 'Toulouse FC' } },
      psg: { slug: 'psg', names: { pt: 'PSG', es: 'PSG' } },
    };

    const brThread = buildCountryThread({
      countryCode: 'BR',
      countryConfig: accounts.countries.BR,
      defaults: accounts.defaults,
      matches: baseMatches,
      leagues,
      teams,
      handles,
      i18n,
      platform: 'bluesky',
      baseUrl: accounts.baseUrl,
      localDate: '2026-12-05',
    });
    const brLeaguePost = brThread.posts.find((p) => p.kind === 'league');
    assert.ok(brLeaguePost.text.includes('🇫🇷 Ligue 1 (@ligue1por.bsky.social)'));
    assert.ok(brLeaguePost.text.includes('⏰ 16:45 Toulouse x @psg.fr'));
    assert.ok(brLeaguePost.text.includes('📺 CazéTV'));
    assert.ok(brLeaguePost.text.includes('📲 https://cardapiofc.com/pt-br/match/toulouse-vs-psg/'));

    const arThread = buildCountryThread({
      countryCode: 'AR',
      countryConfig: accounts.countries.AR,
      defaults: accounts.defaults,
      matches: baseMatches,
      leagues,
      teams,
      handles,
      i18n,
      platform: 'bluesky',
      baseUrl: accounts.baseUrl,
      localDate: '2026-12-05',
    });
    const arLeaguePost = arThread.posts.find((p) => p.kind === 'league');
    assert.ok(arLeaguePost.text.includes('🇫🇷 Ligue 1'));
    assert.ok(!arLeaguePost.text.includes('@ligue1por.bsky.social'), 'PT Ligue 1 handle must not tag in AR edition');
    assert.ok(arLeaguePost.text.includes('@psg.fr'));
  });

  it('13. supports shared @cardapiofc Threads account with per-country topic_tag and shared token refresh persistence', async () => {
    const resolved = resolvePlatformAccountAndSecret({
      accounts,
      secrets: {
        shared: { threads: { userId: '999', accessToken: 'tok-shared', expiresAt: '2026-12-06T00:00:00Z' } },
        countries: {},
      },
      countryCode: 'BR',
      platform: 'threads',
    });
    assert.equal(resolved.account.handle, 'cardapiofc');
    assert.equal(resolved.secret.userId, '999');

    assert.equal(sanitizeThreadsTopicTag('CardápioFC & Brasil.2026'), 'CardápioFC Brasil2026');
    for (const [cc, cfg] of Object.entries(accounts.countries)) {
      assert.ok(cfg.threadsTopicTag && cfg.threadsTopicTag.length <= 50, `${cc} missing valid threadsTopicTag`);
      assert.equal(/[.&]/.test(cfg.threadsTopicTag), false, `${cc} threadsTopicTag must not contain . or &`);
    }

    const tmpDir = makeTempDir();
    const secretsFile = path.join(tmpDir, 'secrets.json');
    fs.writeFileSync(
      secretsFile,
      JSON.stringify({
        shared: {
          threads: {
            userId: '999',
            accessToken: 'old-shared-token',
            expiresAt: new Date(Date.now() + 2 * 86400_000).toISOString(),
          },
        },
        countries: {},
      }),
      'utf8'
    );

    const containerBodies = [];
    let step = 0;
    const mockFetch = async (url, init) => {
      if (url.includes('refresh_access_token')) {
        return new Response(JSON.stringify({ access_token: 'new-shared-60d', expires_in: 5184000 }), { status: 200 });
      }
      if (url.endsWith('/threads')) {
        step++;
        containerBodies.push(new URLSearchParams(init.body));
        return new Response(JSON.stringify({ id: `c_${step}` }), { status: 200 });
      }
      if (url.endsWith('/threads_publish')) {
        return new Response(JSON.stringify({ id: `p_${step}` }), { status: 200 });
      }
      if (url.includes('fields=id,permalink')) {
        return new Response(JSON.stringify({ id: 'p_1', permalink: 'https://www.threads.net/@cardapiofc/post/XYZ' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const secretsLoaded = {
      filePath: secretsFile,
      fromEnv: false,
      secrets: JSON.parse(fs.readFileSync(secretsFile, 'utf8')),
    };

    const res = await publishThreadsThread({
      countryCode: 'BR',
      countryConfig: accounts.countries.BR,
      account: resolved.account,
      secret: { ...secretsLoaded.secrets.shared.threads },
      secretsLoaded,
      thread: {
        posts: [
          { kind: 'header', text: 'Header BR' },
          { kind: 'league', text: 'League BR' },
        ],
      },
      fetchImpl: mockFetch,
      waitMs: 0,
    });

    assert.equal(res.topicTag, 'CardapioFC Brasil');
    assert.equal(res.tokenRefreshed, true);
    assert.equal(containerBodies[0].get('topic_tag'), 'CardapioFC Brasil');
    assert.equal(containerBodies[1].get('topic_tag'), null, 'only root post should carry topic_tag');

    const persisted = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
    assert.equal(persisted.shared.threads.accessToken, 'new-shared-60d');
  });
});
