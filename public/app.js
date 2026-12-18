/* global window, document, fetch, speechSynthesis, SpeechSynthesisUtterance */

const viewEl = document.querySelector('#view');
const toastEl = document.querySelector('#toast');

const app = {
  data: null,
  view: 'home',
  flipped: false,
  busy: false,
  importText: '',
  importFilename: '',
  calendarMonth: null,
  calendarSelected: null,
};

let speechTimer = null;
let preferredVoice = null;

const IDLE_LIMIT_MS = 60 * 1000;
const CARD_TIME_CAP_MS = 30 * 60 * 1000;

const studyTimer = {
  cardId: null,
  startedAt: 0,
  accumulated: 0,
  lastActivity: 0,
  hidden: false,
  idle: false,
  interval: null,
};

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function parseISO(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0, 0);
}

function isoDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(iso, days) {
  const date = parseISO(iso);
  date.setDate(date.getDate() + days);
  return isoDate(date);
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [, m, d] = String(iso).split('-');
  return `${Number(m)} 月 ${Number(d)} 日`;
}

function fmtDateFull(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).split('-');
  return `${y} 年 ${Number(m)} 月 ${Number(d)} 日`;
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  if (total < 1000) return '0 秒';
  const seconds = Math.floor(total / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

function fmtMonth(monthKey) {
  const [y, m] = String(monthKey).split('-').map(Number);
  return `${y} 年 ${m} 月`;
}

function fmtCalendarDetail(iso) {
  if (!iso) return '';
  return `${fmtDate(iso)} · ${weekday(iso)}`;
}

function weekday(iso) {
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  return names[parseISO(iso).getDay()];
}

function relativeDay(iso, today) {
  if (!iso) return '';
  if (iso === today) return '今天';
  if (iso === addDays(today, 1)) return '明天';
  if (iso === addDays(today, 2)) return '后天';
  return weekday(iso);
}

function greeting() {
  const hour = new Date().getHours();
  if (hour < 6) return '夜深了';
  if (hour < 12) return '早上好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

async function api(path, options = {}) {
  if (typeof window !== 'undefined' && typeof window.__CET_PWA_API__ === 'function') {
    const data = await window.__CET_PWA_API__(path, options);
    if (!data || data.ok === false) throw new Error(data?.error || '本地操作失败');
    return data;
  }
  const response = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error('服务器返回了无法解析的内容');
  }
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || `请求失败（${response.status}）`);
  }
  return data;
}

let toastTimer = null;
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove('show'), 3400);
}

async function loadState() {
  app.data = await api('/api/state');
  return app.data;
}

function applySessionResponse(payload) {
  if (!app.data || !payload?.session) return;
  app.data.session = payload.session;
  app.data.cards = { ...(app.data.cards || {}), ...(payload.cards || {}) };
  if (payload.archived) {
    app.data.todayCompleted = true;
    app.data.practiceAvailable = true;
  }
}

function currentCard() {
  const session = app.data?.session;
  if (!session || session.phase !== 'card') return null;
  return app.data.cards?.[session.currentWordId] || null;
}

function isStudyCard() {
  return app.view === 'study' && app.data?.session?.phase === 'card';
}

function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function effectiveStudyMs() {
  const running = studyTimer.startedAt
    ? Math.min(nowMs() - studyTimer.startedAt, IDLE_LIMIT_MS)
    : 0;
  return Math.min(CARD_TIME_CAP_MS, studyTimer.accumulated + running);
}

function pauseStudyTimer() {
  if (studyTimer.startedAt) {
    studyTimer.accumulated += Math.min(nowMs() - studyTimer.startedAt, IDLE_LIMIT_MS);
    studyTimer.startedAt = 0;
  }
}

function resetStudyTimer(cardId) {
  window.clearInterval(studyTimer.interval);
  studyTimer.cardId = cardId;
  studyTimer.accumulated = 0;
  studyTimer.startedAt = nowMs();
  studyTimer.lastActivity = studyTimer.startedAt;
  studyTimer.hidden = document.hidden;
  studyTimer.idle = false;
  studyTimer.interval = window.setInterval(() => {
    if (!studyTimer.startedAt) return;
    const now = nowMs();
    if (now - studyTimer.lastActivity >= IDLE_LIMIT_MS) {
      studyTimer.accumulated += Math.min(now - studyTimer.startedAt, IDLE_LIMIT_MS);
      studyTimer.startedAt = 0;
      studyTimer.idle = true;
    }
  }, 5000);
}

function resumeStudyTimer() {
  if (!isStudyCard() || studyTimer.startedAt || studyTimer.hidden) return;
  studyTimer.idle = false;
  studyTimer.startedAt = nowMs();
  studyTimer.lastActivity = nowMs();
}

function touchStudyTimer() {
  if (!isStudyCard()) return;
  studyTimer.lastActivity = nowMs();
  if (studyTimer.hidden) return;
  if (studyTimer.idle || !studyTimer.startedAt) {
    resumeStudyTimer();
  }
}

function stopStudyTimer() {
  pauseStudyTimer();
  window.clearInterval(studyTimer.interval);
  studyTimer.interval = null;
  studyTimer.cardId = null;
}

function render() {
  if (!app.data) {
    viewEl.innerHTML = `
      <div class="loading">
        <span class="spinner" aria-hidden="true"></span>
        <p>正在打开今天的词…</p>
      </div>`;
    return;
  }

  document.querySelectorAll('[data-nav-key]').forEach((button) => {
    const key = button.dataset.navKey;
    button.classList.toggle(
      'active',
      key === app.view || (key === 'home' && app.view === 'study'),
    );
  });

  if (app.view === 'study') {
    renderStudy();
  } else if (app.view === 'settings') {
    renderSettings();
  } else if (app.view === 'import') {
    renderImport();
  } else if (app.view === 'calendar') {
    renderCalendar();
  } else {
    renderHome();
  }
}

/* ------------------------------------------------------------------ */
/* 首页                                                                */
/* ------------------------------------------------------------------ */

