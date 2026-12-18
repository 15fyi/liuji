#!/usr/bin/env node
/**
 * 本地服务：静态页面 + JSON API。
 * 零第三方依赖，只用 Node 内置模块。
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Store } from './lib/store.mjs';
import { loadFrequency } from './lib/enrich.mjs';
import { mergeVocabulary, parseImport } from './lib/importer.mjs';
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
} from './lib/scheduler.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_DATA_DIR = join(ROOT, 'data');
const DEFAULT_PUBLIC_DIR = join(ROOT, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readRawBody(req, limit = 25 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, '请求内容过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(400, '请求 JSON 格式不正确');
  }
}

function archiveSession(progress, session) {
  progress.sessions.unshift(session);
  progress.sessions = progress.sessions.slice(0, SESSIONS_KEPT);
}

function buildState(store, today) {
  const { vocab, progress } = store;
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

async function serveStatic(req, res, publicDir, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw httpError(400, '路径格式不正确');
  }
  if (decoded === '/' || decoded === '') decoded = '/index.html';
  const filePath = resolve(publicDir, `.${decoded}`);
  if (filePath !== publicDir && !filePath.startsWith(`${publicDir}${sep}`)) {
    throw httpError(403, '禁止访问');
  }
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw httpError(404, '文件不存在');
  }
  if (!info.isFile()) throw httpError(404, '文件不存在');

  res.writeHead(200, {
    'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, store, { todayFn, nowFn, dataDir, publicDir }) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const route = `${req.method} ${url.pathname}`;
  const today = todayFn();

  if (route === 'GET /api/health') {
    sendJson(res, 200, { ok: true, today, vocab: store.vocab.count });
    return;
  }

  if (route === 'GET /api/state') {
    sendJson(res, 200, buildState(store, today));
    return;
  }

  if (route === 'POST /api/session/start') {
    const body = await readJsonBody(req);
    const mode = body.mode === 'practice' ? 'practice' : 'daily';
    const payload = await store.mutate((progress, vocab) => {
      // 跨天未完成的会话：按“提前结束”归档，未评分的词仍然到期。
      if (progress.activeSession && progress.activeSession.date !== today) {
        abandonSession({
          session: progress.activeSession,
          progress,
          vocab,
          now: nowFn(),
        });
        archiveSession(progress, progress.activeSession);
        progress.activeSession = null;
      }

      if (progress.activeSession) {
        const view = publicSession({ session: progress.activeSession, vocab });
        return {
          ok: true,
          resumed: true,
          session: view,
          cards: view?.cards || {},
        };
      }

      const completedToday = progress.sessions.find(
        (item) => item.date === today && item.status === 'completed',
      );
      if (mode === 'daily' && completedToday && !body.force) {
        const view = publicSession({ session: completedToday, vocab });
        return {
          ok: true,
          alreadyCompleted: true,
          session: view,
          cards: view?.cards || {},
        };
      }

      let practiceIds = null;
      if (mode === 'practice') {
        const ids = new Set();
        for (const completed of progress.sessions.filter((item) => item.date === today)) {
          for (const id of uniqueSessionWordIds(completed)) ids.add(id);
        }
        if (ids.size === 0) {
          throw httpError(409, '今天还没有练过的词，先完成一轮每日复习');
        }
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
    sendJson(res, 200, payload);
    return;
  }

  if (route === 'POST /api/session/grade') {
    const body = await readJsonBody(req);
    if (!['good', 'fuzzy', 'again'].includes(body.grade)) {
      throw httpError(400, '自评必须是 good / fuzzy / again');
    }
    if (!body.wordId) throw httpError(400, '缺少 wordId');

    const payload = await store.mutate((progress, vocab) => {
      const session = progress.activeSession;
      if (!session) throw httpError(409, '当前没有进行中的会话');
      if (body.sessionId && body.sessionId !== session.id) {
        throw httpError(409, '会话已变化，请刷新页面');
      }
      if (session.date !== today) {
        throw httpError(409, '会话已跨天，请重新开始今日复习');
      }
      if (!vocab.words.some((word) => word.id === body.wordId)) {
        throw httpError(404, '词库中没有这个词');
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
    sendJson(res, 200, payload);
    return;
  }

  if (route === 'POST /api/session/abandon') {
    const payload = await store.mutate((progress, vocab) => {
      const session = progress.activeSession;
      if (!session) throw httpError(409, '当前没有进行中的会话');
      abandonSession({ session, progress, vocab, now: nowFn() });
      archiveSession(progress, session);
      progress.activeSession = null;
      const view = publicSession({ session, vocab });
      return { ok: true, session: view, cards: view?.cards || {} };
    });
    sendJson(res, 200, payload);
    return;
  }

  if (route === 'POST /api/config') {
    const body = await readJsonBody(req);
    const payload = await store.mutate((progress, vocab) => {
      progress.config = normalizeConfig({ ...progress.config, ...body });
      return {
        ok: true,
        config: progress.config,
        stats: computeStats({ vocab, progress, date: today, config: progress.config }),
      };
    });
    sendJson(res, 200, payload);
    return;
  }

  if (route === 'POST /api/import') {
    const body = await readJsonBody(req);
    if (!body.content) throw httpError(400, '缺少导入内容');
    const parsed = parseImport(body.content, body.filename || '');
    const mode = body.mode === 'replace' ? 'replace' : 'merge';

    const payload = await store.mutate(async (progress, vocab) => {
      if (mode === 'replace' && progress.activeSession) {
        abandonSession({
          session: progress.activeSession,
          progress,
          vocab,
          now: nowFn(),
        });
        archiveSession(progress, progress.activeSession);
        progress.activeSession = null;
      }

      const merged = mergeVocabulary(store.vocab, parsed.entries, mode);
      await store.saveVocab(merged.vocabulary);

      if (mode === 'replace') {
        const allowed = new Set(merged.vocabulary.words.map((word) => word.id));
        const kept = {};
        for (const [id, state] of Object.entries(progress.words)) {
          if (allowed.has(id)) kept[id] = state;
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
    sendJson(res, 200, payload);
    return;
  }

  if (route === 'POST /api/import/builtin') {
    const builtinPath = join(dataDir, 'vocab.builtin.json');
    let builtin;
    try {
      builtin = JSON.parse(await readFile(builtinPath, 'utf8'));
    } catch {
      throw httpError(404, '找不到内置词库备份 data/vocab.builtin.json');
    }

    const payload = await store.mutate(async (progress, vocab) => {
      if (progress.activeSession) {
        abandonSession({
          session: progress.activeSession,
          progress,
          vocab,
          now: nowFn(),
        });
        archiveSession(progress, progress.activeSession);
        progress.activeSession = null;
      }
      const merged = mergeVocabulary(builtin, builtin.words, 'replace');
      merged.vocabulary.source = builtin.source;
      merged.vocabulary.generatedAt = builtin.generatedAt || null;
      await store.saveVocab(merged.vocabulary);
      const allowed = new Set(merged.vocabulary.words.map((word) => word.id));
      const kept = {};
      for (const [id, state] of Object.entries(progress.words)) {
        if (allowed.has(id)) kept[id] = state;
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
    sendJson(res, 200, payload);
    return;
  }

  if (route === 'GET /api/export') {
    const body = JSON.stringify(
      {
        app: 'cet-vocab-review',
        version: 1,
        exportedAt: new Date().toISOString(),
        vocab: {
          count: store.vocab.count,
          levels: store.vocab.levels,
          source: store.vocab.source,
        },
        progress: store.progress,
      },
      null,
      2,
    );
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="cet-vocab-progress-${today}.json"`,
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }

  if (route === 'POST /api/restore') {
    const body = await readJsonBody(req);
    const raw = body.progress || body;
    if (!raw || !raw.words || typeof raw.words !== 'object') {
      throw httpError(400, '不是有效的进度备份文件');
    }
    await store.replaceProgress(raw);
    sendJson(res, 200, { ok: true, state: buildState(store, today) });
    return;
  }

  if (route === 'POST /api/reset') {
    const body = await readJsonBody(req);
    if (body.confirm !== 'RESET') {
      throw httpError(400, '需要 confirm: "RESET" 才能清空进度');
    }
    await store.resetProgress({ keepConfig: true });
    sendJson(res, 200, { ok: true, state: buildState(store, today) });
    return;
  }

  throw httpError(404, `未知接口：${route}`);
}

export async function createApp(options = {}) {
  const dataDir = resolve(options.dataDir || DEFAULT_DATA_DIR);
  const publicDir = resolve(options.publicDir || DEFAULT_PUBLIC_DIR);
  const todayFn =
    typeof options.today === 'string'
      ? () => options.today
      : options.today || (() => localDateISO(new Date()));
  const nowFn = options.now || (() => new Date());

  const frequency = loadFrequency(dataDir);
  const store = new Store({ dataDir, frequency });
  await store.init();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, store, { todayFn, nowFn, dataDir, publicDir });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        throw httpError(405, '只支持 GET');
      }
      await serveStatic(req, res, publicDir, url.pathname);
    } catch (error) {
      const statusCode = error.statusCode || 500;
      if (statusCode >= 500) console.error(error);
      if (!res.headersSent) {
        sendJson(res, statusCode, {
          ok: false,
          error: error.message || '服务器错误',
        });
      } else {
        res.end();
      }
    }
  });

  return {
    server,
    store,
    dataDir,
    publicDir,
    async start(port = 8787, host = '127.0.0.1') {
      await new Promise((resolvePromise, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolvePromise();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      return server.address();
    },
    async close() {
      await new Promise((resolvePromise) => server.close(resolvePromise));
    },
  };
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', 'start', '', url],
        { detached: true, stdio: 'ignore', windowsHide: true },
      );
      child.unref();
      return;
    }
    const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (error) {
    console.warn(`无法自动打开浏览器：${error.message}`);
    console.warn(`请手动打开：${url}`);
  }
}

async function main() {
  const port = Number(process.env.PORT || 8787);
  const autostart =
    process.env.VOCAB_AUTOSTART === '1' || process.argv.includes('--review');
  const suffix = autostart ? '/?autostart=1' : '/';
  const shouldOpen = process.env.NO_OPEN !== '1';
  const app = await createApp();

  try {
    const address = await app.start(port);
    const actualPort = typeof address === 'object' && address ? address.port : port;
    const url = `http://127.0.0.1:${actualPort}${suffix}`;
    console.log(`四六级单词复习已启动：${url}`);
    console.log(`词库：${app.store.vocab.count} 条；数据目录：${app.dataDir}`);
    if (shouldOpen) openBrowser(url);
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      const url = `http://127.0.0.1:${port}${suffix}`;
      // 只有确认是同一套应用才打开，避免端口被别的程序占用时误导。
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        const data = await response.json();
        if (response.ok && data.ok) {
          console.log(`四六级单词复习已经在运行：${url}`);
          if (shouldOpen) openBrowser(url);
          return;
        }
      } catch {
        // 继续输出明确的错误。
      }
      console.error(
        `端口 ${port} 被其他程序占用，复习服务没有启动。请关闭占用 ${port} 的程序后重试。`,
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
