import test from 'node:test';
import assert from 'node:assert/strict';

import {
  addDaysISO,
  applyGrade,
  buildQueue,
  buildSummary,
  computeStats,
  createSession,
  gradeCurrent,
  localDateISO,
  normalizeConfig,
  publicSession,
  abandonSession,
  uniqueSessionWordIds,
} from '../lib/scheduler.mjs';

const DATE = '2026-11-28';
const CFG = normalizeConfig({
  goodFallbackDays: 0,
  dailyTarget: 3,
  speech: true,
});

function makeVocab(entries = [['alpha', '第一个'], ['bravo', '第二个'], ['charlie', '第三个'], ['delta', '第四个'], ['echo', '第五个']]) {
  return {
    words: entries.map(([word, meaning], index) => ({
      id: word,
      word,
      meaning,
      level: 'CET4',
      example: null,
      order: index,
    })),
  };
}

function baseProgress() {
  return {
    version: 3,
    config: { ...CFG },
    words: {},
    sessions: [],
    activeSession: null,
    dailyStats: {},
  };
}

function grade(session, progress, vocab, wordId, value, date = DATE) {
  return gradeCurrent({
    session,
    progress,
    vocab,
    wordId,
    grade: value,
    date,
    config: CFG,
  });
}

test('日期工具使用本地日期并正确跨月', () => {
  assert.equal(addDaysISO('2026-11-28', 1), '2026-11-29');
  assert.equal(addDaysISO('2026-11-30', 1), '2026-12-01');
  assert.equal(addDaysISO('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysISO('2026-03-01', -1), '2026-02-28');
  assert.equal(localDateISO(new Date(2026, 10, 28, 23, 59)), '2026-11-28');
});

test('不会：排到今天 +1', () => {
  const result = applyGrade(null, 'again', { date: DATE, config: CFG });
  assert.equal(result.nextReview, '2026-11-29');
  assert.equal(result.state.firstNonGoodGrade, 'again');
  assert.equal(result.state.firstNonGoodDate, DATE);
  assert.equal(result.retained, false);
  assert.equal(result.scheduled, 'again');
});

test('模棱两可：排到今天 +3', () => {
  const result = applyGrade(null, 'fuzzy', { date: DATE, config: CFG });
  assert.equal(result.nextReview, '2026-12-01');
  assert.equal(result.state.firstNonGoodGrade, 'fuzzy');
});

test('首次良好：默认不排期', () => {
  const result = applyGrade(null, 'good', { date: DATE, config: CFG });
  assert.equal(result.nextReview, null);
  assert.equal(result.state.nextReview, null);
  assert.equal(result.scheduled, 'good-none');
});

test('首次良好且开启远期兜底：按配置排期', () => {
  const cfg = normalizeConfig({ ...CFG, goodFallbackDays: 180 });
  const result = applyGrade(null, 'good', { date: DATE, config: cfg });
  assert.equal(result.nextReview, addDaysISO(DATE, 180));
  assert.equal(result.scheduled, 'good-fallback');
});

test('当天先不会、后良好：保留 +1 的日期', () => {
  const first = applyGrade(null, 'again', { date: DATE, config: CFG });
  const second = applyGrade(first.state, 'good', { date: DATE, config: CFG });
  assert.equal(second.nextReview, '2026-11-29');
  assert.equal(second.retained, true);
  assert.equal(second.state.lastGrade, 'good');
  assert.equal(second.state.firstNonGoodGrade, 'again');
});

test('当天先模棱两可、后不会：仍保留 +3，不改成 +1', () => {
  const first = applyGrade(null, 'fuzzy', { date: DATE, config: CFG });
  const second = applyGrade(first.state, 'again', { date: DATE, config: CFG });
  assert.equal(second.nextReview, '2026-12-01');
  assert.equal(second.retained, false);
  assert.equal(second.dateKept, true);
  assert.equal(second.state.firstNonGoodGrade, 'fuzzy');
});

test('当天先良好、后不会：第一次非良好重新设置日期', () => {
  const first = applyGrade(null, 'good', { date: DATE, config: CFG });
  assert.equal(first.nextReview, null);
  const second = applyGrade(first.state, 'again', { date: DATE, config: CFG });
  assert.equal(second.nextReview, '2026-11-29');
  assert.equal(second.state.firstNonGoodGrade, 'again');
});

test('跨天会重置“当天首次非良好”', () => {
  const first = applyGrade(null, 'fuzzy', { date: DATE, config: CFG });
  const nextDay = applyGrade(first.state, 'again', {
    date: '2026-11-29',
    config: CFG,
  });
  assert.equal(nextDay.nextReview, '2026-11-30');
  assert.equal(nextDay.state.firstNonGoodDate, '2026-11-29');
  assert.equal(nextDay.state.firstNonGoodGrade, 'again');
});

test('历史最多保留 50 条', () => {
  let state = null;
  for (let i = 0; i < 60; i += 1) {
    state = applyGrade(state, i % 2 ? 'good' : 'fuzzy', {
      date: DATE,
      config: CFG,
      at: new Date(2026, 10, 28, 8, i).toISOString(),
    }).state;
  }
  assert.equal(state.history.length, 50);
  assert.equal(state.reviewCount, 60);
});

test('buildQueue：先排到期词，总词量固定，超额顺延', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  progress.words.alpha = applyGrade(null, 'again', { date: DATE, config: CFG }).state;
  progress.words.bravo = applyGrade(null, 'fuzzy', { date: DATE, config: CFG }).state;
  progress.words.charlie = applyGrade(null, 'fuzzy', { date: DATE, config: CFG }).state;
  progress.words.delta = applyGrade(null, 'again', { date: DATE, config: CFG }).state;
  const cfg = normalizeConfig({ ...CFG, dailyTarget: 3 });
  const queue = buildQueue({ vocab, progress, date: '2026-12-02', config: cfg });
  assert.equal(queue.dueTotal, 4);
  assert.equal(queue.dueDeferred, 1);
  assert.equal(queue.queue.length, 3);
  assert.equal(queue.plannedDue, 3);
  assert.equal(queue.plannedNew, 0);
  assert.equal(queue.dailyTarget, 3);
});

test('buildQueue：到期不足时用新词补齐总词量', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  progress.words.alpha = applyGrade(null, 'again', { date: DATE, config: CFG }).state;
  const cfg = normalizeConfig({ ...CFG, dailyTarget: 3 });
  const queue = buildQueue({ vocab, progress, date: '2026-11-29', config: cfg });
  assert.equal(queue.dueTotal, 1);
  assert.equal(queue.queue.length, 3);
  assert.equal(queue.plannedDue, 1);
  assert.equal(queue.plannedNew, 2);
  assert.equal(queue.queue.filter((id) => id === 'alpha').length, 1);
});

