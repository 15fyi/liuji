import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createPwaApi } from '../pwa/pwa-api.js';
import { createMemoryStore } from '../pwa/pwa-store.js';
import { addDaysISO } from '../lib/scheduler.mjs';
import { normalizeVocabulary } from '../lib/progress.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const vocab = normalizeVocabulary(
  JSON.parse(await readFile(`${root}/data/vocab.builtin.json`, 'utf8')),
);
const today = '2026-12-18';
const now = () => new Date('2026-12-18T10:00:00.000Z');

function makePwa() {
  const progress = {
    version: 3,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    config: { dailyTarget: 2, goodFallbackDays: 0, speech: true },
    words: {},
    sessions: [],
    activeSession: null,
    dailyStats: {},
  };
  const store = createMemoryStore({ vocab, progress, builtin: vocab });
  const pwa = createPwaApi({ store, vocab, progress, todayFn: () => today, nowFn: now });
  return { pwa, store };
}

function dueState(date) {
  return {
    nextReview: date,
    lastGrade: null,
    lastReviewDate: null,
    firstNonGoodDate: null,
    firstNonGoodGrade: null,
    reviewCount: 0,
    history: [],
    updatedAt: null,
  };
}

test('PWA：全新进度、6662 词与本地状态', async () => {
  const { pwa } = makePwa();
  const state = await pwa.api('/api/state');
  assert.equal(state.vocab.count, 6662);
  assert.equal(state.vocab.levels.CET4, 2671);
  assert.equal(Object.keys(state.progress?.words || {}).length, 0);
  assert.equal(state.plan.dailyTarget, 2);
  assert.equal(Object.keys(pwa.getState().progress.words).length, 0);
});

test('PWA：每日固定词量、到期优先、动态队列与首非良好排期', async () => {
  const { pwa } = makePwa();
  const progress = pwa.getState().progress;
  const [a, b] = vocab.words.slice(0, 2).map((word) => word.id);
  progress.words[a] = dueState(today);
  progress.words[b] = dueState(today);
  progress.config.dailyTarget = 2;

  const start = await pwa.api('/api/session/start', { method: 'POST', body: { mode: 'daily' } });
  assert.equal(start.created, true);
  assert.equal(start.session.remaining, 2);
  assert.equal(start.queue.plannedDue, 2);
  assert.equal(start.queue.plannedNew, 0);

  const first = start.session.currentWordId;
  const second = first === a ? b : a;
  const again = await pwa.api('/api/session/grade', {
    method: 'POST',
    body: { sessionId: start.session.id, wordId: first, grade: 'again', elapsedMs: 1000 },
  });
  assert.equal(again.session.remaining, 2);
  assert.equal(again.nextReview, addDaysISO(today, 1));

  const good = await pwa.api('/api/session/grade', {
    method: 'POST',
    body: { sessionId: start.session.id, wordId: second, grade: 'good', elapsedMs: 2000 },
  });
  assert.equal(good.session.currentWordId, first);
  assert.equal(good.session.remaining, 1);

  const last = await pwa.api('/api/session/grade', {
    method: 'POST',
    body: { sessionId: start.session.id, wordId: first, grade: 'good', elapsedMs: 3000 },
  });
  assert.equal(last.archived, true);
  assert.equal(last.session.phase, 'finished');
  assert.equal(last.session.summary.finalCounts.good, 2);
  assert.equal(last.session.summary.records.find((record) => record.id === first).attempts, 2);
  assert.equal(progress.words[first].nextReview, addDaysISO(today, 1));
  assert.equal(progress.words[second].nextReview, null);
  assert.equal(progress.dailyStats[today].studyMs, 6000);
  assert.deepEqual(progress.dailyStats[today].firstGrades, { good: 1, fuzzy: 0, again: 1 });
  assert.equal(progress.activeSession, null);

  const state = await pwa.api('/api/state');
  assert.equal(state.todayCompleted, true);
  assert.equal(state.plan.due, 0);
});

test('PWA：导出、清空、恢复与配置保留', async () => {
  const { pwa } = makePwa();
  const progress = pwa.getState().progress;
  const wordId = vocab.words[0].id;
  progress.words[wordId] = dueState(today);
  progress.config.dailyTarget = 2;
  await pwa.api('/api/session/start', { method: 'POST', body: {} });
  const current = (await pwa.api('/api/state')).session.currentWordId;
  await pwa.api('/api/session/grade', {
    method: 'POST',
    body: { wordId: current, grade: 'again', elapsedMs: 500 },
  });

  const exported = await pwa.api('/api/export');
  assert.equal(exported.ok, true);
  assert.match(exported.filename, /cet-vocab-progress-2026-12-18\.json/);
  const backup = JSON.parse(exported.content);
  assert.equal(backup.app, 'cet-vocab-review');
  assert.ok(Object.keys(backup.progress.words).length > 0);

  const reset = await pwa.api('/api/reset', { method: 'POST', body: { confirm: 'RESET' } });
  assert.equal(Object.keys(reset.state.plan ? pwa.getState().progress.words : {}).length, 0);
  assert.equal(pwa.getState().progress.config.dailyTarget, 2);

  const restored = await pwa.api('/api/restore', {
    method: 'POST',
    body: { progress: backup.progress },
  });
  assert.ok(restored.state);
  assert.equal(pwa.getState().progress.words[current].lastGrade, 'again');
});

test('PWA：导入自定义词库、恢复内置词库与配置更新', async () => {
  const { pwa } = makePwa();
  const imported = await pwa.api('/api/import', {
    method: 'POST',
    body: {
      content: JSON.stringify([{ word: 'ozone layer', meaning: '臭氧层', example: 'The ozone layer is thinning.' }]),
      filename: 'custom.json',
      mode: 'merge',
    },
  });
  assert.equal(imported.total, 6663);
  assert.equal(imported.added, 1);
  assert.equal((await pwa.api('/api/state')).vocab.count, 6663);

  const config = await pwa.api('/api/config', {
    method: 'POST',
    body: { dailyTarget: 7, speech: false },
  });
  assert.equal(config.config.dailyTarget, 7);
  assert.equal(config.stats.dailyTarget, 7);

  const builtin = await pwa.api('/api/import/builtin', { method: 'POST', body: {} });
  assert.equal(builtin.total, 6662);
  assert.equal((await pwa.api('/api/state')).vocab.count, 6662);
});

test('PWA：manifest 与图标声明满足安装要求', async () => {
  const manifest = JSON.parse(await readFile(`${root}/pwa/manifest.webmanifest`, 'utf8'));
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, './');
  assert.ok(manifest.icons.some((icon) => icon.sizes === '192x192'));
  assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable'));
  const sw = await readFile(`${root}/pwa/sw.template.js`, 'utf8');
  assert.match(sw, /__CACHE_NAME__/);
  assert.match(sw, /caches\.open/);
});
