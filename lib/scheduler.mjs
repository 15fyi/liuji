/**
 * 动态队列、排期与每日统计核心逻辑。
 *
 * v3 规则：
 * - 每天固定词量 Y（dailyTarget）：先取今天到期的词，到期不足 Y 时补新词，
 *   补到 Y；到期超过 Y 时只取最早的 Y 个，其余顺延。
 * - 今日只有一条动态队列，当前词永远是 queue[0]。
 * - 评“良好”：该词移出今日队列。
 * - 评“不会”：该词重新插入，前面隔 2 张（评完后它成为第 3 张）。
 * - 评“模棱两可”：该词重新插入，前面隔 4 张（评完后它成为第 5 张）。
 * - 同一个词在队列里只保留一个待考位置。
 * - 不设每日重复次数上限；队列为空或用户主动结束才结束。
 * - 次日排期：当天第一次非良好 = 不会 +1 天 / 模糊 +3 天；
 *   之后当天即使按良好，也保留第一次设置的日期。
 * - 每日统计：首次评级计数 + 有效学习时长，按日期保留，供日历查看。
 * - 新词按真题词频加权随机抽取：高频词更常先出现，但低频词仍有机会。
 *
 * 本模块不读写磁盘，方便单元测试；服务端负责持久化。
 */

/** 浏览器（localhost / HTTPS）与 Node 都可用；无 crypto.randomUUID 时退回 v4 形状。 */
function createUuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const GRADES = Object.freeze(['good', 'fuzzy', 'again']);

export const GRADE_META = Object.freeze({
  good: { label: '良好', short: '掌握', days: 0, tone: 'good' },
  fuzzy: { label: '模棱两可', short: '模糊', days: 3, tone: 'fuzzy' },
  again: { label: '不会', short: '不会', days: 1, tone: 'again' },
});

/** 重新插入时，前面隔几张卡（0 基索引）。 */
export const REINSERT_GAP = Object.freeze({
  again: 2,
  fuzzy: 4,
});

export const DEFAULT_CONFIG = Object.freeze({
  // 每天固定的总词量：到期词不足时补新词，到期词超过时顺延。
  dailyTarget: 20,
  goodFallbackDays: 0,
  speech: true,
});

const MAX_HISTORY = 50;
const MAX_DAILY_MS = 12 * 60 * 60 * 1000;
const MAX_CARD_MS = 30 * 60 * 1000;
export const SESSIONS_KEPT = 30;
export const STATE_VERSION = 3;

/* ------------------------------------------------------------------ */
/* 日期工具（使用本地时区，避免 UTC 跨日）                              */
/* ------------------------------------------------------------------ */

