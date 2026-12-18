/**
 * 浏览器 PWA 的本地 API：接口形状与 server.mjs 保持一致，
 * 但所有数据都在 IndexedDB（或测试用内存存储）中，不发生网络请求。
 */

import { mergeVocabulary, parseImport } from '../lib/importer.mjs';
import { emptyProgress, normalizeProgress } from '../lib/progress.mjs';
import {
  abandonSession,
  buildQueue,
  computeStats,
  createSession,
  gradeCurrent,
  localDateISO,
  normalizeConfig,
  publicSession,
  SESSIONS_KEPT,
  uniqueSessionWordIds,
} from '../lib/scheduler.mjs';

function apiError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function archiveSession(progress, session) {
  progress.sessions.unshift(session);
  progress.sessions = progress.sessions.slice(0, SESSIONS_KEPT);
}

function buildState({ vocab, progress }, today) {
  const stats = computeStats({
    vocab,
    progress,
    date: today,
    config: progress.config,
  });

  let session = progress.activeSession;
  if (session && session.date !== today) session = null;
  if (!session) {
    session = progress.sessions.find((item) => item.date === today) || null;
  }
  const view = publicSession({ session, vocab });

  const todayIds = new Set();
  for (const completed of progress.sessions.filter((item) => item.date === today)) {
    for (const id of uniqueSessionWordIds(completed)) todayIds.add(id);
  }
  if (progress.activeSession?.date === today) {
    for (const id of uniqueSessionWordIds(progress.activeSession)) todayIds.add(id);
  }

  return {
    ok: true,
    today,
    createdAt: progress.createdAt,
    config: progress.config,
    dailyStats: progress.dailyStats || {},
    vocab: {
      count: vocab.count,
      levels: vocab.levels,
      source: vocab.source,
      generatedAt: vocab.generatedAt,
    },
    stats,
    plan: {
      due: stats.due,
      unseen: stats.unseen,
      plannedDue: stats.plannedDue,
      plannedNew: stats.plannedNew,
      plannedTotal: stats.plannedTotal,
      deferredDue: stats.dueDeferred,
      dailyTarget: stats.dailyTarget,
      shortfall: stats.shortfall,
    },
    session: view,
    cards: view?.cards || {},
    history: progress.sessions.slice(0, 7).map((item) => ({
      date: item.date,
      mode: item.mode,
      status: item.status,
      summary: item.summary,
    })),
    practiceAvailable: todayIds.size > 0,
    todayCompleted: progress.sessions.some(
      (item) => item.date === today && item.status === 'completed',
    ),
  };
}

function normalizeBody(options) {
  const body = options?.body ?? {};
  if (typeof body === 'string') {
    try {
      return JSON.parse(body || '{}');
    } catch {
      throw apiError(400, '请求 JSON 格式不正确');
    }
  }
  return body && typeof body === 'object' ? body : {};
}

/**
 * @param {object} options
 * @param {{saveProgress:Function, saveVocab:Function, builtin?:object}} options.store
 * @param {object} options.vocab
 * @param {object} options.progress
 * @param {() => string} [options.todayFn]
 * @param {() => Date} [options.nowFn]
 */
