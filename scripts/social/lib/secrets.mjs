import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_STATE_DIR = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'sidecars',
  'cardapiofc-daily-social'
);

/**
 * Resolves the runtime state directory (outside git by default).
 * @param {string} [overrideDir]
 * @returns {string}
 */
export function resolveStateDir(overrideDir) {
  return path.resolve(
    overrideDir || process.env.CFC_SOCIAL_STATE_DIR || DEFAULT_STATE_DIR
  );
}

/**
 * Ensures a directory exists with private permissions where supported.
 * @param {string} dirPath
 */
export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

/**
 * Atomically writes JSON to disk by staging in a sibling temp file first.
 * @param {string} filePath
 * @param {unknown} data
 * @param {number} [mode]
 */
export function writeJsonAtomic(filePath, data, mode) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmpPath, payload, mode ? { encoding: 'utf8', mode } : 'utf8');
  if (mode) {
    fs.chmodSync(tmpPath, mode);
  }
  fs.renameSync(tmpPath, filePath);
}

/**
 * Loads credentials from SOCIAL_SECRETS_JSON env var (cloud-portable) or <stateDir>/secrets.json.
 * @param {string} stateDir
 * @returns {{ secrets: { countries: Record<string, any> }, fromEnv: boolean, filePath: string }}
 */
export function loadSecrets(stateDir) {
  const filePath = path.join(stateDir, 'secrets.json');
  const envRaw = (process.env.SOCIAL_SECRETS_JSON || '').trim();
  if (envRaw) {
    const parsed = JSON.parse(envRaw);
    return {
      secrets: normalizeSecretsShape(parsed),
      fromEnv: true,
      filePath,
    };
  }

  if (!fs.existsSync(filePath)) {
    return {
      secrets: normalizeSecretsShape({}),
      fromEnv: false,
      filePath,
    };
  }

  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return {
    secrets: normalizeSecretsShape(parsed),
    fromEnv: false,
    filePath,
  };
}

/**
 * Persists secrets to <stateDir>/secrets.json with mode 0600 (no-op when loaded from env var).
 * @param {{ secrets: object, fromEnv: boolean, filePath: string }} loaded
 */
export function saveSecrets(loaded) {
  if (!loaded || loaded.fromEnv) {
    return false;
  }
  writeJsonAtomic(loaded.filePath, loaded.secrets, 0o600);
  return true;
}

/**
 * Resolves account and secret configuration for a (countryCode, platform) pair,
 * inheriting sharedAccounts / secrets.shared when per-country values are empty.
 */
export function resolvePlatformAccountAndSecret({ accounts, secrets, countryCode, platform }) {
  const sharedAccount = accounts?.sharedAccounts?.[platform] || {};
  const countryAccount = accounts?.countries?.[countryCode]?.platforms?.[platform] || {};
  const mergedAccount = { ...sharedAccount };
  for (const [k, v] of Object.entries(countryAccount)) {
    if (v !== '' && v !== undefined && v !== null) {
      mergedAccount[k] = v;
    }
  }
  if (mergedAccount.enabled === undefined) {
    mergedAccount.enabled = false;
  }

  const sharedSecret = secrets?.shared?.[platform] || {};
  const countrySecret = secrets?.countries?.[countryCode]?.[platform] || {};
  const mergedSecret = { ...sharedSecret };
  for (const [k, v] of Object.entries(countrySecret)) {
    if (v !== '' && v !== undefined && v !== null) {
      mergedSecret[k] = v;
    }
  }

  return { account: mergedAccount, secret: mergedSecret };
}

function normalizeSecretsShape(obj) {
  if (!obj || typeof obj !== 'object') {
    return { shared: { bluesky: {}, threads: {} }, countries: {} };
  }
  return {
    ...obj,
    shared: {
      bluesky: {},
      threads: {},
      ...(obj.shared || {}),
    },
    countries: obj.countries && typeof obj.countries === 'object' ? obj.countries : {},
  };
}