export function localDateISO(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function parseDateISO(iso) {
  if (!isDateISO(iso)) throw new Error(`Invalid date: ${iso}`);
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

export function isDateISO(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(y, m - 1, d, 12, 0, 0, 0);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

export function addDaysISO(iso, days) {
  const dt = parseDateISO(iso);
  dt.setDate(dt.getDate() + Number(days));
  return localDateISO(dt);
}

export function nowISO(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString();
}

/* ------------------------------------------------------------------ */
/* 配置                                                                 */
/* ------------------------------------------------------------------ */

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeConfig(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  // 兼容 v2：旧配置只有 newPerDay / dailyLimit，用 newPerDay 作为 Y 的初值。
  const target = source.dailyTarget ?? source.newPerDay ?? DEFAULT_CONFIG.dailyTarget;
  return {
    dailyTarget: clampInt(target, 1, 200, DEFAULT_CONFIG.dailyTarget),
    goodFallbackDays: clampInt(source.goodFallbackDays, 0, 3650, DEFAULT_CONFIG.goodFallbackDays),
    speech: source.speech === undefined ? DEFAULT_CONFIG.speech : Boolean(source.speech),
  };
}

/* ------------------------------------------------------------------ */
/* 单个词的排期                                                         */
/* ------------------------------------------------------------------ */

export function newWordState() {
  return {
    nextReview: null,
    lastGrade: null,
    lastReviewDate: null,
    firstNonGoodDate: null,
    firstNonGoodGrade: null,
    reviewCount: 0,
    history: [],
  };
}

/**
 * 对某个词应用一次自评。
 * @returns {{state: object, nextReview: string|null, retained: boolean,
 *            dateKept: boolean, scheduled: string, firstNonGoodGrade: string|null}}
 */
export function applyGrade(previousState, grade, options = {}) {
  if (!GRADES.includes(grade)) throw new Error(`Unknown grade: ${grade}`);
  const { date, config, at = nowISO(), attempt = 1, sessionId = null } = options;
  if (!isDateISO(date)) throw new Error(`Invalid date: ${date}`);
  const cfg = normalizeConfig(config);

  const state = {
    ...newWordState(),
    ...(previousState || {}),
    history: Array.isArray(previousState?.history) ? [...previousState.history] : [],
  };

  // 跨天时清掉“当天首次非良好”，历史仍然保留。
  const sameDay = state.lastReviewDate === date;
  let firstToday = sameDay && state.firstNonGoodDate === date ? state.firstNonGoodGrade : null;
  if (!sameDay) {
    state.firstNonGoodDate = null;
    state.firstNonGoodGrade = null;
    firstToday = null;
  }

  let dateKept = false;
  let scheduled = '';

  if (grade === 'good') {
    if (!firstToday) {
      if (cfg.goodFallbackDays > 0) {
        state.nextReview = addDaysISO(date, cfg.goodFallbackDays);
        scheduled = 'good-fallback';
      } else {
        state.nextReview = null;
        scheduled = 'good-none';
      }
    } else {
      // 当天已经有过非良好评级：保留它设置的日期。
      dateKept = true;
      scheduled = 'kept-first-non-good';
    }
  } else {
    if (!firstToday) {
      state.firstNonGoodDate = date;
      state.firstNonGoodGrade = grade;
      state.nextReview = addDaysISO(date, GRADE_META[grade].days);
      scheduled = grade;
    } else {
      // 同一天后续的非良好不重复改期；以第一次为准。
      dateKept = true;
      scheduled = 'kept-first-non-good';
    }
  }

  state.lastGrade = grade;
  state.lastReviewDate = date;
  state.reviewCount = (state.reviewCount || 0) + 1;
  state.updatedAt = at;
  state.history.unshift({
    at,
    date,
    grade,
    attempt,
    sessionId,
    nextReview: state.nextReview,
    dateKept,
  });
  if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY;

  return {
    state,
    nextReview: state.nextReview,
    retained: grade === 'good' && dateKept,
    dateKept,
    scheduled,
    firstNonGoodGrade: state.firstNonGoodGrade,
  };
}

/* ------------------------------------------------------------------ */
/* 每日统计（首次评级 + 有效学习时长）                                  */
/* ------------------------------------------------------------------ */

export function newDailyStats(date) {
  return {
    date,
    studyMs: 0,
    firstGrades: { good: 0, fuzzy: 0, again: 0 },
    firstWordIds: [],
    sessions: [],
    updatedAt: null,
  };
}

function ensureDailyStats(progress) {
  if (!progress.dailyStats || typeof progress.dailyStats !== 'object') {
    progress.dailyStats = {};
  }
  return progress.dailyStats;
}

function ensureDailyEntry(progress, date) {
  const stats = ensureDailyStats(progress);
  if (!stats[date] || typeof stats[date] !== 'object') stats[date] = newDailyStats(date);
  const day = stats[date];
  day.studyMs = Math.min(MAX_DAILY_MS, Math.max(0, Number(day.studyMs) || 0));
  day.firstGrades = {
    good: Math.max(0, Number(day.firstGrades?.good) || 0),
    fuzzy: Math.max(0, Number(day.firstGrades?.fuzzy) || 0),
    again: Math.max(0, Number(day.firstGrades?.again) || 0),
  };
  if (!Array.isArray(day.firstWordIds)) day.firstWordIds = [];
  if (!Array.isArray(day.sessions)) day.sessions = [];
  return day;
}

/**
 * 记录一次评分带来的每日数据。
 * 同一天同一个词只计第一次评级；学习时长按卡片累计，单卡上限 30 分钟。
 */
export function recordDailyActivity(progress, {
  date,
  wordId,
  grade,
  elapsedMs = 0,
  sessionId = null,
  at = nowISO(),
}) {
  if (!isDateISO(date) || !GRADES.includes(grade) || !wordId) return null;
  const day = ensureDailyEntry(progress, date);
  if (!day.firstWordIds.includes(wordId)) {
    day.firstWordIds.push(wordId);
    day.firstGrades[grade] += 1;
  }
  const ms = Math.min(MAX_CARD_MS, Math.max(0, Number(elapsedMs) || 0));
  day.studyMs = Math.min(MAX_DAILY_MS, day.studyMs + ms);
  if (sessionId && !day.sessions.includes(sessionId)) day.sessions.push(sessionId);
  day.updatedAt = at;
  return day;
}

/**
 * 从已有 sessions（v2 及更早）回填每日首次评级；旧数据没有时长，记 0。
 * 只用于 v2 → v3 迁移，不覆盖已有的 v3 每日统计。
 */
export function backfillDailyStats(progress) {
  const stats = {};
  const sessions = [...(progress.sessions || [])];
  if (progress.activeSession) sessions.push(progress.activeSession);
  for (const session of sessions) {
    if (!session || !isDateISO(session.date)) continue;
    if (!stats[session.date]) stats[session.date] = newDailyStats(session.date);
    const day = stats[session.date];
    if (session.id && !day.sessions.includes(session.id)) day.sessions.push(session.id);

    let entries = [];
    if (Array.isArray(session.gradeLog)) {
      entries = [...session.gradeLog].sort((a, b) => (Number(a.attempt) || 0) - (Number(b.attempt) || 0));
    } else if (session.results && typeof session.results === 'object') {
      entries = Object.entries(session.results).map(([wordId, grade]) => ({ wordId, grade }));
    }
    for (const entry of entries) {
      if (!entry?.wordId || !GRADES.includes(entry.grade)) continue;
      if (day.firstWordIds.includes(entry.wordId)) continue;
      day.firstWordIds.push(entry.wordId);
      day.firstGrades[entry.grade] += 1;
    }
    day.updatedAt = session.updatedAt || session.completedAt || session.startedAt || null;
  }
  return stats;
}

/* ------------------------------------------------------------------ */
/* 队列与会话                                                           */
/* ------------------------------------------------------------------ */

function shuffle(list, random = Math.random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function frequencyWeight(word) {
  const total = Math.max(0, Number(word?.frequency?.total) || 0);
  // 1 + log1p(词频)：零频词仍有权重，高频词大约 7 倍于零频词。
  return 1 + Math.log1p(total);
}

/**
 * 按词频加权随机排序（Efraimidis–Spirakis）。
 * 不是“按词频降序”：高频词更可能靠前，但低频词仍有概率先出现。
 */
export function weightedShuffle(list, random = Math.random) {
  return list
    .map((item) => {
      const r = Math.min(1 - 1e-12, Math.max(1e-12, Number(random()) || 1e-12));
      return { item, key: -Math.log(r) / frequencyWeight(item) };
    })
    .sort((a, b) => a.key - b.key)
    .map((entry) => entry.item);
}

/** 复习词与新词穿插，避免一上来连续背 20 个新词。 */
function weave(due, fresh) {
  if (fresh.length === 0) return due;
  if (due.length === 0) return fresh;
  const out = [];
  const pool = [...fresh];
  for (let i = 0; i < due.length; i += 1) {
    out.push(due[i]);
    if ((i + 1) % 5 === 0 && pool.length > 0) out.push(pool.shift());
  }
  out.push(...pool);
  return out;
}

export function buildQueue({
  vocab,
  progress,
  date,
  config,
  mode = 'daily',
  practiceIds = null,
  random = Math.random,
}) {
  const cfg = normalizeConfig(config);
  const states = progress.words || {};
  const byId = new Map(vocab.words.map((word) => [word.id, word]));

  if (mode === 'practice') {
    const ids = [];
    const seen = new Set();
    for (const id of practiceIds || []) {
      if (!seen.has(id) && byId.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    const queue = shuffle(ids, random).slice(0, cfg.dailyTarget);
    return {
      queue,
      dueTotal: 0,
      dueDeferred: 0,
      unseenTotal: 0,
      plannedDue: 0,
      plannedNew: 0,
      dailyTarget: cfg.dailyTarget,
      mode,
    };
  }

  const due = [];
  const unseen = [];
  for (const word of vocab.words) {
    const state = states[word.id];
    if (!state) {
      unseen.push(word);
    } else if (state.nextReview && state.nextReview <= date) {
      due.push({ word, dueDate: state.nextReview });
    }
  }

  due.sort((a, b) => {
    if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
    return a.word.word.localeCompare(b.word.word, 'en');
  });

  const dueTotal = due.length;
  // 到期词先占 Y 个名额；到期不足时才补新词，补到 Y。
  const dueSlice = due.slice(0, cfg.dailyTarget).map((item) => item.word.id);
  const newCount = Math.max(0, cfg.dailyTarget - dueSlice.length);
  const newSlice = weightedShuffle(unseen, random)
    .slice(0, newCount)
    .map((word) => word.id);

  return {
    queue: weave(dueSlice, newSlice),
    dueTotal,
    dueDeferred: Math.max(0, dueTotal - dueSlice.length),
    unseenTotal: unseen.length,
    plannedDue: dueSlice.length,
    plannedNew: newSlice.length,
    dailyTarget: cfg.dailyTarget,
    mode,
  };
}

export function createSession({
  queue,
  date,
  mode = 'daily',
  deferredDue = 0,
  now = new Date(),
  id = createUuid(),
}) {
  const at = nowISO(now);
  return {
    version: STATE_VERSION,
    id,
    date,
    mode,
    status: 'active',
    phase: 'card',
    queue: [...queue],
    attempts: {},
    gradeLog: [],
    reviewed: 0,
    deferredDue,
    startedAt: at,
    updatedAt: at,
    completedAt: null,
    summary: null,
  };
}

export function countGrades(results = {}) {
  const counts = { good: 0, fuzzy: 0, again: 0 };
  for (const grade of Object.values(results)) {
    if (grade in counts) counts[grade] += 1;
  }
  return counts;
}

/** 今日会话涉及过的全部词：评分记录 + 仍在队列里的词。 */
export function uniqueSessionWordIds(session) {
  const ids = new Set();
  for (const entry of session.gradeLog || []) ids.add(entry.wordId);
  for (const id of session.queue || []) ids.add(id);
  for (const record of session.passHistory || []) {
    for (const id of record.queue || []) ids.add(id);
  }
  return [...ids];
}

function insertWithGap(queue, id, gap) {
  const position = Math.min(Math.max(0, gap), queue.length);
  queue.splice(position, 0, id);
}

/**
 * 给队列最前面的当前词评分。
 * 会修改传入的 session / progress。
 */
export function gradeCurrent({
  session,
  progress,
  vocab,
  wordId,
  grade,
  date,
  config,
  elapsedMs = 0,
  now = new Date(),
}) {
  if (!session) throw Object.assign(new Error('Session not found'), { statusCode: 404 });
  if (session.phase !== 'card') {
    throw Object.assign(new Error('Session is not accepting grades'), { statusCode: 409 });
  }
  const current = session.queue?.[0];
  if (!current) {
    throw Object.assign(new Error('Session queue is empty'), { statusCode: 409 });
  }
  if (wordId !== current) {
    throw Object.assign(new Error('Grade is for a different card'), { statusCode: 409 });
  }

  const at = nowISO(now);
  const attempt = (session.attempts?.[wordId] || 0) + 1;
  if (!session.attempts) session.attempts = {};
  if (!Array.isArray(session.gradeLog)) session.gradeLog = [];
  session.attempts[wordId] = attempt;
  session.gradeLog.push({ wordId, grade, at, attempt });
  session.reviewed = (session.reviewed || 0) + 1;

  // 当前卡先移出队列；非良好再按间隔插回，保证只保留一个待考位置。
  session.queue.shift();

  const previous = progress.words[wordId] || newWordState();
  const result = applyGrade(previous, grade, {
    date,
    config,
    at,
    attempt,
    sessionId: session.id,
  });
  progress.words[wordId] = result.state;
  recordDailyActivity(progress, {
    date,
    wordId,
    grade,
    elapsedMs,
    sessionId: session.id,
    at,
  });

  if (grade !== 'good') {
    insertWithGap(session.queue, wordId, REINSERT_GAP[grade]);
  }

  session.updatedAt = at;
  let finished = false;
  if (session.queue.length === 0) {
    finished = true;
    session.phase = 'finished';
    session.status = 'completed';
    session.completedAt = at;
    session.summary = buildSummary({ session, progress, vocab, at });
  }

  return {
    ...result,
    session,
    finished,
    nextWordId: session.queue[0] || null,
    summary: session.summary,
  };
}

export function continueSession() {
  throw Object.assign(
    new Error('v2 动态队列没有“下一遍”，请直接给当前卡片评分'),
    { statusCode: 409 },
  );
}

export function abandonSession({ session, progress, vocab, now = new Date() }) {
  if (!session) throw Object.assign(new Error('Session not found'), { statusCode: 404 });
  if (session.phase === 'finished') return session;

  const at = nowISO(now);
  session.status = 'abandoned';
  session.phase = 'finished';
  session.completedAt = at;
  session.updatedAt = at;
  session.summary = buildSummary({ session, progress, vocab, at, abandoned: true });
  return session;
}

export function buildSummary({ session, progress, vocab, at = nowISO(), abandoned = false }) {
  const byId = new Map(vocab.words.map((word) => [word.id, word]));
  const finalGrades = new Map();
  for (const entry of session.gradeLog || []) {
    finalGrades.set(entry.wordId, entry.grade);
  }

  const finalCounts = { good: 0, fuzzy: 0, again: 0 };
  const records = [];
  let retainedCount = 0;
  let scheduledCount = 0;

  for (const [id, attempts] of Object.entries(session.attempts || {})) {
    const word = byId.get(id);
    if (!word) continue;
    const finalGrade = finalGrades.get(id) || null;
    const state = progress.words[id] || newWordState();
    if (finalGrade && finalGrade in finalCounts) finalCounts[finalGrade] += 1;

    const mastered = finalGrade === 'good';
    if (mastered) {
      if (state.nextReview) {
        scheduledCount += 1;
        if (state.firstNonGoodDate === session.date) retainedCount += 1;
      }
    }

    records.push({
      id,
      word: word.word,
      meaning: word.meaning,
      level: word.level,
      attempts: Number(attempts) || 0,
      finalGrade,
      mastered,
      nextReview: state.nextReview,
    });
  }

  records.sort((a, b) => {
    if (a.mastered !== b.mastered) return a.mastered ? 1 : -1;
    if (a.attempts !== b.attempts) return b.attempts - a.attempts;
    return a.word.localeCompare(b.word, 'en');
  });

  const masteredRecords = records.filter((record) => record.mastered);
  const masteryDistribution = {};
  let masteryAttemptTotal = 0;
  for (const record of masteredRecords) {
    masteryDistribution[record.attempts] = (masteryDistribution[record.attempts] || 0) + 1;
    masteryAttemptTotal += record.attempts;
  }
  const averageAttempts = masteredRecords.length
    ? Math.round((masteryAttemptTotal / masteredRecords.length) * 10) / 10
    : null;

  return {
    date: session.date,
    mode: session.mode,
    status: session.status,
    abandoned: Boolean(abandoned),
    uniqueWords: Object.keys(session.attempts || {}).length,
    reviewed: (session.gradeLog || []).length,
    finalCounts,
    masteredCount: masteredRecords.length,
    notMasteredCount: records.length - masteredRecords.length,
    masteryDistribution,
    averageAttempts,
    records,
    pendingCount: (session.queue || []).length,
    retainedCount,
    scheduledCount,
    deferredDue: session.deferredDue || 0,
    startedAt: session.startedAt,
    completedAt: at,
  };
}

/** 会话的客户端视图：只带当前卡片；汇总自带词条文本。 */
export function publicSession({ session, vocab }) {
  if (!session) return null;
  const byId = new Map(vocab.words.map((word) => [word.id, word]));
  const currentId = session.phase === 'card' ? session.queue?.[0] || null : null;
  const cards = {};
  if (currentId) {
    const word = byId.get(currentId);
    if (word) {
      cards[currentId] = {
        id: word.id,
        word: word.word,
        meaning: word.meaning,
        example: word.example || null,
        level: word.level,
        frequency: word.frequency || null,
        examSentence: word.examSentence || null,
        phrases: Array.isArray(word.phrases) ? word.phrases : [],
      };
    }
  }

  return {
    version: session.version || 2,
    id: session.id,
    date: session.date,
    mode: session.mode,
    status: session.status,
    phase: session.phase,
    currentWordId: currentId,
    remaining: session.queue?.length || 0,
    reviewed: session.reviewed || (session.gradeLog || []).length || 0,
    currentAttempt: currentId ? (session.attempts?.[currentId] || 0) + 1 : 0,
    cards,
    summary: session.summary,
    deferredDue: session.deferredDue || 0,
    startedAt: session.startedAt,
    completedAt: session.completedAt,
  };
}

/* ------------------------------------------------------------------ */
/* 统计                                                                 */
/* ------------------------------------------------------------------ */

export function computeStats({ vocab, progress, date, config }) {
  const cfg = normalizeConfig(config);
  const states = progress.words || {};
  const total = vocab.words.length;
  const learned = Object.keys(states).length;

  let due = 0;
  let masteredNoSchedule = 0;
  for (const state of Object.values(states)) {
    if (state.nextReview && state.nextReview <= date) due += 1;
    if (state.lastGrade === 'good' && !state.nextReview) masteredNoSchedule += 1;
  }

  const forecast = [];
  for (let i = 0; i < 7; i += 1) {
    const day = addDaysISO(date, i);
    let count;
    if (i === 0) {
      count = due;
    } else {
      count = Object.values(states).filter((state) => state.nextReview === day).length;
    }
    forecast.push({ date: day, count });
  }

  const completedDates = new Set(
    (progress.sessions || [])
      .filter((session) => session.status === 'completed' || session.status === 'abandoned')
      .map((session) => session.date),
  );
  let cursor = date;
  if (!completedDates.has(cursor)) cursor = addDaysISO(cursor, -1);
  let streak = 0;
  while (completedDates.has(cursor)) {
    streak += 1;
    cursor = addDaysISO(cursor, -1);
  }

  const unseen = Math.max(0, total - learned);
  const plannedDue = Math.min(due, cfg.dailyTarget);
  const plannedNew = Math.min(unseen, Math.max(0, cfg.dailyTarget - plannedDue));

  return {
    total,
    learned,
    due,
    unseen,
    mastered: masteredNoSchedule,
    streak,
    forecast,
    plannedDue,
    plannedNew,
    plannedTotal: plannedDue + plannedNew,
    dueDeferred: Math.max(0, due - plannedDue),
    dailyTarget: cfg.dailyTarget,
    shortfall: Math.max(0, cfg.dailyTarget - (plannedDue + plannedNew)),
    config: cfg,
  };
}