test('buildQueue：新词按词频加权随机，而不是严格排序', () => {
  const vocab = makeVocab();
  vocab.words[0].frequency = { total: 200 };
  vocab.words[1].frequency = { total: 50 };
  vocab.words[2].frequency = { total: 10 };
  vocab.words[3].frequency = { total: 1 };
  vocab.words[4].frequency = { total: 0 };
  const progress = baseProgress();
  const lowRandom = buildQueue({
    vocab,
    progress,
    date: DATE,
    config: normalizeConfig({ ...CFG, dailyTarget: 2 }),
    random: () => 0.99,
  });
  assert.deepEqual(lowRandom.queue.slice(0, 2), ['alpha', 'bravo']);
  const highRandom = buildQueue({
    vocab,
    progress,
    date: DATE,
    config: normalizeConfig({ ...CFG, dailyTarget: 3 }),
    random: () => 0.99,
  });
  assert.equal(highRandom.queue[0], 'alpha');
  assert.equal(highRandom.queue.length, 3);
});

test('normalizeConfig：旧版 newPerDay 迁移为 dailyTarget', () => {
  const cfg = normalizeConfig({ newPerDay: 25, dailyLimit: 80 });
  assert.equal(cfg.dailyTarget, 25);
  assert.equal('newPerDay' in cfg, false);
  assert.equal('dailyLimit' in cfg, false);
});

