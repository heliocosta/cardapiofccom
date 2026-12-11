import teamsCatalog from "../data/cfc/teams-catalog.json" with { type: "json" };

export const EDITION_LOCALE = {
  "": "en",
  "en-gb": "en-GB",
  "en-ie": "en-IE",
  "pt-br": "pt-BR",
  "pt-pt": "pt-PT",
  "es-ar": "es-AR",
  "en-us": "en-US",
  "zh-cn": "zh-CN",
  ja: "ja",
};

const EDITION_BASE_LANG = {
  "": "en",
  "en-gb": "en",
  "en-ie": "en",
  "en-us": "en",
  "pt-br": "pt",
  "pt-pt": "pt",
  "es-ar": "es",
  "zh-cn": "zh-cn",
  ja: "ja",
};

const TEAM_ROUTE_RE = /^\/(?:(en-gb|en-ie|pt-br|pt-pt|es-ar|en-us|zh-cn|ja)\/)?team\/([a-z0-9-]+)(\/)?$/i;

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function parseTeamRoute(pathname) {
  const m = String(pathname || "").match(TEAM_ROUTE_RE);
  if (!m) return null;
  return {
    edition: (m[1] || "").toLowerCase(),
    slug: m[2].toLowerCase(),
    hasTrailingSlash: Boolean(m[3]),
  };
}

function humanizeSlug(slug) {
  return String(slug || "")
    .split("-")
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function resolveTeamName(team, slug, edition) {
  const names = team && typeof team.n === "object" && team.n ? team.n : {};
  const ed = (edition || "").toLowerCase();
  const baseLang = EDITION_BASE_LANG[ed] || "en";
  const candidate =
    (ed && names[ed]) ||
    names[baseLang] ||
    names.en ||
    Object.values(names).find((v) => typeof v === "string" && v.trim()) ||
    "";
  return String(candidate).trim() || humanizeSlug(slug);
}

export function resolveCountryName(code, locale) {
  const clean = String(code || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(clean) || clean === "XX" || clean === "ZZ") {
    return "";
  }
  try {
    const dn = new Intl.DisplayNames([locale || "en"], { type: "region" });
    const resolved = dn.of(clean);
    if (resolved && resolved !== clean && !resolved.toLowerCase().includes("unknown")) {
      return resolved;
    }
  } catch {
    // Fall back to raw ISO code if Intl.DisplayNames is unavailable or rejects code
  }
  return clean;
}

export function computeInitials(name, shortName) {
  const cleanShort = String(shortName || "").trim();
  if (cleanShort && cleanShort.length <= 3) {
    return cleanShort.toUpperCase();
  }
  const cleanName = String(name || "").trim();
  const words = cleanName.split(/\s+/).filter(Boolean);
  let initials = "";
  if (words.length > 1) {
    initials = words[0].slice(0, 1) + words[1].slice(0, 1);
  } else if (cleanName.length > 1) {
    initials = cleanName.slice(0, 2);
  } else {
    initials = cleanName;
  }
  return initials.toUpperCase();
}

export function renderCrestHtml(name, shortName, crestUrl) {
  const initials = escapeHtml(computeInitials(name, shortName));
  const cleanSrc = typeof crestUrl === "string" && crestUrl.startsWith("https://") ? crestUrl : "";
  const hiddenAttr = cleanSrc ? " hidden" : "";
  const imgTag = cleanSrc
    ? `<img class="cfc-team-crest__img" src="${escapeHtml(cleanSrc)}" width="40" height="40" loading="eager" decoding="async" alt="${escapeHtml(name)}" onerror="this.hidden=true;this.previousElementSibling.hidden=false" />`
    : "";
  return `<span class="cfc-team-crest cfc-team-crest--md" aria-hidden="true"><span class="cfc-team-crest__initials"${hiddenAttr}>${initials}</span>${imgTag}</span>`;
}

export function renderFallbackHtml(shellHtml, { edition, slug, team }) {
  const ed = (edition || "").toLowerCase();
  const locale = EDITION_LOCALE[ed] || "en";
  const teamName = resolveTeamName(team, slug, ed);
  const escapedName = escapeHtml(teamName);
  const crestHtml = renderCrestHtml(teamName, team?.s, team?.i);
  const countryName = resolveCountryName(team?.c, locale);
  const countryHtml = countryName
    ? `<p class="cfc-entity-header__meta">${escapeHtml(countryName)}</p>`
    : "";

  return String(shellHtml || "")
    .replaceAll("/_team-fallback/", `/team/${slug}/`)
    .replaceAll("__CFC_TEAM_NAME__", escapedName)
    .replace("__CFC_TEAM_CREST__", crestHtml)
    .replace(
      /<p\b[^>]*data-cfc-slot=(?:"country"|country)[^>]*>__CFC_TEAM_COUNTRY__<\/p>/,
      countryHtml
    );
}

export async function handleTeamFallback(request, env, catalog = teamsCatalog) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return env.ASSETS.fetch(request);
  }

  const staticRes = await env.ASSETS.fetch(request);
  if (staticRes.status !== 404) {
    return staticRes;
  }

  const url = new URL(request.url);
  const route = parseTeamRoute(url.pathname);
  if (!route) {
    return staticRes;
  }

  const team = Object.hasOwn(catalog, route.slug) ? catalog[route.slug] : null;
  if (!team) {
    return staticRes;
  }

  if (!route.hasTrailingSlash) {
    return new Response(null, {
      status: 301,
      headers: {
        Location: `${url.origin}${url.pathname}/${url.search}`,
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  const prefix = route.edition ? `/${route.edition}` : "";
  const shellPath = `${prefix}/_team-fallback/`;
  const shellRes = await env.ASSETS.fetch(new Request(new URL(shellPath, url.origin), { method: "GET" }));
  if (!shellRes.ok) {
    console.error(
      JSON.stringify({
        event: "team_fallback_shell_missing",
        shellPath,
        status: shellRes.status,
      })
    );
    return staticRes;
  }

  const html = renderFallbackHtml(await shellRes.text(), {
    edition: route.edition,
    slug: route.slug,
    team,
  });

  const headers = new Headers(shellRes.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "public, max-age=0, must-revalidate");
  headers.set("x-robots-tag", "noindex, follow");
  headers.set("x-cfc-team-fallback", "1");
  headers.delete("content-length");
  headers.delete("etag");

  console.log(
    JSON.stringify({
      event: "team_fallback_served",
      edition: route.edition || "en",
      slug: route.slug,
    })
  );

  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers,
  });
}

export default {
  async fetch(request, env) {
    return handleTeamFallback(request, env);
  },
};
