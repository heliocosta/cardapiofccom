import fs from 'node:fs';
import path from 'node:path';

/**
 * Unquotes a YAML scalar value, handling JSON-style escapes inside double quotes.
 * @param {string} raw
 * @returns {string}
 */
function parseYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

/**
 * Compiles a PCRE-flavored YAML regex string (with optional leading `(?i)`) into a JS RegExp.
 * @param {string} rawPattern
 * @returns {RegExp}
 */
export function compileYamlRegex(rawPattern) {
  let pattern = rawPattern;
  let flags = '';
  if (pattern.startsWith('(?i)')) {
    pattern = pattern.slice(4);
    flags = 'i';
  }
  return new RegExp(pattern, flags);
}

/**
 * Extracts denylist and normalization rules from data/cfc/broadcasters.yaml without external YAML deps.
 * @param {string} rootDir
 * @returns {{ denySlugs: Set<string>, denyNamePatterns: RegExp[], stripSuffixes: RegExp[] }}
 */
export function loadBroadcasterRules(rootDir) {
  const yamlPath = path.join(rootDir, 'data', 'cfc', 'broadcasters.yaml');
  const denySlugs = new Set();
  const denyNamePatterns = [];
  const stripSuffixes = [];

  if (!fs.existsSync(yamlPath)) {
    return { denySlugs, denyNamePatterns, stripSuffixes };
  }

  const lines = fs.readFileSync(yamlPath, 'utf8').split(/\r?\n/);
  let section = null;
  let subsection = null;

  for (const line of lines) {
    if (/^\s*(#|$)/.test(line)) {
      continue;
    }
    const topMatch = line.match(/^([a-zA-Z0-9_]+):\s*$/);
    if (topMatch) {
      section = topMatch[1];
      subsection = null;
      if (section === 'countries') {
        break;
      }
      continue;
    }
    const subMatch = line.match(/^  ([a-zA-Z0-9_]+):\s*$/);
    if (subMatch && section) {
      subsection = subMatch[1];
      continue;
    }
    const itemMatch = line.match(/^    -\s+(.+)$/);
    if (itemMatch && section && subsection) {
      const val = parseYamlScalar(itemMatch[1]);
      if (section === 'denylist' && subsection === 'slugs') {
        denySlugs.add(val.toLowerCase());
      } else if (section === 'denylist' && subsection === 'namePatterns') {
        denyNamePatterns.push(compileYamlRegex(val));
      } else if (section === 'normalization' && subsection === 'stripSuffixes') {
        stripSuffixes.push(compileYamlRegex(val));
      }
    }
  }

  return { denySlugs, denyNamePatterns, stripSuffixes };
}

/**
 * Applies broadcasters.yaml suffix stripping and whitespace normalization.
 * @param {string} name
 * @param {{ stripSuffixes: RegExp[] }} rules
 * @returns {string}
 */
export function normalizeChannelName(name, rules) {
  let out = String(name || '');
  for (const rx of rules?.stripSuffixes || []) {
    out = out.replace(rx, '');
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Checks whether a channel ID or name matches broadcasters.yaml denylist rules.
 * @param {string} id
 * @param {string} name
 * @param {{ denySlugs: Set<string>, denyNamePatterns: RegExp[], stripSuffixes: RegExp[] }} rules
 * @returns {boolean}
 */
export function isChannelDenied(id, name, rules) {
  const normId = String(id || '').trim().toLowerCase();
  if (!normId || rules?.denySlugs?.has(normId)) {
    return true;
  }
  const cleanName = normalizeChannelName(name, rules);
  if (!cleanName) {
    return true;
  }
  for (const rx of rules?.denyNamePatterns || []) {
    if (rx.test(cleanName)) {
      return true;
    }
  }
  return false;
}

/**
 * Reads webhookURL and webhookKey from env vars, falling back to data/cfc/settings.yaml.
 * @param {string} rootDir
 * @returns {{ webhookUrl: string, webhookKey: string }}
 */
export function resolveWebhookConfig(rootDir) {
  let webhookUrl = (process.env.CFC_WEBHOOK_URL || '').trim();
  let webhookKey = (process.env.HUGO_CFC_WEBHOOK_KEY || '').trim();
  if (webhookUrl && webhookKey) {
    return { webhookUrl, webhookKey };
  }

  const settingsPath = path.join(rootDir, 'data', 'cfc', 'settings.yaml');
  if (fs.existsSync(settingsPath)) {
    const lines = fs.readFileSync(settingsPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^(webhookURL|webhookKey):\s*(.+)$/);
      if (!m) {
        continue;
      }
      const val = parseYamlScalar(m[2]);
      if (m[1] === 'webhookURL' && !webhookUrl) {
        webhookUrl = val;
      } else if (m[1] === 'webhookKey' && !webhookKey) {
        webhookKey = val;
      }
    }
  }

  return { webhookUrl, webhookKey };
}

/**
 * Loads and normalizes the CardápioFC dataset from a local file, sample dir, or live Retool webhook.
 * @param {{ rootDir: string, sample?: boolean, payloadPath?: string, fetchImpl?: typeof fetch }} opts
 * @returns {Promise<object>}
 */
export async function loadDataset({
  rootDir,
  sample = false,
  payloadPath = '',
  fetchImpl = globalThis.fetch,
}) {
  let raw;
  if (payloadPath) {
    raw = JSON.parse(fs.readFileSync(path.resolve(payloadPath), 'utf8'));
  } else if (sample) {
    raw = loadSamplePayload(rootDir);
  } else {
    const { webhookUrl, webhookKey } = resolveWebhookConfig(rootDir);
    if (!webhookUrl || !webhookKey) {
      throw new Error(
        'Missing Retool webhook config (set CFC_WEBHOOK_URL & HUGO_CFC_WEBHOOK_KEY or configure data/cfc/settings.yaml)'
      );
    }
    const resp = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workflow-Api-Key': webhookKey,
        'User-Agent': 'CardapioFC-Social-Publisher/1.0',
      },
      body: '{}',
      signal: AbortSignal.timeout(25_000),
    });
    if (!resp.ok) {
      throw new Error(`Retool webhook HTTP ${resp.status} ${resp.statusText}`);
    }
    raw = await resp.json();
  }

  return normalizeDataset(raw);
}