function renderHome() {
  const { stats, plan, session, today } = app.data;
  const active = Boolean(session && session.phase !== 'finished');
  const completed = Boolean(session && session.phase === 'finished');
  const empty = !active && !completed && plan.plannedTotal === 0;

  let primaryLabel = '开始今日复习';
  let primaryAction = 'start';
  if (active) {
    primaryLabel = `继续复习 · 剩余 ${session.remaining}`;
    primaryAction = 'open-study';
  } else if (completed) {
    primaryLabel = '查看今日总结';
    primaryAction = 'view-summary';
  }

  const remaining = active ? session.remaining : completed ? 0 : plan.plannedTotal;
  const reviewed = active ? session.reviewed || 0 : 0;
  const pct = active
    ? reviewed + remaining > 0
      ? Math.round((reviewed / (reviewed + remaining)) * 100)
      : 0
    : completed
      ? 100
      : 0;

  const title = empty
    ? `今天，<span class="keep">没有排期</span>。`
    : active
      ? `把今天的词，<em class="keep">再过一遍</em>。`
      : completed
        ? `今天的词，<em class="keep">收好了</em>。`
        : `今天，<span class="keep">记住</span> <em>${plan.plannedTotal}</em> 个词。`;

  const subtitle = active
    ? `队列里还有 ${remaining} 个词，已评 ${reviewed} 次。不会词隔 2 张回来，模糊词隔 4 张回来；良好后移出今日队列。`
    : completed
      ? `今天复习了 ${session.summary?.reviewed || 0} 次，${session.summary?.uniqueWords || 0} 个词；其中 ${session.summary?.masteredCount || 0} 个最终达到良好。可以补测，也可以休息。`
      : empty
        ? stats.unseen > 0
          ? `今天没有到期复习，每日总量为 ${plan.dailyTarget} 个。去设置里调整每日总量，或去词库换一本词表。`
          : '今天没有到期复习，也没有待学新词。去词库导入一些词，或者调整每日总量。'
        : `到期复习 ${plan.plannedDue} 个，补新词 ${plan.plannedNew} 个，共 ${plan.plannedTotal} 个${plan.deferredDue ? `；另有 ${plan.deferredDue} 个到期词顺延` : ''}。`;

  viewEl.innerHTML = `
    <section class="hero">
      <div class="hero-copy">
        <span class="eyebrow">${esc(greeting())} · ${esc(fmtDateFull(today))}</span>
        <h1>${title}</h1>
        <p class="lede">${esc(subtitle)}</p>
        <div class="hero-actions">
          ${
            empty
              ? `<button type="button" class="btn primary" data-nav="import">导入词库</button>
                 <button type="button" class="btn ghost" data-nav="settings">调整计划</button>`
              : `<button type="button" class="btn primary" data-action="${primaryAction}">${esc(primaryLabel)}</button>
                 ${
                   completed && app.data.practiceAvailable
                     ? '<button type="button" class="btn ghost" data-action="practice">补测今天练过的词</button>'
                     : '<button type="button" class="btn ghost" data-nav="settings">调整今日计划</button>'
                 }`
          }
        </div>
      </div>
      <div class="hero-aside">
        <div class="day-orb" style="--pct:${pct}">
          <div class="day-orb-inner">
            <b>${empty ? 0 : remaining}</b>
            <span>${active ? '队列剩余' : completed ? '今日已完成' : '今日计划'}</span>
          </div>
        </div>
      </div>
    </section>

    <section class="stat-grid" aria-label="今日概况">
      <div class="stat"><span>今日到期</span><b>${stats.due}</b><small>${plan.plannedDue} 个进入今日</small></div>
      <div class="stat"><span>待学新词</span><b>${stats.unseen}</b><small>今日补 ${plan.plannedNew} 个</small></div>
      <div class="stat"><span>累计学过</span><b>${stats.learned}</b><small>词库共 ${stats.total} 个</small></div>
      <div class="stat"><span>连续复习</span><b>${stats.streak}</b><small>完成一轮记一天</small></div>
    </section>

    <div class="home-grid">
      <section class="panel plan-card">
        <div class="panel-head">
          <h2>今日安排</h2>
          <span class="pill">动态队列</span>
        </div>
        <div class="plan-rows">
          <div class="plan-row">
            <span>复习</span>
            <b>${plan.plannedDue}</b>
            <small>到期 ${stats.due} 个${plan.deferredDue ? `，另有 ${plan.deferredDue} 个顺延` : ''}</small>
          </div>
          <div class="plan-row">
            <span>新词</span>
            <b>${plan.plannedNew}</b>
            <small>词库还剩 ${stats.unseen} 个未学</small>
          </div>
          <div class="plan-row">
            <span>合计</span>
            <b>${plan.plannedTotal}</b>
            <small>${plan.shortfall ? `词库不足，差 ${plan.shortfall} 个` : `每日总量 ${plan.dailyTarget} 个`}</small>
          </div>
        </div>
        <p class="fine">
          良好默认不排期；模棱两可排到 ${esc(fmtDate(addDays(today, 3)))}；不会排到 ${esc(fmtDate(addDays(today, 1)))}。
          每天固定 ${plan.dailyTarget} 个：先排到期词，不足才补新词；到期超过 ${plan.dailyTarget} 个时，余下顺延到明天。
          新词按近五年真题词频加权随机，高频优先但不按顺序。
        </p>
      </section>

      <section class="panel forecast-card">
        <div class="panel-head">
          <h2>未来 7 天</h2>
          <span class="pill">到期预报</span>
        </div>
        ${renderForecast(stats.forecast, today)}
      </section>
    </div>

    ${renderRecent(app.data.history)}
  `;
}

function renderForecast(forecast, today) {
  const max = Math.max(1, ...forecast.map((item) => item.count));
  return `
    <div class="forecast">
      ${forecast
        .map((item, index) => {
          const height = Math.max(4, Math.round((item.count / max) * 76));
          const label = index === 0 ? '今天' : index === 1 ? '明天' : weekday(item.date);
          return `
            <div class="forecast-day ${index === 0 ? 'today' : ''}" title="${esc(fmtDate(item.date))}：${item.count} 个">
              <span class="forecast-count">${item.count}</span>
              <div class="forecast-bar-wrap">
                <div class="forecast-bar" style="height:${height}px"></div>
              </div>
              <span class="forecast-label">${esc(label)}</span>
            </div>`;
        })
        .join('')}
    </div>`;
}

function renderRecent(history) {
  const rows = (history || [])
    .filter((item) => item.summary)
    .map((item) => {
      const summary = item.summary;
      const counts = summary.finalCounts || { good: 0, fuzzy: 0, again: 0 };
      return `
        <div class="recent-row">
          <div>
            <b>${esc(fmtDate(item.date))}</b>
            <span class="muted"> · ${item.mode === 'practice' ? '补测' : '每日复习'} · 复习 ${summary.reviewed ?? summary.passes ?? 0} 次</span>
          </div>
          <div class="mini-counts">
            <span class="mini-count good">${counts.good} 良好</span>
            <span class="mini-count fuzzy">${counts.fuzzy} 模糊</span>
            <span class="mini-count again">${counts.again} 不会</span>
          </div>
        </div>`;
    })
    .join('');

  if (!rows) return '';
  return `
    <section class="panel recent">
      <div class="panel-head">
        <h2>最近几天</h2>
        <span class="pill">只看最近 7 天</span>
      </div>
      <div class="recent-list">${rows}</div>
    </section>`;
}

