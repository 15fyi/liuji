/**
 * 进度与词库数据的规范化（纯 ESM，不依赖 Node / 文件系统）。
 * 服务端和浏览器 PWA 共用，保证两端数据结构与迁移规则一致。
 */

import {
  DEFAULT_CONFIG,
  backfillDailyStats,
  isDateISO,
  newDailyStats,
  normalizeConfig,
  SESSIONS_KEPT,
  STATE_VERSION,
} from './scheduler.mjs';

export function emptyProgress(config = DEFAULT_CONFIG) {
  return {
    version: STATE_VERSION,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    config: normalizeConfig(config),
    words: {},
    sessions: [],
    activeSession: null,
    dailyStats: {},
  };
}

export function normalizeFrequency(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    rank: Math.max(0, Number(raw.rank) || 0),
    total: Math.max(0, Number(raw.total) || 0),
    documents: Math.max(0, Number(raw.documents) || 0),
    months: Math.max(0, Number(raw.months) || 0),
    years: Math.max(0, Number(raw.years) || 0),
    importance: Math.max(0, Number(raw.importance) || 0),
    period: raw.period ? String(raw.period) : '2020-2025',
    papers: Math.max(0, Number(raw.papers) || 35),
    source: raw.source ? String(raw.source) : null,
  };
}

export function normalizePhrases(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const text = typeof item === 'string' ? item : item?.text;
    if (!text || typeof text !== 'string') continue;
    const clean = text.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push({
      text: clean,
      gloss: item && typeof item === 'object' && item.gloss ? String(item.gloss) : null,
      source: item && typeof item === 'object' && item.source ? String(item.source) : '词典',
    });
    if (out.length >= 6) break;
  }
  return out;
}

export function normalizeDailyStats(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [date, value] of Object.entries(raw)) {
    if (!isDateISO(date) || !value || typeof value !== 'object') continue;
    const base = newDailyStats(date);
    out[date] = {
      ...base,
      studyMs: Math.min(12 * 60 * 60 * 1000, Math.max(0, Number(value.studyMs) || 0)),
      firstGrades: {
        good: Math.max(0, Number(value.firstGrades?.good) || 0),
        fuzzy: Math.max(0, Number(value.firstGrades?.fuzzy) || 0),
        again: Math.max(0, Number(value.firstGrades?.again) || 0),
      },
      firstWordIds: Array.isArray(value.firstWordIds)
        ? value.firstWordIds.filter((id) => typeof id === 'string').slice(0, 1000)
        : [],
      sessions: Array.isArray(value.sessions)
        ? value.sessions.filter((id) => typeof id === 'string').slice(0, 30)
        : [],
      updatedAt: value.updatedAt || null,
    };
  }
  return out;
}

export function normalizeVocabulary(raw) {
  if (!raw || !Array.isArray(raw.words) || raw.words.length === 0) {
    throw new Error('词库为空或格式不正确：需要 { words: [...] }');
  }
  const seen = new Set();
  const words = [];
  for (const item of raw.words) {
    if (!item || typeof item !== 'object') continue;
    const word = String(item.word || '').trim();
    const id = String(item.id || word.toLowerCase()).trim().toLowerCase();
    const meaning = String(item.meaning || '').trim();
    if (!id || !word || !meaning || seen.has(id)) continue;
    seen.add(id);
    words.push({
      id,
      word,
      meaning,
      example: item.example ? String(item.example).trim() : null,
      level: item.level ? String(item.level).trim() : 'CUSTOM',
      frequency: normalizeFrequency(item.frequency),
      examSentence: item.examSentence ? String(item.examSentence).trim() : null,
      phrases: normalizePhrases(item.phrases),
    });
  }
  if (words.length === 0) throw new Error('词库没有有效词条');
  return {
    version: 1,
    generatedAt: raw.generatedAt || null,
    source: raw.source || { name: 'custom', license: 'unknown' },
    count: words.length,
    levels: words.reduce((acc, word) => {
      acc[word.level] = (acc[word.level] || 0) + 1;
      return acc;
    }, {}),
    words,
  };
}

export function normalizeProgress(raw) {
  const base = emptyProgress(raw?.config || DEFAULT_CONFIG);
  if (!raw || typeof raw !== 'object') return base;

  const rawVersion = Number(raw.version) || 1;
  const legacy = rawVersion < STATE_VERSION;
  const incompatibleSession = rawVersion < 2;
  const configInput = { ...(raw.config || {}) };
  // 旧版本默认不自动朗读；这次升级后默认开启美音。
  if (legacy) configInput.speech = true;

  const words = {};
  if (raw.words && typeof raw.words === 'object') {
    for (const [id, state] of Object.entries(raw.words)) {
      if (!state || typeof state !== 'object') continue;
      words[id] = {
        nextReview: state.nextReview || null,
        lastGrade: state.lastGrade || null,
        lastReviewDate: state.lastReviewDate || null,
        firstNonGoodDate: state.firstNonGoodDate || null,
        firstNonGoodGrade: state.firstNonGoodGrade || null,
        reviewCount: Number(state.reviewCount) || 0,
        history: Array.isArray(state.history) ? state.history.slice(0, 50) : [],
        updatedAt: state.updatedAt || null,
      };
    }
  }

  const sessions = Array.isArray(raw.sessions) ? raw.sessions.slice(0, SESSIONS_KEPT) : [];
  const activeSession = incompatibleSession ? null : raw.activeSession || null;
  const dailyStats = normalizeDailyStats(raw.dailyStats);
  if (legacy) {
    // v2 及更早只有 session.gradeLog：按天回填首次评级，旧时长未知记 0。
    const backfilled = backfillDailyStats({ sessions, activeSession });
    for (const [date, stats] of Object.entries(backfilled)) {
      if (!dailyStats[date]) dailyStats[date] = stats;
    }
  }

  return {
    ...base,
    version: STATE_VERSION,
    createdAt: raw.createdAt || base.createdAt,
    updatedAt: raw.updatedAt || base.updatedAt,
    config: normalizeConfig(configInput),
    words,
    sessions,
    // 旧版“遍”结构的进行中会话与动态队列不兼容；v2 动态会话继续保留。
    activeSession,
    dailyStats,
  };
}
