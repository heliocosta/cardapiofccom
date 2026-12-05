# Daily Country Football TV Agenda Threads (Bluesky-First + Multi-Platform)

Operational and onboarding guide for CardápioFC's zero-cost, timezone-aware daily social thread automation across **7 regional editions** (`GB`, `IE`, `BR`, `PT`, `AR`, `US`, `JP`).

---

## Phase 1 (Recommended Starting Setup): Single Bluesky Account (`@cardapiofc.com`) + 7 Country Custom Feeds

On Bluesky, **1 single account** can post daily threads in all 7 languages at each country's `08:00` local time, tagged with exact BCP-47 `langs` (`pt-BR`, `en-GB`, `en-IE`, `pt-PT`, `es-AR`, `en-US`, `ja`) and AT Protocol `tags` (`country:BR`, `country:GB`, etc.). Followers in any country can pin their dedicated Custom Feed directly from `@cardapiofc.com`'s **Feeds** tab and see only their country's schedule.

### 1. Create Your Single Bluesky Account & Verify `@cardapiofc.com`

1. Sign up on `https://bsky.app` (start with any temporary handle like `cardapiofc.bsky.social`).
2. Set a compliant profile bio (per `AGENTS.md`, CardápioFC is free and ad-supported — **never** claim "ad-free" or "zero ads"):
   > *Daily live football on TV & streaming worldwide. Official broadcasters only, in your local time zone. App & web guide: https://cardapiofc.com*