/* ------------------------------------------------------------------ */
/* 学习页                                                              */
/* ------------------------------------------------------------------ */

function renderStudy() {
  const session = app.data.session;
  if (!session) {
    app.view = 'home';
    renderHome();
    return;
  }
  if (session.phase === 'finished') {
    stopStudyTimer();
    renderFinalSummary(session);
    return;
  }

  const card = currentCard();
  if (!card) {
    viewEl.innerHTML = `
      <div class="empty">
        <div class="empty-mark">?</div>
        <h1>这张卡片走丢了</h1>
        <p>刷新一下页面，或者回到首页重新开始。</p>
        <div class="actions"><button type="button" class="btn primary" data-nav="home">回到首页</button></div>
      </div>`;
    return;
  }

  if (studyTimer.cardId !== card.id) resetStudyTimer(card.id);

  const remaining = session.remaining;
  const reviewed = session.reviewed || 0;
  const total = reviewed + remaining;
  const progress = total > 0 ? Math.round((reviewed / total) * 100) : 0;
  const modeLabel = session.mode === 'practice' ? '补测' : '每日复习';
  const attemptLabel = session.currentAttempt > 1 ? ` · 第 ${session.currentAttempt} 次出现` : '';

  viewEl.innerHTML = `
    <div class="study-shell">
      <div class="study-top">
        <button type="button" class="icon-btn" data-nav="home" aria-label="退出学习，回到首页">←</button>
        <div class="study-meta">
          <span class="pill">${modeLabel} · 剩余 ${remaining}</span>
          <span>已评 ${reviewed} 次</span>
        </div>
        <button type="button" class="icon-btn" data-action="speak" aria-label="朗读单词">♪</button>
      </div>
      <div class="progress-track" aria-hidden="true">
        <div class="progress-fill" style="width:${progress}%"></div>
      </div>

      <div class="card-scene">
        <div class="flashcard ${app.flipped ? 'flipped' : ''}" id="flashcard" role="button" tabindex="0"
          aria-label="单词卡片，${app.flipped ? '已翻到背面' : '点击翻面'}" aria-pressed="${app.flipped}">
          <div class="face front">
            <span class="card-badge">${esc(card.level || 'CUSTOM')}${esc(attemptLabel)}</span>
            <div class="word">${esc(card.word)}</div>
            <div class="card-hint">点击卡片 / 空格 翻面</div>
          </div>
          <div class="face back">
            <span class="card-badge">中文释义</span>
            <div class="back-scroll">
              <div class="meaning ${card.meaning.length < 42 ? 'short' : ''}">${esc(card.meaning)}</div>
              ${renderBackMeta(card)}
            </div>
            <div class="card-hint">1 良好 · 2 模棱两可 · 3 不会</div>
          </div>
        </div>
      </div>

      <div class="grade-row ${app.flipped ? 'visible' : ''}" id="grade-row" aria-hidden="${!app.flipped}">
        <button type="button" class="grade-btn good" data-grade="good" ${app.busy ? 'disabled' : ''}>
          <span class="grade-icon">✓</span><span>良好</span><kbd>1</kbd>
        </button>
        <button type="button" class="grade-btn fuzzy" data-grade="fuzzy" ${app.busy ? 'disabled' : ''}>
          <span class="grade-icon">~</span><span>模棱两可</span><kbd>2</kbd>
        </button>
        <button type="button" class="grade-btn again" data-grade="again" ${app.busy ? 'disabled' : ''}>
          <span class="grade-icon">×</span><span>不会</span><kbd>3</kbd>
        </button>
      </div>

      <div class="study-foot">
        <span id="study-hint">${app.flipped ? '按你的第一感觉选择，队列会立即更新' : '先回想中文意思，再翻面'}</span>
        <button type="button" data-action="abandon">结束今日</button>
      </div>
    </div>`;
}

function renderBackMeta(card) {
  const frequency = card.frequency || {};
  const total = Number(frequency.total) || 0;
  const phrases = Array.isArray(card.phrases) ? card.phrases.slice(0, 4) : [];
  const sourceClass = (source) =>
    source === '真题' ? 'source-exam' : source === '词典' ? 'source-dict' : 'source-auto';
  const details = total
    ? `${Number(frequency.documents) || 0} 套试卷 · ${Number(frequency.months) || 0} 个月份${
        frequency.rank ? ` · 词频排名 ${frequency.rank}` : ''
      }`
    : '2020–2025 真题未出现 · 按大纲词表收录';

  return `
    <div class="back-meta">
      <div class="freq-line">
        <span class="meta-label">真题词频</span>
        <b>${total}</b><span class="freq-unit">次</span>
        <small>${esc(details)}</small>
      </div>
      ${
        card.examSentence
          ? `<div class="exam-box">
               <span class="meta-label">真题语境</span>
               <p>${esc(card.examSentence)}</p>
             </div>`
          : ''
      }
      ${
        phrases.length
          ? `<div class="phrase-box">
               <span class="meta-label">相关词组</span>
               <ul>${phrases
                 .map(
                   (phrase) => `<li>
                     <span class="phrase-text">${esc(phrase.text)}</span>
                     ${phrase.gloss ? `<span class="phrase-gloss">${esc(phrase.gloss)}</span>` : ''}
                     <em class="${sourceClass(phrase.source)}">${esc(phrase.source)}</em>
                   </li>`,
                 )
                 .join('')}</ul>
             </div>`
          : ''
      }
    </div>`;
}

function flipCard() {
  if (!isStudyCard() || app.busy) return;
  touchStudyTimer();
  app.flipped = !app.flipped;
  const card = document.querySelector('#flashcard');
  const row = document.querySelector('#grade-row');
  if (card) {
    card.classList.toggle('flipped', app.flipped);
    card.setAttribute('aria-pressed', String(app.flipped));
    card.setAttribute('aria-label', app.flipped ? '单词卡片，已翻到背面' : '单词卡片，点击翻面');
  }
  if (row) {
    row.classList.toggle('visible', app.flipped);
    row.setAttribute('aria-hidden', String(!app.flipped));
  }
  const hint = document.querySelector('#study-hint');
  if (hint) {
    hint.textContent = app.flipped
      ? '按你的第一感觉选择，队列会立即更新'
      : '先回想中文意思，再翻面';
  }

  if (!app.flipped) {
    // 翻回正面：取消尚未开始的朗读，也停止正在读的词。
    clearTimeout(speechTimer);
    speechTimer = null;
    if ('speechSynthesis' in window && window.speechSynthesis.speaking) {
      window.speechSynthesis.cancel();
    }
    return;
  }
  scheduleSpeech();
}

