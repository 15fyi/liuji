import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApp } from '../server.mjs';

const VOCAB = {
  version: 1,
  source: { name: 'test', license: 'test' },
  words: [
    { id: 'alpha', word: 'alpha', meaning: '第一个', level: 'CET4', example: null },
    { id: 'bravo', word: 'bravo', meaning: '第二个', level: 'CET4', example: null },
    { id: 'charlie', word: 'charlie', meaning: '第三个', level: 'CET4', example: null },
    { id: 'delta', word: 'delta', meaning: '第四个', level: 'CET4', example: null },
    { id: 'echo', word: 'echo', meaning: '第五个', level: 'CET4', example: null },
  ],
};

async function setup(today = '2026-11-28') {
  const dir = await mkdtemp(join(tmpdir(), 'cet-vocab-test-'));
  await writeFile(join(dir, 'vocab.json'), JSON.stringify(VOCAB), 'utf8');
  await writeFile(
    join(dir, 'vocab.builtin.json'),
    JSON.stringify(VOCAB),
    'utf8',
  );
  const app = await createApp({ dataDir: dir, today });
  const address = await app.start(0);
  const base = `http://127.0.0.1:${address.port}`;
  async function api(path, options = {}) {
    const response = await fetch(`${base}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await response.json();
    return { status: response.status, data };
  }
  return { dir, app, base, api };
}

test('API：动态队列、每词次数汇总、持久化与补测', async () => {
  const ctx = await setup();
  try {
    let state = (await ctx.api('/api/state')).data;
    assert.equal(state.vocab.count, 5);
    assert.equal(state.session, null);
    assert.equal(state.plan.plannedNew, 5);

    let config = await ctx.api('/api/config', {
      method: 'POST',
      body: { dailyTarget: 3, goodFallbackDays: 0, speech: true },
    });
    assert.equal(config.status, 200);
    assert.equal(config.data.config.dailyTarget, 3);

    let start = await ctx.api('/api/session/start', {
      method: 'POST',
      body: { mode: 'daily' },
    });
    assert.equal(start.status, 200);
    assert.equal(start.data.created, true);
    assert.equal(start.data.session.remaining, 3);
    assert.equal(start.data.session.phase, 'card');
    assert.equal(start.data.session.currentAttempt, 1);

    const first = start.data.session.currentWordId;
    let firstGrade = await ctx.api('/api/session/grade', {
      method: 'POST',
      body: {
        sessionId: start.data.session.id,
        wordId: first,
        grade: 'again',
      },
    });
    assert.equal(firstGrade.status, 200);
    assert.equal(firstGrade.data.nextReview, '2026-11-29');
    assert.equal(firstGrade.data.retained, false);
    assert.equal(firstGrade.data.session.remaining, 3);
    assert.equal(firstGrade.data.session.reviewed, 1);
    assert.notEqual(firstGrade.data.session.currentWordId, first);

    // 把当前队列里的词逐个按良好，直到队列清空；第一次“不会”的词会在中途再次出现。
    let finalPayload = null;
    for (let i = 0; i < 10; i += 1) {
      const current = firstGrade.data.session.currentWordId;
      const grade = await ctx.api('/api/session/grade', {
        method: 'POST',
        body: {
          sessionId: start.data.session.id,
          wordId: current,
          grade: 'good',
        },
      });
      assert.equal(grade.status, 200);
      if (grade.data.archived) {
        finalPayload = grade;
        break;
      }
      firstGrade = grade;
    }

    assert.ok(finalPayload, '队列应该会在若干次良好后结束');
    const summary = finalPayload.data.session.summary;
    assert.equal(summary.uniqueWords, 3);
    assert.equal(summary.finalCounts.good, 3);
    assert.equal(summary.masteredCount, 3);
    assert.equal(summary.notMasteredCount, 0);
    assert.equal(summary.reviewed, 4);
    assert.equal(summary.masteryDistribution[1], 2);
    assert.equal(summary.masteryDistribution[2], 1);
    assert.equal(summary.retainedCount, 1);
    const firstRecord = summary.records.find((record) => record.id === first);
    assert.equal(firstRecord.attempts, 2);

    state = (await ctx.api('/api/state')).data;
    assert.equal(state.todayCompleted, true);
    assert.equal(state.session.phase, 'finished');
    assert.equal(state.stats.learned, 3);
    assert.equal(state.stats.due, 0);
    assert.equal(state.dailyStats['2026-11-28'].firstGrades.again, 1);
    assert.equal(state.dailyStats['2026-11-28'].firstGrades.good, 2);
    assert.ok(state.dailyStats['2026-11-28'].studyMs >= 0);

    // 重复点“开始今日复习”不会创建新会话。
    let again = await ctx.api('/api/session/start', {
      method: 'POST',
      body: { mode: 'daily' },
    });
    assert.equal(again.data.alreadyCompleted, true);

    // 补测今天练过的三个词。
    let practice = await ctx.api('/api/session/start', {
      method: 'POST',
      body: { mode: 'practice' },
    });
    assert.equal(practice.status, 200);
    assert.equal(practice.data.created, true);
    assert.equal(practice.data.session.mode, 'practice');
    assert.equal(practice.data.session.remaining, 3);

    // 导出文件包含 progress。
    const exported = await fetch(`${ctx.base}/api/export`);
    assert.equal(exported.status, 200);
    const exportJson = await exported.json();
    assert.equal(exportJson.app, 'cet-vocab-review');
    assert.equal(exportJson.progress.words[first].nextReview, '2026-11-29');
  } finally {
    await ctx.app.close();
    await rm(ctx.dir, { recursive: true, force: true });
  }
});

test('API：跨天后到期词重新进入队列', async () => {
  const ctx = await setup('2026-11-28');
  const dir = ctx.dir;
  try {
    await ctx.api('/api/config', {
      method: 'POST',
      body: { dailyTarget: 2 },
    });
    const start = await ctx.api('/api/session/start', {
      method: 'POST',
      body: { mode: 'daily' },
    });
    const id = start.data.session.currentWordId;
    await ctx.api('/api/session/grade', {
      method: 'POST',
      body: { sessionId: start.data.session.id, wordId: id, grade: 'again' },
    });
  } finally {
    await ctx.app.close();
  }

  const next = await createApp({ dataDir: dir, today: '2026-11-29' });
  try {
    const address = await next.start(0);
    const state = await (
      await fetch(`http://127.0.0.1:${address.port}/api/state`)
    ).json();
    assert.equal(state.stats.due, 1);
    const start = await (
      await fetch(`http://127.0.0.1:${address.port}/api/session/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'daily' }),
      })
    ).json();
    assert.equal(start.created, true);
    assert.equal(start.session.remaining, 2); // 1 个到期 + 1 个新词
  } finally {
    await next.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('API：导入合并、替换与恢复内置词库', async () => {
  const ctx = await setup();
  try {
    const merged = await ctx.api('/api/import', {
      method: 'POST',
      body: {
        content: JSON.stringify([{ word: 'foxtrot', meaning: '狐步舞' }]),
        filename: 'extra.json',
        mode: 'merge',
      },
    });
    assert.equal(merged.status, 200);
    assert.equal(merged.data.added, 1);
    assert.equal(merged.data.total, 6);

    let state = (await ctx.api('/api/state')).data;
    assert.equal(state.vocab.count, 6);

    const replaced = await ctx.api('/api/import', {
      method: 'POST',
      body: {
        content: 'word,meaning\nzulu,祖鲁语\n',
        filename: 'one.csv',
        mode: 'replace',
      },
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.data.total, 1);

    state = (await ctx.api('/api/state')).data;
    assert.equal(state.vocab.count, 1);

    const builtin = await ctx.api('/api/import/builtin', {
      method: 'POST',
      body: {},
    });
    assert.equal(builtin.status, 200);
    assert.equal(builtin.data.total, 5);
    assert.equal(builtin.data.vocab.source.name, 'test');

    state = (await ctx.api('/api/state')).data;
    assert.equal(state.vocab.count, 5);
    assert.equal(state.vocab.source.name, 'test');
  } finally {
    await ctx.app.close();
    await rm(ctx.dir, { recursive: true, force: true });
  }
});

test('API：旧版进度迁移到 v3，保留已评词并默认开启自动朗读', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cet-vocab-migrate-'));
  await writeFile(join(dir, 'vocab.json'), JSON.stringify(VOCAB), 'utf8');
  await writeFile(join(dir, 'vocab.builtin.json'), JSON.stringify(VOCAB), 'utf8');
  await writeFile(
    join(dir, 'progress.json'),
    JSON.stringify({
      version: 1,
      config: { maxPasses: 3, goodFallbackDays: 0, newPerDay: 5, dailyLimit: 10, speech: false },
      words: {
        alpha: {
          nextReview: '2026-11-29',
          lastGrade: 'again',
          lastReviewDate: '2026-11-28',
          firstNonGoodDate: '2026-11-28',
          firstNonGoodGrade: 'again',
          reviewCount: 1,
          history: [],
        },
      },
      sessions: [],
      activeSession: { id: 'legacy', date: '2026-11-28', phase: 'card', pass: 1 },
    }),
    'utf8',
  );

  const app = await createApp({ dataDir: dir, today: '2026-11-28' });
  try {
    const address = await app.start(0);
    const state = await (
      await fetch(`http://127.0.0.1:${address.port}/api/state`)
    ).json();
    assert.equal(state.config.speech, true);
    assert.equal(state.session, null);
    assert.equal(state.stats.learned, 1);
    assert.equal(state.stats.due, 0);
    assert.equal(state.stats.forecast[1].count, 1);
    assert.equal(app.store.progress.version, 3);
    assert.equal(app.store.progress.config.dailyTarget, 5);
    assert.equal(app.store.progress.activeSession, null);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('API：清空进度需要确认，配置保留', async () => {
  const ctx = await setup();
  try {
    await ctx.api('/api/config', {
      method: 'POST',
      body: { dailyTarget: 7 },
    });
    const bad = await ctx.api('/api/reset', {
      method: 'POST',
      body: { confirm: 'nope' },
    });
    assert.equal(bad.status, 400);
    const ok = await ctx.api('/api/reset', {
      method: 'POST',
      body: { confirm: 'RESET' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.state.stats.learned, 0);
    assert.equal(ok.data.state.config.dailyTarget, 7);
    assert.equal(ok.data.state.config.speech, true);
  } finally {
    await ctx.app.close();
    await rm(ctx.dir, { recursive: true, force: true });
  }
});