export function createPwaApi({
  store,
  vocab,
  progress,
  todayFn = () => localDateISO(new Date()),
  nowFn = () => new Date(),
}) {
  const state = {
    vocab: vocab || store.vocab,
    progress: normalizeProgress(progress || store.progress || emptyProgress()),
  };
  let chain = Promise.resolve();

  /** 串行执行写操作；失败时恢复进度引用，成功后才写入存储。 */
  function mutate(fn) {
    const job = chain.then(async () => {
      const beforeProgress = structuredClone(state.progress);
      const beforeVocab = state.vocab;
      try {
        const result = await fn(state.progress, state.vocab);
        await store.saveProgress(state.progress);
        if (state.vocab !== beforeVocab) await store.saveVocab(state.vocab);
        return result;
      } catch (error) {
        state.progress = beforeProgress;
        state.vocab = beforeVocab;
        throw error;
      }
    });
    chain = job.catch(() => {});
    return job;
  }

  async function api(path, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const route = `${method} ${path}`;
    const body = normalizeBody(options);
    const today = todayFn();

    if (route === 'GET /api/health') {
      return { ok: true, today, vocab: state.vocab.count, local: true };
    }

    if (route === 'GET /api/state') {
      return buildState(state, today);
    }

    if (route === 'POST /api/session/start') {
      const mode = body.mode === 'practice' ? 'practice' : 'daily';
      return mutate((progress, vocab) => {
        if (progress.activeSession && progress.activeSession.date !== today) {
          abandonSession({ session: progress.activeSession, progress, vocab, now: nowFn() });
          archiveSession(progress, progress.activeSession);
          progress.activeSession = null;
        }
        if (progress.activeSession) {
          const view = publicSession({ session: progress.activeSession, vocab });
          return { ok: true, resumed: true, session: view, cards: view?.cards || {} };
        }
        const completedToday = progress.sessions.find(
          (item) => item.date === today && item.status === 'completed',
        );
        if (mode === 'daily' && completedToday && !body.force) {
          const view = publicSession({ session: completedToday, vocab });
          return { ok: true, alreadyCompleted: true, session: view, cards: view?.cards || {} };
        }
        let practiceIds = null;
        if (mode === 'practice') {
          const ids = new Set();
          for (const completed of progress.sessions.filter((item) => item.date === today)) {
            for (const id of uniqueSessionWordIds(completed)) ids.add(id);
          }
          if (ids.size === 0) throw apiError(409, '今天还没有练过的词，先完成一轮每日复习');
          practiceIds = [...ids];
        }
        const queueInfo = buildQueue({
          vocab,
          progress,
          date: today,
          config: progress.config,
          mode,
          practiceIds,
        });
        if (queueInfo.queue.length === 0) {
          return {
            ok: true,
            empty: true,
            reason: mode === 'practice' ? '没有可补测的词' : '今天没有到期词或新词',
            stats: computeStats({ vocab, progress, date: today, config: progress.config }),
          };
        }
        const session = createSession({
          queue: queueInfo.queue,
          date: today,
          mode,
          deferredDue: queueInfo.dueDeferred,
          now: nowFn(),
        });
        progress.activeSession = session;
        const view = publicSession({ session, vocab });
        return {
          ok: true,
          created: true,
          session: view,
          cards: view?.cards || {},
          queue: {
            dueTotal: queueInfo.dueTotal,
            dueDeferred: queueInfo.dueDeferred,
            unseenTotal: queueInfo.unseenTotal,
            plannedDue: queueInfo.plannedDue,
            plannedNew: queueInfo.plannedNew,
            dailyTarget: queueInfo.dailyTarget,
          },
        };
      });
    }

    if (route === 'POST /api/session/grade') {
      if (!['good', 'fuzzy', 'again'].includes(body.grade)) {
        throw apiError(400, '自评必须是 good / fuzzy / again');
      }
      if (!body.wordId) throw apiError(400, '缺少 wordId');
      return mutate((progress, vocab) => {
        const session = progress.activeSession;
        if (!session) throw apiError(409, '当前没有进行中的会话');
        if (body.sessionId && body.sessionId !== session.id) {
          throw apiError(409, '会话已变化，请刷新页面');
        }
        if (session.date !== today) throw apiError(409, '会话已跨天，请重新开始今日复习');
        if (!vocab.words.some((word) => word.id === body.wordId)) {
          throw apiError(404, '词库中没有这个词');
        }
        const elapsedMs = Math.max(0, Math.min(30 * 60 * 1000, Number(body.elapsedMs) || 0));
        const result = gradeCurrent({
          session,
          progress,
          vocab,
          wordId: body.wordId,
          grade: body.grade,
          date: today,
          config: progress.config,
          elapsedMs,
          now: nowFn(),
        });
        let archived = false;
        if (result.finished || session.phase === 'finished') {
          archiveSession(progress, session);
          progress.activeSession = null;
          archived = true;
        }
        const view = publicSession({ session, vocab });
        return {
          ok: true,
          grade: body.grade,
          nextReview: result.nextReview,
          retained: result.retained,
          dateKept: result.dateKept,
          scheduled: result.scheduled,
          firstNonGoodGrade: result.firstNonGoodGrade,
          archived,
          session: view,
          cards: view?.cards || {},
        };
      });
    }

    if (route === 'POST /api/session/abandon') {
      return mutate((progress, vocab) => {
        const session = progress.activeSession;
        if (!session) throw apiError(409, '当前没有进行中的会话');
        abandonSession({ session, progress, vocab, now: nowFn() });
        archiveSession(progress, session);
        progress.activeSession = null;
        const view = publicSession({ session, vocab });
        return { ok: true, session: view, cards: view?.cards || {} };
      });
    }

    if (route === 'POST /api/config') {
      return mutate((progress, vocab) => {
        progress.config = normalizeConfig({ ...progress.config, ...body });
        return {
          ok: true,
          config: progress.config,
          stats: computeStats({ vocab, progress, date: today, config: progress.config }),
        };
      });
    }

    if (route === 'POST /api/import') {
      if (!body.content) throw apiError(400, '缺少导入内容');
      const parsed = parseImport(body.content, body.filename || '');
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      return mutate((progress, vocab) => {
        if (mode === 'replace' && progress.activeSession) {
          abandonSession({ session: progress.activeSession, progress, vocab, now: nowFn() });
          archiveSession(progress, progress.activeSession);
          progress.activeSession = null;
        }
        const merged = mergeVocabulary(vocab, parsed.entries, mode);
        state.vocab = merged.vocabulary;
        if (mode === 'replace') {
          const allowed = new Set(merged.vocabulary.words.map((word) => word.id));
          const kept = {};
          for (const [id, wordState] of Object.entries(progress.words)) {
            if (allowed.has(id)) kept[id] = wordState;
          }
          progress.words = kept;
        }
        return {
          ok: true,
          mode,
          format: parsed.format,
          imported: parsed.count,
          added: merged.added,
          updated: merged.updated,
          total: merged.total,
          vocab: {
            count: merged.vocabulary.count,
            levels: merged.vocabulary.levels,
            source: merged.vocabulary.source,
          },
        };
      });
    }

    if (route === 'POST /api/import/builtin') {
      const builtin = store.builtin;
      if (!builtin) throw apiError(404, '找不到内置词库备份');
      return mutate((progress, vocab) => {
        if (progress.activeSession) {
          abandonSession({ session: progress.activeSession, progress, vocab, now: nowFn() });
          archiveSession(progress, progress.activeSession);
          progress.activeSession = null;
        }
        const merged = mergeVocabulary(builtin, builtin.words, 'replace');
        merged.vocabulary.source = builtin.source;
        merged.vocabulary.generatedAt = builtin.generatedAt || null;
        state.vocab = merged.vocabulary;
        const allowed = new Set(merged.vocabulary.words.map((word) => word.id));
        const kept = {};
        for (const [id, wordState] of Object.entries(progress.words)) {
          if (allowed.has(id)) kept[id] = wordState;
        }
        progress.words = kept;
        return {
          ok: true,
          total: merged.vocabulary.count,
          vocab: {
            count: merged.vocabulary.count,
            levels: merged.vocabulary.levels,
            source: merged.vocabulary.source,
          },
        };
      });
    }

    if (route === 'GET /api/export') {
      const filename = `cet-vocab-progress-${today}.json`;
      const content = JSON.stringify(
        {
          app: 'cet-vocab-review',
          version: 1,
          exportedAt: nowFn().toISOString(),
          vocab: {
            count: state.vocab.count,
            levels: state.vocab.levels,
            source: state.vocab.source,
          },
          progress: state.progress,
        },
        null,
        2,
      );
      return { ok: true, filename, content };
    }

    if (route === 'POST /api/restore') {
      const raw = body.progress || body;
      if (!raw || !raw.words || typeof raw.words !== 'object') {
        throw apiError(400, '不是有效的进度备份文件');
      }
      return mutate((progress) => {
        Object.assign(progress, normalizeProgress(raw));
        return { ok: true, state: buildState(state, today) };
      });
    }

    if (route === 'POST /api/reset') {
      if (body.confirm !== 'RESET') throw apiError(400, '需要 confirm: "RESET" 才能清空进度');
      return mutate((progress) => {
        const fresh = emptyProgress(progress.config);
        fresh.createdAt = progress.createdAt;
        Object.assign(progress, fresh);
        return { ok: true, state: buildState(state, today) };
      });
    }

    throw apiError(404, `未知接口：${route}`);
  }

  return {
    api,
    getState: () => state,
    buildState: () => buildState(state, todayFn()),
  };
}