function loadVoices() {
  if (!('speechSynthesis' in window)) return;
  const voices = window.speechSynthesis.getVoices().filter((voice) => /^en/i.test(voice.lang));
  preferredVoice =
    voices.find(
      (voice) =>
        /^en-US/i.test(voice.lang) &&
        /(Aria|Jenny|Samantha|Google US English|Microsoft|Natural)/i.test(voice.name),
    ) ||
    voices.find((voice) => /^en-US/i.test(voice.lang)) ||
    voices[0] ||
    null;
}

function scheduleSpeech() {
  clearTimeout(speechTimer);
  speechTimer = null;
  if (!app.data?.config.speech || !('speechSynthesis' in window)) return;
  if (!preferredVoice) loadVoices();

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const delay = reduced ? 0 : 470;
  speechTimer = window.setTimeout(() => {
    speechTimer = null;
    if (app.flipped && isStudyCard()) speakCurrent();
  }, delay);
}

function speakCurrent() {
  const card = currentCard();
  if (!card) return;
  if (!('speechSynthesis' in window)) {
    toast('当前浏览器不支持语音朗读');
    return;
  }
  clearTimeout(speechTimer);
  speechTimer = null;
  try {
    const synth = window.speechSynthesis;
    if (!preferredVoice) loadVoices();
    if (synth.speaking || synth.pending) synth.cancel();
    const utterance = new SpeechSynthesisUtterance(card.word);
    utterance.lang = 'en-US';
    utterance.rate = 0.95;
    utterance.pitch = 1;
    if (preferredVoice) utterance.voice = preferredVoice;
    synth.speak(utterance);
    if (synth.paused) synth.resume();
  } catch {
    toast('朗读失败');
  }
}

function stopSpeech() {
  clearTimeout(speechTimer);
  speechTimer = null;
  if ('speechSynthesis' in window && window.speechSynthesis.speaking) {
    window.speechSynthesis.cancel();
  }
}

function gradeMessage(payload) {
  if (payload.grade === 'good') {
    if (payload.retained) return `已掌握 · 仍保留 ${fmtDate(payload.nextReview)} 的复习`;
    if (payload.nextReview) return `已掌握 · ${fmtDate(payload.nextReview)} 兜底复习`;
    return '已掌握 · 按设置不再排期';
  }
  if (payload.dateKept) {
    return `已记录 · 沿用今天第一次的日期：${fmtDate(payload.nextReview)}`;
  }
  if (payload.grade === 'fuzzy') {
    return `记下了 · ${fmtDate(payload.nextReview)} 再复习`;
  }
  return `记下了 · 明天（${fmtDate(payload.nextReview)}）复习`;
}

async function gradeCard(grade) {
  if (!isStudyCard() || !app.flipped || app.busy) return;
  const session = app.data.session;
  const card = currentCard();
  if (!card) return;

  stopSpeech();
  app.busy = true;
  document.querySelectorAll('[data-grade]').forEach((button) => {
    button.disabled = true;
  });

  try {
    const payload = await api('/api/session/grade', {
      method: 'POST',
      body: {
        sessionId: session.id,
        wordId: card.id,
        grade,
        elapsedMs: Math.round(effectiveStudyMs()),
      },
    });
    applySessionResponse(payload);
    toast(gradeMessage(payload));

    if (payload.session.phase === 'finished') {
      stopStudyTimer();
      await loadState();
      app.view = 'study';
      app.flipped = false;
      app.busy = false;
      render();
    } else {
      app.flipped = false;
      app.busy = false;
      render();
    }
  } catch (error) {
    toast(error.message);
    document.querySelectorAll('[data-grade]').forEach((button) => {
      button.disabled = false;
    });
  } finally {
    app.busy = false;
  }
}