3. Verify your custom domain handle **`@cardapiofc.com`**:
   - In Bluesky: **Settings → Account → Handle → I have my own domain** → enter `cardapiofc.com` → choose **DNS Panel** and copy the `_atproto` TXT value (`did=did:plc:...`).
   - In Cloudflare DNS for `cardapiofc.com`: add a **TXT** record named `_atproto` with that exact `did=did:plc:...` value, then click **Verify DNS Record** in Bluesky.
   - *(Save that `did:plc:...` value — you'll put it into `PUBLISHER_DID` below!)*
4. Generate **one** App Password:
   - In Bluesky: **Settings → Privacy and Security → App Passwords → Add App Password** (name it `CardapioFC Daily`).

### 2. Configure Local Secrets & Verify Login

```sh
cp ~/.gemini/config/sidecars/cardapiofc-daily-social/secrets.example.json \
   ~/.gemini/config/sidecars/cardapiofc-daily-social/secrets.json
chmod 600 ~/.gemini/config/sidecars/cardapiofc-daily-social/secrets.json
```

Put your single App Password in `secrets.json` under `shared.bluesky.appPassword`, then verify:

```sh
pnpm social:verify --platform bluesky
```

### 3. Deploy the Free Cloudflare Worker Custom Feeds (`cloudflare/bsky-feeds/`)

1. Edit [cloudflare/bsky-feeds/wrangler.jsonc](file:///Users/heliocosta/Documents/Sandbox/cardapiofccom/cloudflare/bsky-feeds/wrangler.jsonc) and set `PUBLISHER_DID` to your account's `did:plc:...` from Step 1.
   - If you want to serve on `feeds.cardapiofc.com`, uncomment `"routes": [{ "pattern": "feeds.cardapiofc.com", "custom_domain": true }]`.
   - Otherwise, deploy to `*.workers.dev` and pass `--host <your-worker>.workers.dev` in Step 4 (and update `sharedAccounts.bluesky.feedHostname` in `data/social/accounts.json`).
2. Deploy the Worker:
   ```sh
   npx wrangler deploy --config cloudflare/bsky-feeds/wrangler.jsonc
   ```
3. Verify it responds:
   ```sh
   curl -s https://feeds.cardapiofc.com/.well-known/did.json
   ```

### 4. Register All 7 Country Custom Feeds on `@cardapiofc.com`

Preview the 7 feed generator records:

```sh
pnpm social:bsky:feeds:dry-run
```

Publish/update all 7 feeds on `@cardapiofc.com` (creates `🇧🇷 CardápioFC Brasil`, `🇬🇧 CardápioFC UK`, `🇮🇪 CardápioFC Ireland`, `🇵🇹 CardápioFC Portugal`, `🇦🇷 CardápioFC Argentina`, `🇺🇸 CardápioFC USA`, `🇯🇵 CardápioFC 日本`):

```sh
pnpm social:bsky:feeds
```

*(If deploying to a `*.workers.dev` hostname instead of `feeds.cardapiofc.com`, pass `--host <your-worker>.workers.dev`.)*

### 5. Enable Countries & Turn On Automation

1. Preview generated threads before going live:
   ```sh
   pnpm social:dry-run --country BR --platform bluesky
   ```
2. Flip `platforms.bluesky.enabled: true` in [data/social/accounts.json](file:///Users/heliocosta/Documents/Sandbox/cardapiofccom/data/social/accounts.json) for each country you want active (e.g., `BR`, `GB`, `IE`, `PT`, `AR`).
3. Enable **`Daily CardápioFC Social Agenda Publisher`** in Antigravity's Automations dashboard (`sidecar://dashboard`).
   - **Optional Antigravity Cloud Automation (Remote Agents)**: Because Bluesky + Custom Feeds are 100% API-driven (no browser needed), you can run `--run --platform bluesky` 24/7 in a Remote Project by setting `SOCIAL_SECRETS_JSON` in your remote environment — solving overnight waves like Japan (`23:00 GMT` / `00:00 BST`) even when your Mac is asleep.

---

## Phase 2 (Optional Expansion): Threads (`@cardapiofc`) & X (Twitter)

When you are ready to expand beyond Bluesky, the same engine supports **Meta Threads (`https://www.threads.com/@cardapiofc`)** via its free official API and **X** via `/browser`:

- **Meta Threads (Single Account `@cardapiofc` + 7 Public Custom Feeds)**:
  1. Create 1 free Meta Developer App at [developers.facebook.com](https://developers.facebook.com/) → **Use Case: Access the Threads API** (`threads_basic`, `threads_content_publish`).
  2. Invite `@cardapiofc` under **App Roles → Threads Testers** and accept the invite inside `@cardapiofc`'s Threads settings (**Website Permissions → Tester Invites**).
  3. Generate a 60-day long-lived token + numeric `userId` and save them under `shared.threads` in `~/.gemini/config/sidecars/cardapiofc-daily-social/secrets.json` (the publisher auto-refreshes tokens whenever `< 14` days remain; run `pnpm social:verify --platform threads` to test).
  4. Each country thread automatically tags its root post with its branded `threadsTopicTag` (`CardapioFC UK`, `CardapioFC Ireland`, `CardapioFC Brasil`, `CardapioFC Portugal`, `CardapioFC Argentina`, `CardapioFC USA`, `CardapioFC Japan`) so you can create 7 **Public Custom Feeds** on `@cardapiofc`'s profile Feeds tab — no Cloudflare Worker needed.
  5. Flip `platforms.threads.enabled: true` in [data/social/accounts.json](file:///Users/heliocosta/Documents/Sandbox/cardapiofccom/data/social/accounts.json) for your active countries.
- **X (Twitter) via `/browser`**: Sign in to your X account(s) in Antigravity's built-in browser pane (`https://x.com` supports up to 10 accounts in its bottom-left switcher) and set `platforms.x.handle` + `enabled: true` in `data/social/accounts.json`.
- **Tagged Account Following**:
  - **Bluesky**: Automatic via `app.bsky.graph.follow` (deduplicated per account in `state.json`, capped at `maxPerRun: 10`).
  - **X & Threads**: New tagged handles are appended with clickable links to `~/.gemini/config/sidecars/cardapiofc-daily-social/follow-checklist.md` for quick manual follow.

---

## Schedule, Timezones & Maintaining Handles

- **Rolling 24h Window**: Each country triggers at `08:00` local time (`Asia/Tokyo`, `Europe/London`, `Europe/Dublin`, `Europe/Lisbon`, `America/Sao_Paulo`, `America/Argentina/Buenos_Aires`, `America/New_York`) and covers `08:00` today through `07:59` tomorrow (`(+1)` / `翌` for overnight kickoffs).
- **Japan Catch-Up Window**: `JP` uses `catchUpEndHourLocal: 18` (`09:00 GMT` / `10:00 BST`) so waking your Mac in the morning still posts Japan locally. Optional macOS wake schedule: `sudo pmset repeat wakeorpoweron MTWRFSU 23:02:00`.
- **Adding/Updating Club & League Handles**: Edit [data/social/handles.json](file:///Users/heliocosta/Documents/Sandbox/cardapiofccom/data/social/handles.json) (keyed by Data Contract v1 `slug` with `x`, `threads`, `bluesky` handles). Unmapped teams/leagues fall back cleanly to their localized names.
