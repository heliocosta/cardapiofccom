import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { handleTeamFallback, renderFallbackHtml } from "../worker/index.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

const TEST_CATALOG = {
  santos: {
    n: { en: "Santos" },
    s: "SAN",
    c: "BR",
    i: "https://cardapiofc.retool.com/api/file/e8e5c32e-e6f9-4797-aeca-672784946155",
  },
  "xss-club": {
    n: { en: '<script>alert("xss")</script> & FC' },
    s: "XS",
    i: "https://example.com/crest.png",
  },
  "no-country": {
    n: { en: "No Country FC" },
  },
};

function makeAssetsEnv({ existingPaths = new Map(), shellOverrides = new Map() } = {}) {
  return {
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        if (existingPaths.has(url.pathname)) {
          const hit = existingPaths.get(url.pathname);
          return new Response(hit.body ?? "<html>existing</html>", {
            status: hit.status ?? 200,
            headers: { "content-type": "text/html; charset=utf-8", ...(hit.headers || {}) },
          });
        }
        if (shellOverrides.has(url.pathname)) {
          return new Response(shellOverrides.get(url.pathname), {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8", etag: '"shell-etag"' },
          });
        }
        if (url.pathname.endsWith("/_team-fallback/")) {
          const diskPath = path.join(PUBLIC_DIR, url.pathname.replace(/^\//, ""), "index.html");
          if (fs.existsSync(diskPath)) {
            return new Response(fs.readFileSync(diskPath, "utf8"), {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8", etag: '"disk-etag"' },
            });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    },
  };
}

test("1. Existing static team page passes through untouched", async () => {
  const env = makeAssetsEnv({
    existingPaths: new Map([
      ["/pt-br/team/flamengo/", { body: "<html><body>Flamengo live</body></html>", status: 200 }],
    ]),
  });
  const res = await handleTeamFallback(new Request("https://cardapiofc.com/pt-br/team/flamengo/"), env, TEST_CATALOG);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cfc-team-fallback"), null);
  assert.match(await res.text(), /Flamengo live/);
});

test("2. Missing known team /pt-br/team/santos/ returns HTTP 200 noindex using real Hugo shell", async () => {
  const ptShellPath = path.join(PUBLIC_DIR, "pt-br", "_team-fallback", "index.html");
  assert.ok(fs.existsSync(ptShellPath), "public/pt-br/_team-fallback/index.html must exist (run pnpm build first)");

  const env = makeAssetsEnv();
  const res = await handleTeamFallback(new Request("https://cardapiofc.com/pt-br/team/santos/"), env, TEST_CATALOG);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cfc-team-fallback"), "1");
  assert.equal(res.headers.get("x-robots-tag"), "noindex, follow");

  const html = await res.text();
  assert.match(html, /<meta\b[^>]*name=(?:"robots"|robots)[^>]*content="noindex, follow"/i);
  assert.ok(html.includes("Santos"), "Should include team name Santos");
  assert.ok(html.includes("Brasil"), "Should include localized Portuguese country Brasil");
  assert.ok(html.includes("Nenhum jogo agendado nos próximos 7 dias."), "Should include 7-day empty message");
  assert.ok(!html.includes("__CFC_TEAM_"), "Should not leave unresolved __CFC_TEAM_*__ tokens");
  assert.ok(html.includes("https://cardapiofc.com/pt-br/team/santos/"), "Should rewrite shell URL to canonical team URL");
  assert.ok(!html.includes("/pt-br/_team-fallback/"), "Should not leak _team-fallback URL in og:url");
});

test("3. Missing known team Global /team/santos/ returns HTTP 200 with English copy & Brazil", async () => {
  const enShellPath = path.join(PUBLIC_DIR, "_team-fallback", "index.html");
  assert.ok(fs.existsSync(enShellPath), "public/_team-fallback/index.html must exist (run pnpm build first)");

  const env = makeAssetsEnv();
  const res = await handleTeamFallback(new Request("https://cardapiofc.com/team/santos/"), env, TEST_CATALOG);
  assert.equal(res.status, 200);

  const html = await res.text();
  assert.ok(html.includes("No upcoming matches scheduled in the next 7 days."));
  assert.ok(html.includes("Brazil"));
  assert.ok(!html.includes("__CFC_TEAM_"));
});

test("4. Missing trailing slash on known team /pt-br/team/santos?foo=1 returns 301 redirect", async () => {
  const env = makeAssetsEnv();
  const res = await handleTeamFallback(
    new Request("https://cardapiofc.com/pt-br/team/santos?foo=1"),
    env,
    TEST_CATALOG
  );
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "https://cardapiofc.com/pt-br/team/santos/?foo=1");
});

test("5. Unknown team /pt-br/team/not-a-real-team-xyz/ passes through 404", async () => {
  const env = makeAssetsEnv();
  const res = await handleTeamFallback(
    new Request("https://cardapiofc.com/pt-br/team/not-a-real-team-xyz/"),
    env,
    TEST_CATALOG
  );
  assert.equal(res.status, 404);
});

test("6. Multi-segment path /pt-br/team/santos/extra/ passes through 404", async () => {
  const env = makeAssetsEnv();
  const res = await handleTeamFallback(
    new Request("https://cardapiofc.com/pt-br/team/santos/extra/"),
    env,
    TEST_CATALOG
  );
  assert.equal(res.status, 404);
});

test("7. HEAD request on /pt-br/team/santos/ returns HTTP 200 with empty body and fallback header", async () => {
  const env = makeAssetsEnv();
  const res = await handleTeamFallback(
    new Request("https://cardapiofc.com/pt-br/team/santos/", { method: "HEAD" }),
    env,
    TEST_CATALOG
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-cfc-team-fallback"), "1");
  assert.equal(await res.text(), "");
});

test("8. Non-GET/HEAD (POST) delegates directly to env.ASSETS.fetch", async () => {
  let fetchedMethod = null;
  const env = {
    ASSETS: {
      async fetch(req) {
        fetchedMethod = req.method;
        return new Response("Method Not Allowed", { status: 405 });
      },
    },
  };
  const res = await handleTeamFallback(
    new Request("https://cardapiofc.com/pt-br/team/santos/", { method: "POST" }),
    env,
    TEST_CATALOG
  );
  assert.equal(fetchedMethod, "POST");
  assert.equal(res.status, 405);
});

test("9. XSS / HTML escaping escapes dangerous characters in team name", () => {
  const syntheticShell =
    '<html><head><meta property="og:url" content="https://cardapiofc.com/_team-fallback/"></head><body><span data-cfc-slot="crest">__CFC_TEAM_CREST__</span><h1>__CFC_TEAM_NAME__</h1><p class="cfc-entity-header__meta" data-cfc-slot="country">__CFC_TEAM_COUNTRY__</p></body></html>';
  const html = renderFallbackHtml(syntheticShell, {
    edition: "",
    slug: "xss-club",
    team: TEST_CATALOG["xss-club"],
  });
  assert.ok(!html.includes('<script>alert("xss")</script>'), "Raw script tag must not be emitted");
  assert.ok(html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; FC"));
});

test("10. Minified HTML country slot is removed cleanly when team has no country code", () => {
  const minifiedShell =
    '<header class=cfc-entity-header><span class=cfc-entity-header__logo data-cfc-slot=crest>__CFC_TEAM_CREST__</span><div><h1 class=cfc-entity-header__title>__CFC_TEAM_NAME__</h1><p class=cfc-entity-header__meta data-cfc-slot=country>__CFC_TEAM_COUNTRY__</p></div></header>';
  const html = renderFallbackHtml(minifiedShell, {
    edition: "pt-br",
    slug: "no-country",
    team: TEST_CATALOG["no-country"],
  });
  assert.ok(html.includes("No Country FC"));
  assert.ok(!html.includes("__CFC_TEAM_COUNTRY__"));
  assert.ok(!html.includes("cfc-entity-header__meta"));
});