function renderFinalSummary(session) {
  const summary = session.summary;
  if (!summary) {
    app.view = 'home';
    renderHome();
    return;
  }

  const counts = summary.finalCounts || { good: 0, fuzzy: 0, again: 0 };
  const records = Array.isArray(summary.records) ? summary.records : [];
  const mastered = summary.masteredCount ?? counts.good;
  const notMastered =
    summary.notMasteredCount ?? Math.max(0, (summary.uniqueWords || records.length) - mastered);
  const pending = summary.pendingCount || 0;
  const distribution = summary.masteryDistribution || {};
  const distributionKeys = Object.keys(distribution)
    .map(Number)
    .filter((key) => Number.isFinite(key))
    .sort((a, b) => a - b);

  const title = summary.abandoned
    ? '今天，<span class="keep">先到这里</span>。'
    : notMastered === 0
      ? '今天，<span class="keep">全部掌握</span>。'
      : `今天，还有 <em>${notMastered}</em> 个词没掌握。`;

  const subtitle = summary.abandoned
    ? `已评 ${summary.uniqueWords || 0} 个词，还有 ${pending} 个排队词没来得及评。已评过的词都保存了。`
    : summary.uniqueWords === 0
      ? '这一轮还没有评到词。'
      : `共复习 ${summary.reviewed || 0} 次，${summary.uniqueWords} 个词；${mastered} 个最终达到良好，${notMastered} 个还没。`;

  viewEl.innerHTML = `
    <div class="study-shell">
      <div class="summary-hero">
        <div class="summary-mark">${summary.abandoned ? '…' : notMastered ? '↻' : '✓'}</div>
        <span class="eyebrow">${esc(fmtDate(session.date))} · ${session.mode === 'practice' ? '补测' : '每日复习'}</span>
        <h1>${title}</h1>
        <p>${esc(subtitle)}</p>
      </div>

      <div class="summary-grid">
        <div class="summary-tile good"><b>${counts.good}</b><span>最终良好</span></div>
        <div class="summary-tile fuzzy"><b>${counts.fuzzy}</b><span>最终模糊</span></div>
        <div class="summary-tile again"><b>${counts.again}</b><span>最终不会</span></div>
      </div>

      <div class="summary-panel panel">
        <div class="panel-head">
          <h2>今天复习了几次</h2>
          <span class="pill">共 ${summary.reviewed || 0} 次 · ${summary.uniqueWords || 0} 个词</span>
        </div>
        ${
          mastered > 0
            ? summary.averageAttempts != null
              ? `<p class="fine">平均 ${summary.averageAttempts} 次达到良好。</p>
                 <div class="pass-chips">
                   ${distributionKeys
                     .map(
                       (attempts) =>
                         `<span class="pass-chip">${attempts} 次掌握：${distribution[attempts]} 个</span>`,
                     )
                     .join('')}
                 </div>`
              : `<p class="fine">${mastered} 个词达到良好。</p>`
            : '<p class="fine">今天还没有词达到良好。</p>'
        }
        ${
          summary.retainedCount
            ? `<p class="fine" style="margin-top:12px">其中 ${summary.retainedCount} 个词当天先按了非良好、后来改为良好；按规则仍保留第一次设置的未来复习日期，用于巩固。</p>`
            : ''
        }
        ${
          summary.scheduledCount
            ? `<p class="fine">${summary.scheduledCount} 个词保留了未来复习日期。</p>`
            : ''
        }
      </div>

      ${
        records.length
          ? `<section class="panel summary-panel">
              <div class="panel-head">
                <h2>每个词的次数</h2>
                <span class="pill">未掌握优先，再按次数</span>
              </div>
              <div class="word-list">
                ${records
                  .map((record) => {
                    const tone = record.mastered
                      ? 'good'
                      : record.finalGrade === 'again'
                        ? 'again'
                        : 'fuzzy';
                    const label = record.mastered
                      ? '已掌握'
                      : record.finalGrade === 'again'
                        ? '不会'
                        : '模糊';
                    return `
                      <div class="word-row">
                        <div class="word-row-main">
                          <div class="word-row-word">${esc(record.word)}</div>
                          <div class="word-row-meaning">${esc(record.meaning)}</div>
                        </div>
                        <div class="word-row-side">
                          <span class="tag ${tone}">${label}</span>
                          <span class="attempt-count">评了 ${record.attempts} 次</span>
                          <span class="muted" style="font-size:10.5px">${
                            record.nextReview ? `${esc(fmtDate(record.nextReview))} 复习` : '不排期'
                          }</span>
                        </div>
                      </div>`;
                  })
                  .join('')}
              </div>
            </section>`
          : ''
      }

      ${
        summary.abandoned && pending
          ? `<p class="fine" style="text-align:center;margin-top:10px">还有 ${pending} 个词在今日队列里没来得及评，它们仍然到期，明天会重新出现。</p>`
          : ''
      }

      <div class="actions">
        ${
          app.data.practiceAvailable
            ? '<button type="button" class="btn primary" data-action="practice">补测今天练过的词</button>'
            : ''
        }
        <button type="button" class="btn ghost" data-action="home">回到首页</button>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 日历                                                                */
/* ------------------------------------------------------------------ */

function calendarTotal(stat) {
  const counts = stat?.firstGrades || { good: 0, fuzzy: 0, again: 0 };
  return (counts.good || 0) + (counts.fuzzy || 0) + (counts.again || 0);
}

function fmtCompactDuration(ms) {
  const total = Math.max(0, Number(ms) || 0);
  if (total < 60 * 1000) return `${Math.round(total / 1000)}s`;
  const minutes = Math.round(total / 60000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
}

function monthShift(delta) {
  const current = app.calendarMonth || app.data.today.slice(0, 7);
  const [y, m] = current.split('-').map(Number);
  const date = new Date(y, m - 1 + delta, 1, 12);
  app.calendarMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  app.calendarSelected = null;
  render();
}

function renderCalendar() {
  const today = app.data.today;
  const createdAt = (app.data.createdAt || today).slice(0, 10);
  const monthKey = app.calendarMonth || today.slice(0, 7);
  app.calendarMonth = monthKey;
  if (!app.calendarSelected && monthKey === today.slice(0, 7)) {
    app.calendarSelected = today;
  }

  const [year, month] = monthKey.split('-').map(Number);
  const daysInMonth = new Date(year, month, 0).getDate();
  const leading = (new Date(year, month - 1, 1, 12).getDay() + 6) % 7;
  const stats = app.data.dailyStats || {};
  const monthEntries = Object.entries(stats)
    .filter(([date]) => date.startsWith(`${monthKey}-`))
    .sort(([a], [b]) => a.localeCompare(b));

  const monthTotals = monthEntries.reduce(
    (acc, [, stat]) => {
      acc.studyMs += Number(stat.studyMs) || 0;
      acc.good += stat.firstGrades?.good || 0;
      acc.fuzzy += stat.firstGrades?.fuzzy || 0;
      acc.again += stat.firstGrades?.again || 0;
      if (calendarTotal(stat) > 0 || Number(stat.studyMs) > 0) acc.activeDays += 1;
      return acc;
    },
    { studyMs: 0, good: 0, fuzzy: 0, again: 0, activeDays: 0 },
  );

  const cells = [];
  for (let i = 0; i < leading; i += 1) cells.push('<span class="cal-cell blank" aria-hidden="true"></span>');
  for (let day = 1; day <= daysInMonth; day += 1) {
    const iso = `${monthKey}-${String(day).padStart(2, '0')}`;
    const stat = stats[iso];
    const total = calendarTotal(stat);
    const hasData = total > 0 || Number(stat?.studyMs) > 0;
    const beforeStart = iso < createdAt;
    const isFuture = iso > today;
    const isToday = iso === today;
    const isSelected = iso === app.calendarSelected;
    const counts = stat?.firstGrades || { good: 0, fuzzy: 0, again: 0 };
    cells.push(`
      <button type="button"
        class="cal-cell ${hasData ? 'has-data' : ''} ${isToday ? 'today' : ''} ${isSelected ? 'selected' : ''} ${beforeStart ? 'before-start' : ''}"
        data-action="cal-select" data-date="${iso}"
        ${isFuture ? 'disabled' : ''}
        aria-label="${esc(fmtCalendarDetail(iso))}${hasData ? `，学习 ${fmtDuration(stat.studyMs)}` : '，无记录'}">
        <span class="cal-num">${day}</span>
        ${
          hasData
            ? `<span class="cal-time">${esc(fmtCompactDuration(stat.studyMs))}</span>
               <span class="cal-counts">
                 <i class="good">${counts.good || 0}</i>
                 <i class="fuzzy">${counts.fuzzy || 0}</i>
                 <i class="again">${counts.again || 0}</i>
               </span>`
            : ''
        }
      </button>`);
  }

  const selectedStat = stats[app.calendarSelected] || null;
  const selectedCounts = selectedStat?.firstGrades || { good: 0, fuzzy: 0, again: 0 };

  viewEl.innerHTML = `
    <div class="page-head calendar-head">
      <span class="eyebrow">日历</span>
      <h1>每一天，都算数。</h1>
      <p>从 ${esc(fmtDateFull(createdAt))} 开始记录。每天只记两件事：有效学习时长，和每个词当天的第一次评级。</p>
    </div>

    <div class="calendar-layout">
      <section class="panel calendar-panel">
        <div class="calendar-toolbar">
          <button type="button" class="icon-btn" data-action="cal-prev" aria-label="上个月">←</button>
          <h2>${esc(fmtMonth(monthKey))}</h2>
          <div class="calendar-tools">
            <button type="button" class="btn ghost small" data-action="cal-today">回到本月</button>
            <button type="button" class="icon-btn" data-action="cal-next" aria-label="下个月" ${
              monthKey >= today.slice(0, 7) ? 'disabled' : ''
            }>→</button>
          </div>
        </div>

        <div class="calendar-weekdays" aria-hidden="true">
          ${['一', '二', '三', '四', '五', '六', '日'].map((day) => `<span>${day}</span>`).join('')}
        </div>
        <div class="calendar-grid" role="grid" aria-label="${esc(fmtMonth(monthKey))} 学习记录">
          ${cells.join('')}
        </div>

        <div class="calendar-summary">
          <div><span>本月学习</span><b>${esc(fmtDuration(monthTotals.studyMs))}</b></div>
          <div><span>学习天数</span><b>${monthTotals.activeDays} 天</b></div>
          <div class="month-grades">
            <span>本月首次评级</span>
            <b><i class="good">${monthTotals.good}</i> 良好</b>
            <b><i class="fuzzy">${monthTotals.fuzzy}</i> 模糊</b>
            <b><i class="again">${monthTotals.again}</i> 不会</b>
          </div>
        </div>
      </section>

      <section class="panel calendar-detail">
        ${
          selectedStat
            ? `<div class="panel-head">
                 <h2>${esc(fmtCalendarDetail(app.calendarSelected))}</h2>
                 <span class="pill">${calendarTotal(selectedStat)} 个词</span>
               </div>
               <div class="detail-time">
                 <span>有效学习时长</span>
                 <b>${esc(fmtDuration(selectedStat.studyMs))}</b>
               </div>
               <div class="detail-grades">
                 <div class="detail-grade good"><span>良好</span><b>${selectedCounts.good || 0}</b></div>
                 <div class="detail-grade fuzzy"><span>模棱两可</span><b>${selectedCounts.fuzzy || 0}</b></div>
                 <div class="detail-grade again"><span>不会</span><b>${selectedCounts.again || 0}</b></div>
               </div>
               <p class="fine">只统计每个词当天的第一次评级；后续重复不会重复计数。学习时长不含切后台和连续 1 分钟无操作的时间。</p>`
            : `<div class="calendar-detail-empty">
                 <span class="empty-mark">日</span>
                 <h2>点一天看看</h2>
                 <p>有记录的日期会显示学习时长和三档首次评级。</p>
               </div>`
        }
      </section>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 设置                                                                */
/* ------------------------------------------------------------------ */

function renderSettings() {
  const config = app.data.config;
  const vocab = app.data.vocab;

  viewEl.innerHTML = `
    <div class="page-head">
      <span class="eyebrow">设置</span>
      <h1>按自己的节奏来。</h1>
      <p>这些设置保存在本地，影响之后新开始的复习轮。改完点“保存设置”即可。</p>
    </div>

    <div class="settings-stack">
      <section class="panel settings-card">
        <h2>复习规则</h2>
        <p class="fine">三档自评对应的间隔是固定的：不会 +1 天，模棱两可 +3 天；良好默认不排期。</p>

        <div class="field">
          <div class="field-label">
            <b>当天重复方式</b>
            <span>不会词隔 2 张回来，模糊词隔 4 张回来；不设次数上限，直到按良好移出今日队列。</span>
          </div>
          <span class="tag neutral">动态队列</span>
        </div>

        <div class="field">
          <div class="field-label">
            <b>良好后的远期兜底</b>
            <span>0 = 按你的规则不排期；设置 90/180 天可让“良好”的词以后再现一次。</span>
          </div>
          <div class="field-control">
            <input id="cfg-good-fallback" type="number" min="0" max="3650" step="1" value="${config.goodFallbackDays}" />
            <span class="muted">天</span>
          </div>
        </div>

        <div class="field">
          <div class="field-label">
            <b>每天总词量</b>
            <span>先排到期词；到期不足 Y 个时，用高频新词补齐。到期超过 Y 个时，余下顺延到明天。</span>
          </div>
          <div class="field-control">
            <input id="cfg-daily-target" type="number" min="1" max="200" step="1" value="${config.dailyTarget}" />
            <span class="muted">个</span>
          </div>
        </div>

        <div class="field">
          <div class="field-label">
            <b>翻面后自动朗读</b>
            <span>翻面动画结束后自动读美音；也可以随时点右上角的音符按钮。</span>
          </div>
          <label class="switch">
            <input id="cfg-speech" type="checkbox" ${config.speech ? 'checked' : ''} />
            <span class="switch-track" aria-hidden="true"></span>
          </label>
        </div>

        <div class="settings-actions">
          <button type="button" class="btn primary" data-action="save-config">保存设置</button>
        </div>
      </section>

      <section class="panel settings-card">
        <h2>数据</h2>
        <p class="fine">${window.__CET_PWA__ ? '进度只保存在这台设备的浏览器里，不会同步到电脑；建议偶尔导出一次备份。' : '进度在 data/progress.json；建议偶尔导出一次备份。词库在 data/vocab.json。'}</p>

        <div class="data-row">
          <button type="button" class="btn ghost small" data-action="export-progress">导出学习进度</button>
          <label class="btn ghost small">
            恢复学习进度
            <input id="restore-file" type="file" accept=".json,application/json" hidden />
          </label>
          <button type="button" class="btn danger small" data-action="reset">清空学习进度</button>
        </div>

        <div class="about-links">
          <span class="muted">当前词库 ${vocab.count} 条 · ${Object.entries(vocab.levels || {}).map(([level, count]) => `${esc(level)} ${count}`).join(' / ')}</span>
        </div>
        <div class="about-links">
          <a href="${esc(vocab.source?.url || '#')}" target="_blank" rel="noreferrer">词库来源</a>
          <a href="https://github.com/wangjiuyi543-ui/cet6-vocabulary" target="_blank" rel="noreferrer">真题词频来源</a>
          <a href="https://github.com/KyleBing/english-vocabulary/blob/master/LICENSE" target="_blank" rel="noreferrer">许可证说明</a>
          <span class="muted">${esc(vocab.source?.license || '')}</span>
        </div>
      </section>
    </div>`;
}

async function saveConfig() {
  const config = {
    goodFallbackDays: Number(document.querySelector('#cfg-good-fallback')?.value || 0),
    dailyTarget: Number(document.querySelector('#cfg-daily-target')?.value || 20),
    speech: Boolean(document.querySelector('#cfg-speech')?.checked),
  };
  try {
    const payload = await api('/api/config', { method: 'POST', body: config });
    app.data.config = payload.config;
    app.data.stats = payload.stats;
    toast('设置已保存');
    render();
  } catch (error) {
    toast(error.message);
  }
}

async function exportProgress() {
  try {
    if (window.__CET_PWA_API__) {
      const payload = await api('/api/export');
      const blob = new Blob([payload.content], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = payload.filename || 'cet-vocab-progress.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('进度备份已导出');
      return;
    }
    window.location.href = '/api/export';
  } catch (error) {
    toast(error.message);
  }
}

/* ------------------------------------------------------------------ */
/* 导入                                                                */
/* ------------------------------------------------------------------ */

function renderImport() {
  const vocab = app.data.vocab;
  viewEl.innerHTML = `
    <div class="page-head">
      <span class="eyebrow">词库</span>
      <h1>换一本词表，也可以。</h1>
      <p>内置 CET4 / CET6 共 ${vocab.count} 条。支持 JSON、CSV、TXT；合并会保留现有学习记录，替换会重建词库。</p>
    </div>

    <div class="settings-stack">
      <section class="panel import-card">
        <label class="drop-zone" id="drop-zone" for="import-file">
          <div>
            <b>把词表拖到这里，或点击选择文件</b>
            <span>JSON：数组或 { words: [...] }；CSV：word,meaning,example；TXT：每行“单词 + Tab/空格 + 释义”</span>
          </div>
          <input id="import-file" type="file" accept=".json,.csv,.txt,application/json,text/csv,text/plain" />
        </label>

        <textarea id="import-text" placeholder="也可以直接粘贴词表内容…">${esc(app.importText)}</textarea>
        <div class="import-preview" id="import-preview">${app.importText ? '已读取内容，点击下方“导入词库”' : '尚未选择文件'}</div>

        <div class="radio-row">
          <label><input type="radio" name="import-mode" value="merge" checked /> 合并（推荐，保留现有进度）</label>
          <label><input type="radio" name="import-mode" value="replace" /> 替换（重建词库，进行中的会话会结束）</label>
        </div>

        <div class="settings-actions">
          <button type="button" class="btn primary" data-action="do-import">导入词库</button>
          <button type="button" class="btn ghost" data-action="builtin">恢复内置 CET4/6 词库</button>
        </div>
      </section>

      <section class="panel settings-card">
        <h2>格式小抄</h2>
        <p class="fine">
          JSON 示例：<code>[{"word":"cancel","meaning":"v. 取消","example":"cancel the meeting"}]</code><br />
          CSV 示例：<code>word,meaning,example</code> 三列；TXT 示例：<code>cancel	v. 取消</code><br />
          兼容 KyleBing 的 <code>translations</code> / <code>phrases</code> 和 qwerty-learner 的 <code>name</code> / <code>trans</code> 字段。
        </p>
      </section>
    </div>`;
  updateImportPreview();
}

function updateImportPreview() {
  const preview = document.querySelector('#import-preview');
  if (!preview) return;
  const text = app.importText.trim();
  if (!text) {
    preview.textContent = '尚未选择文件';
    return;
  }
  let count = text.split(/\r?\n/).filter((line) => line.trim()).length;
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.words)
          ? parsed.words
          : Array.isArray(parsed.data)
            ? parsed.data
            : null;
      if (list) count = list.length;
    } catch {
      // 交给服务端报错，这里只显示字符数。
    }
  }
  preview.textContent = `已读取约 ${count} 行 / ${text.length} 字符${app.importFilename ? ` · ${app.importFilename}` : ''}`;
}