test('gradeCurrent：按天记录首次评级和有效学习时长', () => {
  const vocab = makeVocab([['alpha', '第一个']]);
  const progress = baseProgress();
  const session = createSession({ queue: ['alpha'], date: DATE });
  progress.activeSession = session;

  gradeCurrent({
    session,
    progress,
    vocab,
    wordId: 'alpha',
    grade: 'again',
    date: DATE,
    config: CFG,
    elapsedMs: 4200,
  });
  assert.equal(progress.dailyStats[DATE].studyMs, 4200);
  assert.deepEqual(progress.dailyStats[DATE].firstGrades, { good: 0, fuzzy: 0, again: 1 });
  assert.equal(progress.dailyStats[DATE].sessions.length, 1);

  gradeCurrent({
    session,
    progress,
    vocab,
    wordId: 'alpha',
    grade: 'good',
    date: DATE,
    config: CFG,
    elapsedMs: 1200,
  });
  assert.equal(progress.dailyStats[DATE].studyMs, 5400);
  assert.deepEqual(progress.dailyStats[DATE].firstGrades, { good: 0, fuzzy: 0, again: 1 });
});

test('buildQueue：练习模式只使用指定词', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  const queue = buildQueue({
    vocab,
    progress,
    date: DATE,
    config: CFG,
    mode: 'practice',
    practiceIds: ['echo', 'alpha', 'not-exist'],
  });
  assert.deepEqual(new Set(queue.queue), new Set(['echo', 'alpha']));
});

test('动态队列：不会词前面隔 2 张，模糊词前面隔 4 张', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  const session = createSession({
    queue: ['alpha', 'bravo', 'charlie', 'delta', 'echo'],
    date: DATE,
  });
  progress.activeSession = session;

  const r1 = grade(session, progress, vocab, 'alpha', 'again');
  assert.deepEqual(session.queue, ['bravo', 'charlie', 'alpha', 'delta', 'echo']);
  assert.equal(r1.nextWordId, 'bravo');
  assert.equal(session.reviewed, 1);
  assert.equal(session.attempts.alpha, 1);

  const r2 = grade(session, progress, vocab, 'bravo', 'fuzzy');
  assert.deepEqual(session.queue, ['charlie', 'alpha', 'delta', 'echo', 'bravo']);
  assert.equal(r2.nextWordId, 'charlie');

  const r3 = grade(session, progress, vocab, 'charlie', 'good');
  assert.deepEqual(session.queue, ['alpha', 'delta', 'echo', 'bravo']);
  assert.equal(r3.nextWordId, 'alpha');
  assert.equal(session.queue.filter((id) => id === 'alpha').length, 1);
});

test('动态队列：良好移出，队列清空后结束；汇总按次数统计', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  const session = createSession({
    queue: ['alpha', 'bravo', 'charlie', 'delta', 'echo'],
    date: DATE,
  });

  grade(session, progress, vocab, 'alpha', 'again');
  grade(session, progress, vocab, 'bravo', 'fuzzy');
  grade(session, progress, vocab, 'charlie', 'good');

  grade(session, progress, vocab, 'alpha', 'good');
  grade(session, progress, vocab, 'delta', 'good');
  grade(session, progress, vocab, 'echo', 'good');
  const final = grade(session, progress, vocab, 'bravo', 'good');

  assert.equal(final.finished, true);
  assert.equal(session.phase, 'finished');
  assert.equal(session.summary.uniqueWords, 5);
  assert.equal(session.summary.reviewed, 7);
  assert.equal(session.summary.finalCounts.good, 5);
  assert.equal(session.summary.masteredCount, 5);
  assert.equal(session.summary.notMasteredCount, 0);
  assert.deepEqual(session.summary.masteryDistribution, { 1: 3, 2: 2 });
  assert.equal(session.summary.averageAttempts, 1.4);
  assert.equal(session.summary.retainedCount, 2);
  assert.deepEqual(
    session.summary.records.map((record) => [record.id, record.attempts, record.mastered]),
    [
      ['alpha', 2, true],
      ['bravo', 2, true],
      ['charlie', 1, true],
      ['delta', 1, true],
      ['echo', 1, true],
    ],
  );
  assert.equal(progress.words.alpha.nextReview, '2026-11-29');
  assert.equal(progress.words.bravo.nextReview, '2026-12-01');
  assert.equal(progress.words.charlie.nextReview, null);
});

