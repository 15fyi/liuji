/**
 * 浏览器本地存储：IndexedDB。只保存三份记录：
 * - builtin：内置 6662 词（用于恢复内置词库）
 * - vocab：当前词库
 * - progress：学习进度
 * 不使用 localStorage 保存大词库，也不依赖网络/Node。
 */

import { emptyProgress, normalizeProgress, normalizeVocabulary } from '../lib/progress.mjs';

const DB_NAME = 'cet-vocab-pwa';
const DB_VERSION = 1;

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB 操作失败'));
  });
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前浏览器不支持 IndexedDB'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of ['builtin', 'vocab', 'progress']) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开本地数据库'));
  });
}

async function readRecord(db, storeName, key) {
  const tx = db.transaction(storeName, 'readonly');
  return requestToPromise(tx.objectStore(storeName).get(key));
}

async function writeRecord(db, storeName, key, value) {
  const tx = db.transaction(storeName, 'readwrite');
  const request = tx.objectStore(storeName).put(value, key);
  await requestToPromise(request);
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error('保存本地数据失败'));
    tx.onabort = () => reject(tx.error || new Error('保存本地数据被中止'));
  });
}

async function fetchBuiltin(url) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`读取内置词库失败（${response.status}）`);
  return normalizeVocabulary(await response.json());
}

/**
 * @param {object} options
 * @param {string} options.builtinUrl 绝对或相对 URL，指向 data/vocab.builtin.json
 */
export function createIdbStore({ builtinUrl }) {
  let db = null;
  const store = {
    builtin: null,
    vocab: null,
    progress: null,
    async load() {
      db = await openDatabase();
      const [rawVocab, rawProgress, rawBuiltin] = await Promise.all([
        readRecord(db, 'vocab', 'main'),
        readRecord(db, 'progress', 'main'),
        readRecord(db, 'builtin', 'main'),
      ]);

      let builtin = rawBuiltin ? normalizeVocabulary(rawBuiltin) : null;
      let vocab = rawVocab ? normalizeVocabulary(rawVocab) : null;
      let progress = rawProgress ? normalizeProgress(rawProgress) : null;

      if (!builtin || !vocab) {
        const fetched = await fetchBuiltin(builtinUrl);
        if (!builtin) {
          builtin = fetched;
          await writeRecord(db, 'builtin', 'main', builtin);
        }
        if (!vocab) {
          vocab = builtin;
          await writeRecord(db, 'vocab', 'main', vocab);
        }
      }
      if (!progress) {
        progress = emptyProgress();
        await writeRecord(db, 'progress', 'main', progress);
      }

      store.builtin = builtin;
      store.vocab = vocab;
      store.progress = progress;
      return { vocab, progress, builtin };
    },
    async saveProgress(progress) {
      store.progress = progress;
      if (db) await writeRecord(db, 'progress', 'main', progress);
    },
    async saveVocab(vocab) {
      store.vocab = vocab;
      if (db) await writeRecord(db, 'vocab', 'main', vocab);
    },
  };
  return store;
}

/** 纯内存存储，供 Node 单元测试与不需要浏览器的环境使用。 */
export function createMemoryStore({ vocab, progress = null, builtin = vocab }) {
  const store = {
    builtin,
    vocab,
    progress: progress || emptyProgress(),
    async load() {
      return { vocab: store.vocab, progress: store.progress, builtin: store.builtin };
    },
    async saveProgress(next) {
      store.progress = next;
    },
    async saveVocab(next) {
      store.vocab = next;
    },
  };
  return store;
}