async function readImportFile(file) {
  if (!file) return;
  app.importFilename = file.name;
  app.importText = await file.text();
  const textarea = document.querySelector('#import-text');
  if (textarea) textarea.value = app.importText;
  updateImportPreview();
  toast(`已读取 ${file.name}`);
}

async function doImport() {
  const textarea = document.querySelector('#import-text');
  const content = (textarea?.value || app.importText || '').trim();
  if (!content) {
    toast('先选择文件或粘贴词表内容');
    return;
  }
  const mode =
    document.querySelector('input[name="import-mode"]:checked')?.value || 'merge';
  if (
    mode === 'replace' &&
    !window.confirm('替换词库会重建词表，并结束进行中的会话；只保留仍存在词条的学习记录。确定继续？')
  ) {
    return;
  }

  const button = document.querySelector('[data-action="do-import"]');
  if (button) button.disabled = true;
  try {
    const payload = await api('/api/import', {
      method: 'POST',
      body: {
        content,
        filename: app.importFilename,
        mode,
      },
    });
    app.importText = '';
    app.importFilename = '';
    await loadState();
    app.view = 'home';
    toast(`导入完成：新增 ${payload.added}，更新 ${payload.updated}，共 ${payload.total} 条`);
    render();
  } catch (error) {
    toast(error.message);
    if (button) button.disabled = false;
  }
}

