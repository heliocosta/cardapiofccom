#!/usr/bin/env node
/**
 * Syncs and appends known teams into data/cfc/teams-catalog.json so off-season
 * team pages without upcoming fixtures can be served by worker/index.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const CATALOG_PATH = path.join(ROOT_DIR, "data", "cfc", "teams-catalog.json");
const SETTINGS_PATH = path.join(ROOT_DIR, "data", "cfc", "settings.yaml");
const SAMPLE_TEAMS_PATH = path.join(ROOT_DIR, "assets", "cfc-data", "sample", "teams.json");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

const EDITION_LANG_MAP = [
  { dir: "", lang: "en" },
  { dir: "en-gb", lang: "en-gb" },
  { dir: "en-ie", lang: "en-ie" },
  { dir: "pt-br", lang: "pt" },
  { dir: "pt-pt", lang: "pt-pt" },
  { dir: "es-ar", lang: "es" },
  { dir: "en-us", lang: "en-us" },
  { dir: "zh-cn", lang: "zh-cn" },
  { dir: "ja", lang: "ja" },
];

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  nbsp: " ",
};

function decodeEntities(str) {
  return String(str || "").replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z0-9]+);/g, (m, code) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const cp = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    if (code.startsWith("#")) {
      const cp = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[code] ?? m;
  });
}

function buildEnglishCountryReverseMap() {
  const map = new Map();
  let dn = null;
  try {
    dn = new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return map;
  }
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (let i = 0; i < 26; i++) {
    for (let j = 0; j < 26; j++) {
      const code = letters[i] + letters[j];
      if (code === "XX" || code === "ZZ") continue;
      try {
        const name = dn.of(code);
        if (name && name !== code && !name.toLowerCase().includes("unknown")) {
          map.set(name.toLowerCase(), code);
        }
      } catch {
        // Ignore invalid region code
      }
    }
  }
  map.set("united kingdom", "GB");
  map.set("ireland", "IE");
  map.set("brazil", "BR");
  map.set("portugal", "PT");
  map.set("argentina", "AR");
  map.set("england", "GB");
  map.set("scotland", "GB");
  map.set("wales", "GB");
  return map;
}

const EN_COUNTRY_MAP = buildEnglishCountryReverseMap();

function normalizeCountryCode(raw) {
  if (!raw) return "";
  const val = typeof raw === "string" ? raw.trim() : String(raw.code || raw.name || "").trim();
  if (!val) return "";
  if (/^[A-Za-z]{2}$/.test(val)) {
    const up = val.toUpperCase();
    return up === "XX" || up === "ZZ" ? "" : up;
  }
  const mapped = EN_COUNTRY_MAP.get(val.toLowerCase());
  return mapped || "";
}

function normalizeCrestUrl(raw) {
  const val = String(raw || "").trim();
  return val.startsWith("https://") ? val : "";
}

function normalizeShortName(raw) {
  const val = String(raw || "").trim();
  return val && val.length <= 5 ? val : "";
}

function compactNames(namesObj) {
  const cleaned = {};
  if (namesObj && typeof namesObj === "object") {
    for (const [k, v] of Object.entries(namesObj)) {
      const lang = String(k || "").trim().toLowerCase();
      const name = String(v || "").trim();
      if (lang && name) {
        cleaned[lang] = name;
      }
    }
  }
  const base = cleaned.en || Object.values(cleaned)[0] || "";
  if (!base) return null;
  const out = { en: base };
  for (const k of Object.keys(cleaned).sort()) {
    if (k === "en") continue;
    if (cleaned[k] !== base) {
      out[k] = cleaned[k];
    }
  }
  return out;
}

function normalizeTeamEntry(raw, fallbackSlug = "") {
  if (!raw || typeof raw !== "object") return null;
  const rawNames = raw.n || raw.names || {};
  const names = compactNames(rawNames) || (fallbackSlug ? { en: fallbackSlug } : null);
  if (!names) return null;

  const entry = { n: names };
  const s = normalizeShortName(raw.s ?? raw.shortName ?? (raw.shortNames && raw.shortNames.en));
  if (s) entry.s = s;
  const c = normalizeCountryCode(raw.c ?? raw.country);
  if (c) entry.c = c;
  const i = normalizeCrestUrl(raw.i ?? raw.crest);
  if (i) entry.i = i;
  return entry;
}

function mergeCatalog(target, sourceObj) {
  if (!sourceObj || typeof sourceObj !== "object") return 0;
  let count = 0;
  for (const [rawSlug, rawTeam] of Object.entries(sourceObj)) {
    const slug = String(rawSlug || "").trim().toLowerCase();
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) continue;
    const incoming = normalizeTeamEntry(rawTeam, slug);
    if (!incoming) continue;

    const existing = target[slug];
    if (!existing) {
      target[slug] = incoming;
      count++;
      continue;
    }

    const mergedNames = compactNames({ ...(existing.n || {}), ...(incoming.n || {}) });
    const merged = { n: mergedNames || existing.n };
    const s = incoming.s || existing.s;
    const c = incoming.c || existing.c;
    const i = incoming.i || existing.i;
    if (s) merged.s = s;
    if (c) merged.c = c;
    if (i) merged.i = i;
    target[slug] = merged;
    count++;
  }
  return count;
}

function readJsonIfExists(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.warn(`Warning: failed to parse JSON at ${filePath}: ${err.message}`);
    return null;
  }
}

function readSettingsWebhook() {
  const values = {};
  if (fs.existsSync(SETTINGS_PATH)) {
    const raw = fs.readFileSync(SETTINGS_PATH, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^(webhookURL|webhookKey):\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/);
      if (m) {
        values[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
      }
    }
  }
  return {
    url: (process.env.CFC_WEBHOOK_URL || "").trim() || values.webhookURL || "",
    key: (process.env.HUGO_CFC_WEBHOOK_KEY || "").trim() || values.webhookKey || "",
  };
}

function extractTeamsFromPublic(publicDir) {
  const extracted = {};
  if (!fs.existsSync(publicDir)) return extracted;

  for (const { dir, lang } of EDITION_LANG_MAP) {
    const teamBaseDir = dir ? path.join(publicDir, dir, "team") : path.join(publicDir, "team");
    if (!fs.existsSync(teamBaseDir)) continue;

    for (const entry of fs.readdirSync(teamBaseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const slug = entry.name.toLowerCase();
      if (!/^[a-z0-9-]+$/.test(slug)) continue;
      const htmlPath = path.join(teamBaseDir, entry.name, "index.html");
      if (!fs.existsSync(htmlPath)) continue;

      const html = fs.readFileSync(htmlPath, "utf8");
      const headerMatch = html.match(/<header\b[^>]*cfc-entity-header[^>]*>[\s\S]*?<\/header>/i);
      if (!headerMatch) continue;
      const hdr = headerMatch[0];

      const titleMatch = hdr.match(/<h1\b[^>]*cfc-entity-header__title[^>]*>([\s\S]*?)<\/h1>/i);
      const name = titleMatch ? decodeEntities(titleMatch[1]).trim() : "";
      if (!name) continue;

      const crestMatch = hdr.match(/<img\b[^>]*cfc-team-crest__img[^>]*\bsrc=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
      const crest = crestMatch ? decodeEntities(crestMatch[1] || crestMatch[2] || crestMatch[3] || "").trim() : "";

      const initMatch = hdr.match(/<span\b[^>]*cfc-team-crest__initials[^>]*>([^<]+)<\/span>/i);
      const initials = initMatch ? decodeEntities(initMatch[1]).trim() : "";

      const metaMatch = hdr.match(/<p\b[^>]*cfc-entity-header__meta[^>]*>([^<]*)<\/p>/i);
      const metaText = metaMatch ? decodeEntities(metaMatch[1]).trim() : "";

      if (!extracted[slug]) {
        extracted[slug] = { n: {} };
      }
      extracted[slug].n[lang] = name;
      if (!extracted[slug].i && crest.startsWith("https://")) {
        extracted[slug].i = crest;
      }
      if (!extracted[slug].s && initials && initials.length <= 3) {
        extracted[slug].s = initials;
      }
      if (!extracted[slug].c && dir === "" && metaText) {
        const code = normalizeCountryCode(metaText);
        if (code) extracted[slug].c = code;
      }
    }
  }
  return extracted;
}

async function fetchWebhookTeams() {
  const { url, key } = readSettingsWebhook();
  if (!url || !key) {
    throw new Error("CFC_WEBHOOK_URL or HUGO_CFC_WEBHOOK_KEY is not configured");
  }
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Workflow-Api-Key": key,
      "User-Agent": "CardapioFC-Catalog-Sync/1.0",
    },
    body: "{}",
    signal: AbortSignal.timeout(30000),
  });
  if (!resp.ok) {
    throw new Error(`Webhook HTTP ${resp.status} ${resp.statusText}`);
  }
  const payload = await resp.json();
  return payload?.teams?.teams || payload?.teams || {};
}

function parseArgs(argv) {
  const opts = {
    cache: "",
    cacheOut: "",
    payload: (process.env.CFC_PAYLOAD_PATH || "").trim(),
    fromPublic: false,
    sample: false,
    softFail: false,
  };
  for (const arg of argv) {
    if (arg.startsWith("--cache=")) opts.cache = arg.slice("--cache=".length);
    else if (arg.startsWith("--cache-out=")) opts.cacheOut = arg.slice("--cache-out=".length);
    else if (arg.startsWith("--payload=")) opts.payload = arg.slice("--payload=".length);
    else if (arg === "--from-public") opts.fromPublic = true;
    else if (arg === "--sample") opts.sample = true;
    else if (arg === "--soft-fail") opts.softFail = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const catalog = {};

  const existing = readJsonIfExists(CATALOG_PATH);
  if (existing) mergeCatalog(catalog, existing);

  if (opts.cache) {
    const cached = readJsonIfExists(path.resolve(ROOT_DIR, opts.cache));
    if (cached) mergeCatalog(catalog, cached);
  }

  let mergedCount = 0;
  if (opts.fromPublic) {
    const pubTeams = extractTeamsFromPublic(PUBLIC_DIR);
    mergedCount = mergeCatalog(catalog, pubTeams);
    console.log(`Merged ${mergedCount} team(s) from public/.`);
  } else if (opts.sample) {
    const sampleData = readJsonIfExists(SAMPLE_TEAMS_PATH);
    const sampleTeams = sampleData?.teams || sampleData || {};
    mergedCount = mergeCatalog(catalog, sampleTeams);
    console.log(`Merged ${mergedCount} team(s) from sample dataset.`);
  } else if (opts.payload && fs.existsSync(opts.payload)) {
    const payload = readJsonIfExists(opts.payload);
    const payloadTeams = payload?.teams?.teams || payload?.teams || {};
    mergedCount = mergeCatalog(catalog, payloadTeams);
    console.log(`Merged ${mergedCount} team(s) from payload ${opts.payload}.`);
  } else {
    try {
      const liveTeams = await fetchWebhookTeams();
      mergedCount = mergeCatalog(catalog, liveTeams);
      console.log(`Merged ${mergedCount} team(s) from live webhook.`);
    } catch (err) {
      if (opts.softFail) {
        console.warn(`Warning: live team catalog sync skipped (${err.message})`);
      } else {
        throw err;
      }
    }
  }

  const sorted = {};
  for (const slug of Object.keys(catalog).sort()) {
    sorted[slug] = catalog[slug];
  }

  const json = JSON.stringify(sorted);
  fs.mkdirSync(path.dirname(CATALOG_PATH), { recursive: true });
  fs.writeFileSync(CATALOG_PATH, json, "utf8");

  if (opts.cacheOut) {
    const outPath = path.resolve(ROOT_DIR, opts.cacheOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json, "utf8");
  }

  console.log(`Wrote ${Object.keys(sorted).length} total team(s) to ${path.relative(ROOT_DIR, CATALOG_PATH)} (${(Buffer.byteLength(json) / 1024).toFixed(1)} KB).`);
}

main().catch((err) => {
  console.error(`Error syncing teams catalog: ${err.message}`);
  process.exit(1);
});
