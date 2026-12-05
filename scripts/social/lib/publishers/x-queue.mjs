import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../secrets.mjs';
import { loadState, recordRunStatus, saveState } from '../schedule.mjs';

export function getXQueueFilePath(stateDir, countryCode, localDate) {
  return path.join(stateDir, 'queue', `${countryCode}-${localDate}-x.json`);
}

/**
 * Stages a validated X thread payload in <stateDir>/queue/ for the /browser subagent.
 */
export function queueXThread({ countryCode, localDate, account, thread, stateDir }) {
  const queueFile = getXQueueFilePath(stateDir, countryCode, localDate);
  const payload = {
    countryCode,
    edition: thread.edition,
    localDate,
    expectedHandle: account.handle ? `@${account.handle.replace(/^@/, '')}` : '',
    matchCount: thread.matchCount,
    leagueCount: thread.leagueCount,
    queuedAt: new Date().toISOString(),
    posts: thread.posts.map((p, index) => ({
      index,
      kind: p.kind,
      leagueSlug: p.leagueSlug || null,
      text: p.text,
      weightedLength: p.length,
    })),
    taggedHandles: thread.taggedHandles,
  };
  writeJsonAtomic(queueFile, payload);
  return {
    countryCode,
    localDate,
    expectedHandle: payload.expectedHandle,
    queueFile,
    postCount: payload.posts.length,
  };
}

/**
 * Marks a queued X thread as published after /browser verification and cleans up the queue file.
 */
export function markXPublished({ stateDir, countryCode, localDate, url }) {
  const state = loadState(stateDir);
  const queueFile = getXQueueFilePath(stateDir, countryCode, localDate);
  recordRunStatus(state, countryCode, localDate, 'x', {
    status: 'published',
    rootUrl: url,
    publishedAt: new Date().toISOString(),
  });
  saveState(stateDir, state);
  if (fs.existsSync(queueFile)) {
    fs.unlinkSync(queueFile);
  }
  return { countryCode, localDate, status: 'published', rootUrl: url };
}

/**
 * Marks a queued X thread as failed/paused (leaving queue file intact for manual inspection/retry).
 */
export function markXFailed({ stateDir, countryCode, localDate, reason }) {
  const state = loadState(stateDir);
  recordRunStatus(state, countryCode, localDate, 'x', {
    status: 'failed',
    error: reason || 'Browser publishing paused or failed',
  });
  saveState(stateDir, state);
  return { countryCode, localDate, status: 'failed', error: reason };
}