async function restoreBuiltin() {
  if (!window.confirm('恢复内置 CET4/6 词库？现有学习记录中，词条仍存在的部分会保留。')) return;
  try {
    const payload = await api('/api/import/builtin', { method: 'POST', body: {} });
    await loadState();
    app.view = 'home';
    toast(`已恢复内置词库：${payload.total} 条`);
    render();
  } catch (error) {
    toast(error.message);
  }
}

async function restoreProgress(file) {
  if (!file) return;
  if (!window.confirm('用这个备份覆盖当前学习进度？当前进度会先被替换。')) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const payload = await api('/api/restore', {
      method: 'POST',
      body: parsed,
    });
    app.data = payload.state;
    app.view = 'home';
    toast('学习进度已恢复');
    render();
  } catch (error) {
    toast(`恢复失败：${error.message}`);
  }
}

async function resetProgress() {
  const answer = window.prompt('输入 RESET 清空所有学习进度（词库保留，设置保留）');
  if (answer !== 'RESET') {
    if (answer !== null) toast('没有清空');
    return;
  }
  try {
    const payload = await api('/api/reset', {
      method: 'POST',
      body: { confirm: 'RESET' },
    });
    app.data = payload.state;
    app.view = 'home';
    toast('学习进度已清空');
    render();
  } catch (error) {
    toast(error.message);
  }
}

/* ------------------------------------------------------------------ */
/* 操作                                                                */
/* ------------------------------------------------------------------ */