test('动态队列：不设次数上限，只有良好才能结束', () => {
  const vocab = makeVocab([['alpha', '第一个']]);
  const progress = baseProgress();
  const session = createSession({ queue: ['alpha'], date: DATE });

  for (let i = 0; i < 8; i += 1) {
    const result = grade(session, progress, vocab, 'alpha', 'again');
    assert.equal(result.finished, false);
    assert.deepEqual(session.queue, ['alpha']);
  }
  assert.equal(session.reviewed, 8);
  assert.equal(session.attempts.alpha, 8);
  assert.equal(progress.words.alpha.nextReview, '2026-11-29');

  const good = grade(session, progress, vocab, 'alpha', 'good');
  assert.equal(good.finished, true);
  assert.equal(session.reviewed, 9);
  assert.equal(session.summary.records[0].attempts, 9);
});

test('动态队列：队列不够长时，插入位置退到队尾', () => {
  const vocab = makeVocab([['alpha', '第一个'], ['bravo', '第二个']]);
  const progress = baseProgress();
  const session = createSession({ queue: ['alpha', 'bravo'], date: DATE });
  grade(session, progress, vocab, 'alpha', 'fuzzy');
  assert.deepEqual(session.queue, ['bravo', 'alpha']);
});

test('提前结束：保留已评词，汇总包含未评队列数量', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  const session = createSession({
    queue: ['alpha', 'bravo', 'charlie'],
    date: DATE,
  });
  grade(session, progress, vocab, 'alpha', 'again');
  abandonSession({ session, progress, vocab });

  assert.equal(session.status, 'abandoned');
  assert.equal(session.summary.abandoned, true);
  assert.equal(session.summary.uniqueWords, 1);
  assert.equal(session.summary.reviewed, 1);
  assert.equal(session.summary.pendingCount, 3);
  assert.equal(session.summary.records[0].attempts, 1);
  assert.equal(session.summary.notMasteredCount, 1);
});

test('publicSession 只带当前卡片，并给出剩余/已评次数', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  const session = createSession({ queue: ['alpha', 'bravo'], date: DATE });
  grade(session, progress, vocab, 'alpha', 'again');
  const view = publicSession({ session, vocab });
  assert.equal(view.currentWordId, 'bravo');
  assert.equal(view.remaining, 2);
  assert.equal(view.reviewed, 1);
  assert.deepEqual(Object.keys(view.cards), ['bravo']);
  assert.equal(view.cards.bravo.meaning, '第二个');
});

test('computeStats 统计到期、未学、连续天数', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  progress.words.alpha = applyGrade(null, 'again', { date: DATE, config: CFG }).state;
  progress.words.bravo = applyGrade(null, 'good', { date: DATE, config: CFG }).state;
  progress.sessions = [
    { date: '2026-11-28', status: 'completed' },
    { date: '2026-11-27', status: 'completed' },
    { date: '2026-11-26', status: 'completed' },
  ];
  const stats = computeStats({ vocab, progress, date: DATE, config: CFG });
  assert.equal(stats.total, 5);
  assert.equal(stats.learned, 2);
  assert.equal(stats.due, 0);
  assert.equal(stats.unseen, 3);
  assert.equal(stats.mastered, 1);
  assert.equal(stats.streak, 3);
  assert.equal(stats.forecast[0].count, 0);
  assert.equal(stats.forecast[1].count, 1);
});

test('buildSummary 汇总每个词的次数与最终结果', () => {
  const vocab = makeVocab();
  const progress = baseProgress();
  const session = createSession({ queue: ['alpha', 'bravo'], date: DATE });
  grade(session, progress, vocab, 'alpha', 'again');
  grade(session, progress, vocab, 'bravo', 'good');
  grade(session, progress, vocab, 'alpha', 'good');
  const summary = buildSummary({ session, progress, vocab });
  assert.equal(summary.uniqueWords, 2);
  assert.equal(summary.reviewed, 3);
  assert.deepEqual(summary.finalCounts, { good: 2, fuzzy: 0, again: 0 });
  assert.deepEqual(summary.masteryDistribution, { 1: 1, 2: 1 });
  assert.equal(summary.records[0].id, 'alpha');
  assert.equal(summary.records[0].attempts, 2);
});

test('uniqueSessionWordIds 包含已评和待评词', () => {
  const session = createSession({ queue: ['alpha', 'bravo'], date: DATE });
  session.gradeLog.push({ wordId: 'charlie', grade: 'good' });
  session.queue.push('delta');
  assert.deepEqual(
    new Set(uniqueSessionWordIds(session)),
    new Set(['charlie', 'alpha', 'bravo', 'delta']),
  );
});