function loadSamplePayload(rootDir) {
  const sampleDir = path.join(rootDir, 'assets', 'cfc-data', 'sample');
  const readJson = (file) => JSON.parse(fs.readFileSync(path.join(sampleDir, file), 'utf8'));

  const indexData = readJson('index.json');
  const leagues = readJson('leagues.json');
  const teams = readJson('teams.json');
  const matches = readJson('matches.json');
  const channels = {};

  const channelsDir = path.join(sampleDir, 'channels');
  if (fs.existsSync(channelsDir)) {
    for (const file of fs.readdirSync(channelsDir).sort()) {
      if (file.endsWith('.json')) {
        const cc = path.basename(file, '.json').toUpperCase();
        channels[cc] = JSON.parse(fs.readFileSync(path.join(channelsDir, file), 'utf8'));
      }
    }
  }

  return {
    schemaVersion: indexData.schemaVersion || '1.0.0',
    generatedAt: indexData.generatedAt || matches.generatedAt,
    leagues,
    teams,
    matches,
    channels,
  };
}

function normalizeDataset(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Dataset payload is empty or invalid');
  }

  const leagues = raw.leagues?.leagues || raw.leagues || {};
  const teams = raw.teams?.teams || raw.teams || {};
  const matchesMap = raw.matches?.matches || raw.matches || {};
  const rawOrder = Array.isArray(raw.matches?.order)
    ? raw.matches.order
    : Object.keys(matchesMap);

  const seen = new Set();
  const order = [];
  for (const slug of rawOrder) {
    if (typeof slug === 'string' && matchesMap[slug] && !seen.has(slug)) {
      seen.add(slug);
      order.push(slug);
    }
  }
  for (const slug of Object.keys(matchesMap)) {
    if (!seen.has(slug)) {
      seen.add(slug);
      order.push(slug);
    }
  }

  const channels = {};
  const rawChannels = raw.channels || {};
  for (const [key, val] of Object.entries(rawChannels)) {
    const cc = String(val?.country || key).toUpperCase();
    channels[cc] = val;
  }

  return {
    schemaVersion: raw.schemaVersion || '1.0.0',
    generatedAt: raw.generatedAt || null,
    leagues,
    teams,
    matches: matchesMap,
    order,
    channels,
  };
}