async function navigate(view) {
  stopSpeech();
  if (app.view === 'study') stopStudyTimer();
  if (view === 'study' && !app.data?.session) {
    view = 'home';
  }
  if (view === 'home' || view === 'settings' || view === 'import' || view === 'calendar') {
    try {
      await loadState();
    } catch (error) {
      toast(error.message);
    }
  }
  app.view = view;
  app.flipped = false;
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function startSession(mode = 'daily') {
  if (app.busy) return;
  stopSpeech();
  app.busy = true;
  try {
    const payload = await api('/api/session/start', {
      method: 'POST',
      body: { mode },
    });
    if (payload.empty) {
      toast(payload.reason || '今天没有要复习的词');
      await loadState();
      app.view = 'home';
      app.busy = false;
      render();
      return;
    }
    if (payload.alreadyCompleted) {
      await loadState();
      app.view = 'study';
      app.flipped = false;
      app.busy = false;
      render();
      return;
    }
    applySessionResponse(payload);
    app.view = 'study';
    app.flipped = false;
    app.busy = false;
    render();
  } catch (error) {
    toast(error.message);
  } finally {
    app.busy = false;
  }
}

async function abandonSession() {
  if (!window.confirm('结束今日复习？已评过的词会保存，没评到的词仍然到期。')) return;
  stopSpeech();
  try {
    const payload = await api('/api/session/abandon', {
      method: 'POST',
      body: {},
    });
    applySessionResponse(payload);
    await loadState();
    app.view = 'study';
    app.flipped = false;
    render();
  } catch (error) {
    toast(error.message);
  }
}

function openStudy() {
  if (!app.data?.session) {
    startSession('daily');
    return;
  }
  app.view = 'study';
  app.flipped = false;
  render();
}

async function handleAction(action, element = null) {
  switch (action) {
    case 'start':
      await startSession('daily');
      break;
    case 'practice':
      await startSession('practice');
      break;
    case 'open-study':
      openStudy();
      break;
    case 'view-summary':
      app.view = 'study';
      app.flipped = false;
      render();
      break;
    case 'abandon':
      await abandonSession();
      break;
    case 'home':
      await navigate('home');
      break;
    case 'speak':
      speakCurrent();
      break;
    case 'save-config':
      await saveConfig();
      break;
    case 'export-progress':
      await exportProgress();
      break;
    case 'do-import':
      await doImport();
      break;
    case 'builtin':
      await restoreBuiltin();
      break;
    case 'reset':
      await resetProgress();
      break;
    case 'cal-prev':
      monthShift(-1);
      break;
    case 'cal-next':
      monthShift(1);
      break;
    case 'cal-today':
      app.calendarMonth = app.data.today.slice(0, 7);
      app.calendarSelected = app.data.today;
      render();
      break;
    case 'cal-select':
      if (element?.dataset.date) {
        app.calendarSelected = element.dataset.date;
        render();
      }
      break;
    default:
      break;
  }
}

/* ------------------------------------------------------------------ */
/* 事件                                                                */
/* ------------------------------------------------------------------ */

document.addEventListener('click', async (event) => {
  const nav = event.target.closest('[data-nav]');
  if (nav) {
    event.preventDefault();
    await navigate(nav.dataset.nav);
    return;
  }
  const grade = event.target.closest('[data-grade]');
  if (grade) {
    await gradeCard(grade.dataset.grade);
    return;
  }
  const action = event.target.closest('[data-action]');
  if (action) {
    event.preventDefault();
    await handleAction(action.dataset.action, action);
    return;
  }
  const card = event.target.closest('#flashcard');
  if (card) {
    flipCard();
  }
});

document.addEventListener('keydown', async (event) => {
  const target = event.target;
  const interactive =
    target instanceof HTMLElement &&
    (target.closest('input, textarea, select, button, a, [contenteditable="true"]') ||
      target.id === 'flashcard');
  if (app.view !== 'study') return;

  if (event.key === 'Escape') {
    await navigate('home');
    return;
  }
  if (
    target instanceof HTMLElement &&
    target.id === 'flashcard' &&
    (event.key === ' ' || event.key === 'Enter')
  ) {
    event.preventDefault();
    flipCard();
    return;
  }
  if (interactive) return;

  if (event.key === ' ' || event.key === 'Enter') {
    if (isStudyCard()) {
      event.preventDefault();
      flipCard();
    }
    return;
  }
  if (['1', '2', '3'].includes(event.key) && app.flipped && !app.busy) {
    event.preventDefault();
    const grade = event.key === '1' ? 'good' : event.key === '2' ? 'fuzzy' : 'again';
    await gradeCard(grade);
  }
});

document.addEventListener('change', async (event) => {
  if (event.target.id === 'import-file') {
    await readImportFile(event.target.files?.[0]);
  } else if (event.target.id === 'restore-file') {
    await restoreProgress(event.target.files?.[0]);
  }
});

document.addEventListener('input', (event) => {
  if (event.target.id === 'import-text') {
    app.importText = event.target.value;
    updateImportPreview();
  }
});

// 拖放导入
document.addEventListener('dragover', (event) => {
  const zone = event.target.closest('#drop-zone');
  if (!zone) return;
  event.preventDefault();
  zone.classList.add('dragging');
});
document.addEventListener('dragleave', (event) => {
  const zone = event.target.closest('#drop-zone');
  if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove('dragging');
});
document.addEventListener('drop', async (event) => {
  const zone = event.target.closest('#drop-zone');
  if (!zone) return;
  event.preventDefault();
  zone.classList.remove('dragging');
  const file = event.dataTransfer?.files?.[0];
  if (file) await readImportFile(file);
});

document.addEventListener('visibilitychange', () => {
  studyTimer.hidden = document.hidden;
  if (document.hidden) {
    pauseStudyTimer();
  } else if (isStudyCard()) {
    studyTimer.idle = false;
    resumeStudyTimer();
  }
});

document.addEventListener('pointerdown', () => touchStudyTimer(), { passive: true });
document.addEventListener('keydown', () => touchStudyTimer());

window.addEventListener('hashchange', () => {
  const hash = window.location.hash.replace('#', '');
  if (hash === 'study' && app.data?.session) {
    app.view = 'study';
  } else if (hash === 'settings' || hash === 'import' || hash === 'calendar') {
    app.view = hash;
  } else {
    app.view = 'home';
  }
  app.flipped = false;
  render();
});

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  try {
    await loadState();
    const hash = window.location.hash.replace('#', '');
    if ((hash === 'settings' || hash === 'import' || hash === 'calendar') && app.data) {
      app.view = hash;
    } else if (hash === 'study' && app.data.session) {
      app.view = 'study';
    } else {
      app.view = 'home';
    }
    render();

    // 每日提醒用 ?autostart=1 打开：有到期/新词就直接进入这一轮。
    if (new URLSearchParams(window.location.search).get('autostart') === '1') {
      if (app.data.session && app.data.session.phase !== 'finished') {
        app.view = 'study';
        app.flipped = false;
        render();
      } else if (!app.data.session) {
        await startSession('daily');
      }
    }
  } catch (error) {
    const pwa = Boolean(window.__CET_PWA__);
    viewEl.innerHTML = `
      <div class="error-state">
        <div class="empty-mark">!</div>
        <h1>${pwa ? '本地数据还没准备好' : '还没有连上本地服务'}</h1>
        <p>${pwa ? '请确认浏览器允许本站使用存储，然后刷新页面重试。' : '请先双击项目里的 <code>启动单词复习.cmd</code>，再打开它显示的地址。<br />如果服务已经启动，刷新一下页面即可。'}</p>
        <p class="fine">${esc(error.message)}</p>
      </div>`;
  }
}

if ('speechSynthesis' in window) {
  loadVoices();
  window.speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
}

boot();
